// McAgent 语音总控服务：
//   - 挂载在现有 Web 控制台 3000 端口的 /ws/voice，零额外端口；
//   - 自动检测当前 Minecraft 服务器是否安装了 Simple Voice Chat / 语音桥接 Mod：
//       * 检测到 Mod 且桥接已连接 → 自动开启游戏内 3D 语音收发；
//       * 未检测到 Mod → 自动关闭游戏内语音（不空转、不调 TTS、不刷报错）；
//   - 同时提供 Web 控制台「音色试听台」与「浏览器麦克风模拟」接口，方便在装 Mod 前先调好阿方的御姐音和对话体验。
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { localRequest } from '../modelSettings.js';
import { createLogger } from '../logger.js';
import { acceptWebSocket } from './ws.js';
import { pcmRms, slicePcm48kFrames, SVC_FRAME_MS, SVC_SAMPLE_RATE } from './audio.js';
import { createServerVoiceDetector } from './detector.js';
import { AUDITION_LINES, inferEmotion, prepareSpokenText, synthesizeSpeech, synthesizeSpeechStream, transcribeAudio } from './providers.js';
import { loadVoiceSettings, mergeVoiceSettings, publicVoiceSettings, saveVoiceSettings, TIMBRE_CATALOG } from './settings.js';

const log = createLogger('voice');

const MAX_SPEECH_BYTES = 48000 * 2 * 30; // 单次按键说话最长 30 秒（约 2.88MB PCM）
const MIN_SPEECH_MS = 180;
const MIN_SPEECH_RMS = 0.004;
const DAMAGE_ALERT_COOLDOWN_MS = 15000;
const MAX_VOICE_HISTORY = 40;

export function createVoiceService({ config, actions, chat, settingsFile } = {}) {
  let settings = loadVoiceSettings(config?.voice ?? {}, settingsFile);
  let bot = null;
  let currentTtsAbort = null;
  let lastDamageAlertAt = 0;
  let lastHealth = null;
  let detachHealth = () => {};
  const token = config?.voiceBridgeToken || '';
  let eventSeq = 1;
  const voiceHistory = [];
  const statusListeners = new Set();
  const wsClients = new Map(); // clientId -> { ws, role, player, modVersion, session }

  const detector = createServerVoiceDetector({
    onChange: (status) => {
      if (!status.active) resetGameVoice('server_voice_inactive');
      emitStatus();
    },
  });

  function pushVoiceLog(entry) {
    const item = {
      id: eventSeq++,
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      ts: Date.now(),
      ...entry,
    };
    voiceHistory.push(item);
    if (voiceHistory.length > MAX_VOICE_HISTORY) voiceHistory.shift();
    emitStatus();
    return item;
  }

  function getStatus() {
    const det = detector.getStatus(settings);
    return {
      ...det,
      wsPath: '/ws/voice',
      npcName: config?.npc?.name || '阿方',
      speaking: Boolean(currentTtsAbort),
      connectedClients: [...wsClients.values()].map((c) => ({
        id: c.id,
        role: c.role,
        player: c.player || null,
        modVersion: c.modVersion || null,
      })),
      settings: publicVoiceSettings(settings),
      catalog: TIMBRE_CATALOG,
      auditionLines: AUDITION_LINES,
      history: voiceHistory.slice(-20),
    };
  }

  function emitStatus() {
    const snap = getStatus();
    for (const listener of statusListeners) {
      try {
        listener(snap);
      } catch {
        // 忽略监听器异常
      }
    }
  }

  function resetClient(client) {
    client.speech = null;
    client.pending?.abort();
    client.pending = null;
  }

  function resetGameVoice(reason) {
    cancelSpeaking(reason);
    for (const c of wsClients.values()) if (c.role === 'mod') resetClient(c);
  }

  function ready(c) {
    return c.role === 'mod' && (!settings.requireServerMod || c.svcAvailable) && !c.ws.closed;
  }

  function attach(newBot) {
    detachHealth();
    resetGameVoice('bot_changed');
    lastDamageAlertAt = 0;
    bot = newBot;
    lastHealth = typeof newBot?.health === 'number' ? newBot.health : null;
    detector.attach(newBot, () => settings);

    // 受伤简短语音示弱（仅在游戏内语音真正激活且开启提醒时触发，15 秒冷却）
    const onHealth = () => {
      const h = newBot.health;
      const prev = lastHealth;
      lastHealth = h;
      if (typeof h !== 'number' || typeof prev !== 'number') return;
      const drop = prev - h;
      if (drop < 2 || h <= 0) return;
      if (!detector.getStatus(settings).active || !settings.speakDamageAlerts) return;
      if (Date.now() - lastDamageAlertAt < DAMAGE_ALERT_COOLDOWN_MS) return;
      lastDamageAlertAt = Date.now();
      const line = h <= 8 ? '唔……血量不太妙，我先稳一下！' : '哎呀，我挨打了，你小心点。';
      speakToGame(line, { emotion: 'hurt', source: 'damage' }).catch(() => {});
    };
    newBot?.on?.('health', onHealth);
    detachHealth = () => newBot?.off?.('health', onHealth);
    emitStatus();
  }

  function cancelSpeaking(reason = 'cancelled') {
    if (!currentTtsAbort) return false;
    try {
      currentTtsAbort.abort(reason);
    } catch {}
    currentTtsAbort = null;
    broadcastToMods({ type: 'tts_cancel', reason });
    emitStatus();
    return true;
  }

  function broadcastToMods(obj) {
    for (const c of wsClients.values()) {
      if (ready(c)) c.ws.sendJson(obj);
    }
  }

  /**
   * 端到端流式播报：一边合成 48kHz 单声道 20ms PCM 帧，一边按 20ms 实时节拍推送给所有已连入的
   * Fabric 语音桥接 Mod，首帧到达立即开声（不再苦等整句合成完），并保留随时插话打断能力。
   */
  async function speakToGame(text, { emotion = null, source = 'reply' } = {}) {
    const det = detector.getStatus(settings);
    if (!det.active) return null; // 服务器无 Mod 或未连桥接时直接静默跳过，零浪费

    const spokenPreview = prepareSpokenText(text);
    if (!spokenPreview) return null;

    cancelSpeaking('new_utterance');
    const controller = new AbortController();
    currentTtsAbort = controller;
    emitStatus();

    const chosenEmotion = emotion || inferEmotion(spokenPreview);
    const utteranceId = crypto.randomBytes(6).toString('hex');
    const recipients = [...wsClients.values()].filter(ready);
    if (!recipients.length) {
      if (currentTtsAbort === controller) {
        currentTtsAbort = null;
        emitStatus();
      }
      return null;
    }

    // 生产者-消费者异步队列：边解出 20ms PCM 帧边按真实音频时钟发送
    const frameQueue = [];
    let producerDone = false;
    let producerError = null;
    let wakeConsumer = null;
    const notifyConsumer = () => {
      if (wakeConsumer) {
        const fn = wakeConsumer;
        wakeConsumer = null;
        fn();
      }
    };
    const waitMore = () => new Promise((resolve) => {
      if (frameQueue.length > 0 || producerDone || controller.signal.aborted) return resolve();
      wakeConsumer = resolve;
    });

    const onAbortWake = () => notifyConsumer();
    controller.signal.addEventListener('abort', onAbortWake, { once: true });

    const producer = synthesizeSpeechStream(spokenPreview, settings, {
      emotion: chosenEmotion,
      onFrame: (frame) => {
        frameQueue.push(frame);
        notifyConsumer();
      },
      signal: controller.signal,
    }).then((res) => {
      producerDone = true;
      notifyConsumer();
      return res;
    }).catch((err) => {
      producerError = err;
      producerDone = true;
      notifyConsumer();
      return null;
    });

    let started = false;
    let sentFrames = 0;
    try {
      let deadline = 0;
      while (!controller.signal.aborted) {
        if (!frameQueue.length) {
          if (producerDone) break;
          await waitMore();
          continue;
        }
        if (!recipients.some(ready)) {
          controller.abort('no_recipients');
          break;
        }
        if (!started) {
          started = true;
          const pos = bot?.entity?.position;
          const startMeta = {
            type: 'tts_start',
            utteranceId,
            speaker: bot?.username || config?.minecraft?.username || 'AgentBot',
            npcName: config?.npc?.name || '阿方',
            text: spokenPreview,
            emotion: chosenEmotion,
            sampleRate: SVC_SAMPLE_RATE,
            channels: 1,
            frameMs: SVC_FRAME_MS,
            streaming: true,
            position: pos ? { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) } : null,
          };
          for (const c of recipients) if (ready(c)) c.ws.sendJson(startMeta);
          deadline = performance.now();
        }
        const frame = frameQueue.shift();
        for (const c of recipients) {
          if (!ready(c)) continue;
          if (c.ws.socket.writableLength > 96000) c.ws.close(1013, 'slow receiver');
          else c.ws.sendBinary(frame);
        }
        sentFrames += 1;
        deadline = Math.max(deadline + SVC_FRAME_MS, performance.now());
        const sleepMs = Math.max(0, deadline - performance.now());
        if (sleepMs > 0) await delay(sleepMs, undefined, { signal: controller.signal });
      }

      const res = await producer;
      if (producerError && !controller.signal.aborted && producerError.name !== 'AbortError') {
        throw producerError;
      }

      if (!controller.signal.aborted && started && sentFrames > 0) {
        for (const c of recipients) if (ready(c)) c.ws.sendJson({ type: 'tts_end', utteranceId });
        pushVoiceLog({
          direction: 'out',
          speaker: config?.npc?.name || '阿方',
          text: res?.text || spokenPreview,
          emotion: res?.emotion || chosenEmotion,
          provider: res?.provider || settings.ttsProvider,
          voice: res?.voice || settings.ttsVoice,
          source,
        });
      }
      return res;
    } catch (err) {
      if (!controller.signal.aborted && err.name !== 'AbortError') {
        log.warn(`游戏内语音播报失败：${err.message}`);
      }
      return null;
    } finally {
      controller.signal.removeEventListener('abort', onAbortWake);
      if (currentTtsAbort === controller) {
        currentTtsAbort = null;
        emitStatus();
      }
    }
  }

  /**
   * 供 chatHandler 回调：当阿方在聊天/任务完成时回复文本，若游戏内语音处于激活态则同步播报。
   */
  function handleAssistantReply({ text, channel, ok, status, source }) {
    if (!text || channel === 'whisper' || channel === 'web') return;
    if (!detector.getStatus(settings).active) return; // 服务器无 Mod 自动关闭
    if (channel === 'task' && !settings.speakTaskResults) return;
    const emotion = inferEmotion(text, { ok, status });
    speakToGame(text, { emotion, source: source || channel || 'chat' }).catch(() => {});
  }

  /**
   * 处理来自桥接 Mod 或 Web 模拟器的完整一段语音：ASR → 触发 chatHandler → 返回回复文本与（可选）语音。
   */
  async function processIncomingSpeech({ player, pcmBuffer, audioBuffer, format = 'pcm', sampleRate = SVC_SAMPLE_RATE, fromMod = true, echoToGame = true, wantAudioResponse = false, signal }) {
    if (signal?.aborted || (fromMod && !detector.getStatus(settings).active)) return { ignored: true, reason: '语音会话已结束' };
    const speaker = String(player || '玩家').trim() || '玩家';

    if (format === 'pcm') {
      if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > SVC_SAMPLE_RATE ||
          !Buffer.isBuffer(pcmBuffer) || pcmBuffer.length % 2 || pcmBuffer.length > sampleRate * 2 * 30) {
        throw new Error('仅支持 8–48 kHz、最长 30 秒的单声道 PCM16');
      }
      const durationMs = Math.round(((pcmBuffer?.length || 0) / 2 / sampleRate) * 1000);
      if (durationMs < MIN_SPEECH_MS) {
        return { ignored: true, reason: '说话时间太短，已忽略' };
      }
      if (pcmRms(pcmBuffer) < MIN_SPEECH_RMS) {
        return { ignored: true, reason: '未检测到有效人声，已忽略' };
      }
    }

    if (fromMod && format === 'pcm') log.info('收到游戏语音 ' + speaker + '，时长 ' + (pcmBuffer.length / 2 / sampleRate).toFixed(2) + ' 秒，开始识别');
    const asr = await transcribeAudio(format === 'pcm' ? pcmBuffer : audioBuffer, settings, { format, sampleRate, signal });
    if (signal?.aborted) return { ignored: true, reason: '语音会话已结束' };
    const text = asr.text;
    if (!text) {
      return { ignored: true, reason: '未识别出有效文字' };
    }

    return handleRecognizedText({ player: speaker, text, fromMod, echoToGame, wantAudioResponse, signal, provider: asr.provider });
  }

  /** 处理识别后的文本（也供 Web 浏览器自带语音识别直接送入，免本地 Whisper 也能即刻体验） */
  async function handleRecognizedText({ player = 'WebAdmin', text, provider = 'text', fromMod = false, echoToGame = true, wantAudioResponse = false, signal }) {
    if (signal?.aborted || (fromMod && !detector.getStatus(settings).active)) return { ignored: true, reason: '语音会话已结束' };
    const clean = String(text ?? '').trim();
    if (!clean) return { ignored: true, reason: '内容为空' };

    const npcName = config?.npc?.name || '阿方';
    const botName = bot?.username || config?.minecraft?.username || 'AgentBot';
    if (settings.voiceTrigger === 'mention') {
      const lower = clean.toLowerCase();
      if (!lower.includes(npcName.toLowerCase()) && !lower.includes(botName.toLowerCase())) {
        return { ignored: true, text: clean, reason: `未喊到「${npcName}」，按当前设置已忽略` };
      }
    }

    if (clean.length > 1000) throw new Error('单条语音指令过长');
    pushVoiceLog({ direction: 'in', speaker: player, text: clean, provider, source: fromMod ? 'mod' : 'web' });
    const reply = await chat.sendFromVoice(clean, { player, echoToGame, speak: fromMod, signal });
    if (signal?.aborted) return { ignored: true, reason: '语音会话已结束' };
    let audio = null;
    if (wantAudioResponse && reply) {
      const emotion = inferEmotion(reply);
      try {
        const res = await synthesizeSpeech(reply, settings, { emotion, needPcm48k: false, signal });
        audio = {
          audioBase64: res.buffer.toString('base64'),
          mimeType: res.mimeType,
          provider: res.provider,
          voice: res.voice,
          fallbackUsed: res.fallbackUsed,
          emotion: res.emotion,
          spokenText: res.text,
        };
        pushVoiceLog({
          direction: 'out',
          speaker: npcName,
          text: res.text,
          emotion: res.emotion,
          provider: res.provider,
          voice: res.voice,
          source: 'web_sim',
        });
      } catch (err) {
        audio = { error: err.message };
      }
    }
    return { ignored: false, text: clean, reply, audio };
  }

  /** 音色试听台：无需服务端 Mod 即可直接合成并返回音频给浏览器试听 */
  async function audition({ text, emotion = 'normal', ttsProvider, ttsVoice, ttsRate, ttsPitch } = {}) {
    const line = text || AUDITION_LINES.find((l) => l.emotion === emotion)?.text || AUDITION_LINES[0].text;
    const merged = mergeVoiceSettings({ ttsProvider, ttsVoice, ttsRate, ttsPitch }, settings);
    const res = await synthesizeSpeech(line, merged, { emotion, needPcm48k: false });
    return {
      text: res.text,
      emotion: res.emotion,
      provider: res.provider,
      voice: res.voice,
      fallbackUsed: res.fallbackUsed,
      mimeType: res.mimeType,
      audioBase64: res.buffer.toString('base64'),
    };
  }

  /** 处理 3000 端口的 HTTP Upgrade → /ws/voice */
  function handleUpgrade(req, socket, head) {
    // 本机原生桥接不带 Origin。浏览器只接受本机同源模拟，跨机桥接需要独立令牌。
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket.remoteAddress);
    const browser = req.headers.origin !== undefined;
    const allowed = token ? req.headers.authorization === 'Bearer ' + token : local;
    if (!allowed || (browser && (!localRequest(req) || req.headers.origin !== 'http://' + req.headers.host))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (wsClients.size >= 16) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;

    const clientId = crypto.randomBytes(6).toString('hex');
    const client = {
      id: clientId,
      ws,
      role: 'unknown', // 'mod' | 'web_sim'
      player: null,
      modVersion: null,
      speech: null, // { player, sampleRate, chunks, bytes }
    };
    wsClients.set(clientId, client);

    ws.sendJson({
      type: 'welcome',
      clientId,
      npcName: config?.npc?.name || '阿方',
      audioSpec: { sampleRate: SVC_SAMPLE_RATE, channels: 1, frameMs: SVC_FRAME_MS, encoding: 'pcm_s16le' },
      status: detector.getStatus(settings),
    });

    // 保留首行诊断，避免把外部程序的整页帮助文本传给旧版桥接。
    const shortError = message => String(message || '未知错误').split(/[\r\n]/, 1)[0].slice(0, 240);
    const fail = (code, message) => ws.sendJson({
      type: 'error', code, message: shortError(message),
    });
    const helloTimer = setTimeout(() => ws.close(1008, 'hello required'), 10000);
    helloTimer.unref();
    const playerName = (value) => typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,32}$/u.test(value) ? value : null;

    async function onMessage(raw) {
      let msg;
      try {
        if (raw.length > 8192) throw new Error();
        msg = JSON.parse(raw);
        if (typeof msg?.type !== 'string') throw new Error();
      } catch {
        return fail('BAD_JSON', '消息格式不正确');
      }
      if (msg.type === 'ping') return ws.sendJson({ type: 'pong', ts: Date.now() });
      if (msg.type === 'hello') {
        if (client.role !== 'unknown' || !['mod','web_sim'].includes(msg.role) ||
            (browser && msg.role === 'mod') || (!local && msg.role === 'web_sim')) {
          return fail('BAD_HELLO', '身份无效或重复握手');
        }
        clearTimeout(helloTimer);
        client.role = msg.role;
        client.player = playerName(msg.player);
        client.modVersion = typeof msg.modVersion === 'string' ? msg.modVersion.slice(0,64) : null;
        client.svcAvailable = msg.svcAvailable === true;
        if (client.role === 'mod') {
          log.info('桥接版本 ' + (client.modVersion || '未知') + '，连接 ' + clientId);
          detector.registerModBridge(clientId, client, () => settings);
        }
        else emitStatus();
        return ws.sendJson({ type: 'status', status: detector.getStatus(settings) });
      }
      if (client.role === 'unknown') return fail('HELLO_REQUIRED', '请先发送 hello');
      const fromMod = client.role === 'mod';
      if (fromMod && (!ready(client) || !detector.getStatus(settings).active)) {
        return fail('VOICE_DISABLED', '游戏内语音未激活');
      }
      if (msg.type === 'tts_cancel') {
        if (fromMod) cancelSpeaking('client_cancel');
        return;
      }
      if (client.pending) return fail('VOICE_BUSY', '上一段语音仍在处理中');
      if (client.speech && msg.type !== 'speech_end') return fail('VOICE_BUSY', '请先结束当前录音');
      const player = msg.player === undefined ? client.player || (fromMod ? null : 'WebAdmin') : playerName(msg.player);
      if (msg.type === 'speech_start') {
        if (!player) return fail('BAD_PLAYER', '请传入有效玩家名');
        if ((msg.sampleRate ?? SVC_SAMPLE_RATE) !== SVC_SAMPLE_RATE || (msg.channels ?? 1) !== 1 ||
            (msg.encoding ?? 'pcm_s16le') !== 'pcm_s16le') return fail('BAD_AUDIO', '需要 48kHz 单声道 PCM16');
        if (fromMod) cancelSpeaking('player_speech_start');
        client.speech = { player, chunks: [], bytes: 0 };
        return ws.sendJson({ type: 'speech_ack', player });
      }
      const controller = new AbortController();
      const options = {
        fromMod, signal: controller.signal, echoToGame: msg.echoToGame !== false,
        wantAudioResponse: !fromMod && msg.wantAudioResponse !== false,
      };
      client.pending = controller;
      try {
        let result;
        if (msg.type === 'speech_end') {
          const session = client.speech;
          client.speech = null;
          if (!session?.bytes) return fail('NO_AUDIO', '未收到完整音频');
          result = await processIncomingSpeech({
            ...options, player: session.player, pcmBuffer: Buffer.concat(session.chunks),
          });
        } else if (msg.type === 'speech_text') {
          if (!player || typeof msg.text !== 'string') return fail('BAD_TEXT', '请传入有效玩家名和文本');
          if (fromMod) cancelSpeaking('player_speech_text');
          result = await handleRecognizedText({ ...options, player, text: msg.text });
        } else return fail('BAD_TYPE', '未知消息类型');
        if (!controller.signal.aborted) {
          if (fromMod && result.ignored) log.info('游戏语音已忽略：' + result.reason);
          ws.sendJson({ type: 'asr_result', ...result });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          if (fromMod) log.warn(`游戏内语音识别/处理失败：${shortError(err.message)}`);
          fail('VOICE_ERROR', err.message);
        }
      } finally {
        if (client.pending === controller) client.pending = null;
      }
    }

    ws.on('text', (raw) => onMessage(raw).catch(() => ws.close(1011, 'voice error')));
    ws.on('binary', (buf) => {
      const session = client.speech;
      if (!session || !buf.length) return;
      if (buf.length % 2 || session.bytes + buf.length > MAX_SPEECH_BYTES || session.chunks.length >= 4096) {
        client.speech = null;
        return fail('BAD_AUDIO', '录音过长或 PCM 格式错误，整段已丢弃');
      }
      session.chunks.push(buf);
      session.bytes += buf.length;
    });

    ws.on('close', (code) => {
      if (client.role === 'mod') log.info('桥接断开 ' + clientId + '，关闭码 ' + code + '，未完成录音字节 ' + (client.speech?.bytes ?? 0));
      clearTimeout(helloTimer);
      resetClient(client);
      wsClients.delete(clientId);
      if (client.role === 'mod') {
        detector.unregisterModBridge(clientId, () => settings);
      }
      emitStatus();
    });
  }

  function updateSettings(patch) {
    const next = saveVoiceSettings(patch, settings, settingsFile, config?.voice);
    resetGameVoice('settings_changed');
    settings = next;
    detector.refresh(settings);
    emitStatus();
    return publicVoiceSettings(settings);
  }

  function stop() {
    detachHealth();
    resetGameVoice('shutdown');
    detector.stop();
    for (const c of wsClients.values()) {
      try { c.ws.close(1001, 'server shutting down'); } catch {}
    }
    wsClients.clear();
  }

  return {
    attach,
    handleUpgrade,
    handleAssistantReply,
    speakToGame,
    cancelSpeaking,
    audition,
    transcribeOnly: (audio, format) => transcribeAudio(audio, settings, { format: format || 'webm' }),
    processIncomingSpeech,
    handleRecognizedText,
    updateSettings,
    getStatus,
    getSettings: () => publicVoiceSettings(settings),
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    stop,
  };
}
