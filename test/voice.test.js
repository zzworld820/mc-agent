import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import http from 'node:http';

import { acceptWebSocket } from '../src/voice/ws.js';
import { decodeAudioToPcm, pcmRms, pcmToWav, resamplePcm16, slicePcm48kFrames, SVC_FRAME_BYTES } from '../src/voice/audio.js';
import { createServerVoiceDetector, parseRegisteredChannels } from '../src/voice/detector.js';
import { inferEmotion, prepareSpokenText, synthesizeSpeech, synthesizeSpeechStream } from '../src/voice/providers.js';
import { humanizeTaskStart, splitSpeechSentences } from '../src/voice/speechStyle.js';
import { loadVoiceSettings, publicVoiceSettings, saveVoiceSettings } from '../src/voice/settings.js';
import { createVoiceService } from '../src/voice/service.js';
import { createActionRegistry } from '../src/actions/index.js';
import { startWebServer } from '../src/web/server.js';
import { config } from '../src/config.js';

function makeMaskedClientFrame(opcode, payloadBuf) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

function parseServerFrames(rawBuf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= rawBuf.length) {
    const opcode = rawBuf[off] & 0x0f;
    let len = rawBuf[off + 1] & 0x7f;
    off += 2;
    if (len === 126) {
      len = rawBuf.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      len = Number(rawBuf.readBigUInt64BE(off));
      off += 8;
    }
    frames.push({ opcode, payload: rawBuf.subarray(off, off + len) });
    off += len;
  }
  return frames;
}

test('音频工具：WAV 封装、48k→16k 重采样、RMS 能量与 20ms 帧切片', () => {
  // 生成 100ms 48kHz 440Hz 正弦波
  const samples = 4800;
  const pcm48k = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm48k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 16000), i * 2);
  }
  assert.ok(pcmRms(pcm48k) > 0.2);
  assert.equal(pcmRms(Buffer.alloc(200)), 0);

  const pcm16k = resamplePcm16(pcm48k, 48000, 16000);
  assert.equal(pcm16k.length, 1600 * 2);

  const wav = pcmToWav(pcm16k, 16000, 1);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.length, 44 + pcm16k.length);

  // 25ms 数据切出 2 帧，每帧精确 1920 字节（末帧补零）
  const frames = slicePcm48kFrames(pcm48k.subarray(0, 2400));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].length, SVC_FRAME_BYTES);
  assert.equal(frames[1].length, SVC_FRAME_BYTES);
});

test('口语文本清理与情绪推断', () => {
  const cleaned = prepareSpokenText('**任务完成**：已到 (-572, 61, 27) 挖到 `coal` x13，详情见 [日志](file:///tmp/a)');
  assert.ok(!cleaned.includes('(-572'));
  assert.ok(!cleaned.includes('**'));
  assert.ok(cleaned.includes('13 个'));

  assert.equal(inferEmotion('小心，前面有骷髅！'), 'urgent');
  assert.equal(inferEmotion('唔，我挨打了有点疼'), 'hurt');
  assert.equal(inferEmotion('搞定啦，煤矿全挖完了', { ok: true }), 'proud');
  assert.equal(inferEmotion('嗯，我在呢。'), 'normal');
});

test('服务端语音 Mod 自动探测：无 Mod 自动关闭，有 Simple Voice Chat + 桥接 Mod 自动开启', () => {
  const settings = loadVoiceSettings({}, path.join(os.tmpdir(), 'non-exist-voice.json'));
  const detector = createServerVoiceDetector();
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    entity: { position: { x: 0, y: 64, z: 0 } },
  });

  // 1. 进服只收到普通 brand，无语音通道
  detector.attach(bot, () => settings);
  bot._client.emit('custom_payload', { channel: 'minecraft:brand', data: Buffer.from('\x06fabric') });
  assert.equal(detector.getStatus(settings).active, false);
  assert.equal(detector.getStatus(settings).serverBrand, 'fabric');

  // 2. 服务端注册 Simple Voice Chat 通道（含 minecraft-protocol 解析后的 string[] 数组格式，且早于 spawn 到达）
  assert.deepEqual(parseRegisteredChannels(Buffer.from('voicechat:secret\0voicechat:player_state\0')), [
    'voicechat:secret',
    'voicechat:player_state',
  ]);
  assert.deepEqual(parseRegisteredChannels(['fabric:registry', 'voicechat:request_secret', 'voicechat:secret']), [
    'fabric:registry',
    'voicechat:request_secret',
    'voicechat:secret',
  ]);
  bot._client.emit('minecraft:register', ['fabric:registry', 'voicechat:secret']);
  const waiting = detector.getStatus(settings);
  assert.equal(waiting.hasSvcChannel, true);
  assert.equal(waiting.mode, 'mod_detected_waiting_bridge');
  assert.equal(waiting.active, false);

  // 3. 桥接 Mod 连上 /ws/voice → 自动激活游戏内语音
  const active = detector.registerModBridge('mod-1', { modVersion: '0.1.0', svcAvailable: true }, () => settings);
  assert.equal(active.mode, 'active');
  assert.equal(active.active, true);

  // 4. 桥接断开 → 自动退回等待态
  const afterDrop = detector.unregisterModBridge('mod-1', () => settings);
  assert.equal(afterDrop.active, false);
  assert.equal(afterDrop.mode, 'mod_detected_waiting_bridge');

  // 5. 机器人断线 → 自动离线关闭
  bot.emit('end');
  assert.equal(detector.getStatus(settings).mode, 'offline');
  assert.equal(detector.getStatus(settings).active, false);
  detector.stop();
});

test('零依赖 RFC 6455 WebSocket 握手、文本/二进制帧解析与 Ping/Pong', async () => {
  const written = [];
  const socket = Object.assign(new EventEmitter(), {
    remoteAddress: '127.0.0.1',
    destroyed: false,
    setNoDelay() {},
    write(chunk) {
      written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end() { this.destroyed = true; this.emit('close'); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });

  const wsKey = 'dGhlIHNhbXBsZSBub25jZQ==';
  const req = {
    headers: { upgrade: 'websocket', 'sec-websocket-key': wsKey, 'sec-websocket-version': '13' },
  };
  const ws = acceptWebSocket(req, socket);
  assert.ok(ws);

  const handshake = Buffer.concat(written).toString('utf8');
  assert.match(handshake, /HTTP\/1\.1 101 Switching Protocols/);
  assert.match(handshake, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);

  const receivedTexts = [];
  const receivedBins = [];
  ws.on('text', (t) => receivedTexts.push(t));
  ws.on('binary', (b) => receivedBins.push(b));

  written.length = 0;
  socket.emit('data', makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'hello', role: 'mod' }))));
  socket.emit('data', makeMaskedClientFrame(0x2, Buffer.alloc(SVC_FRAME_BYTES, 7)));
  socket.emit('data', makeMaskedClientFrame(0x9, Buffer.from('hi'))); // Ping → 应自动回 Pong

  assert.equal(receivedTexts.length, 1);
  assert.deepEqual(JSON.parse(receivedTexts[0]), { type: 'hello', role: 'mod' });
  assert.equal(receivedBins.length, 1);
  assert.equal(receivedBins[0].length, SVC_FRAME_BYTES);

  const serverOut = parseServerFrames(Buffer.concat(written));
  assert.equal(serverOut.length, 1);
  assert.equal(serverOut[0].opcode, 0x0a); // Pong
  assert.equal(serverOut[0].payload.toString('utf8'), 'hi');
  ws.close();
});

test('语音配置持久化：不泄露 API Key 且拒绝非法地址', () => {
  const tmpFile = path.join(os.tmpdir(), `mcagent-voice-test-${crypto.randomBytes(4).toString('hex')}.json`);
  try {
    const saved = saveVoiceSettings(
      { ttsProvider: 'dashscope', ttsVoice: 'xuyuyuan', ttsApiKey: 'sk-secret-123', ttsRate: -6 },
      {},
      tmpFile,
    );
    const pub = publicVoiceSettings(saved);
    assert.equal(pub.ttsProvider, 'dashscope');
    assert.equal(pub.ttsVoice, 'xuyuyuan');
    assert.equal(pub.ttsKeyConfigured, true);
    assert.equal('ttsApiKey' in pub, false);

    assert.throws(() => saveVoiceSettings({ ttsBaseUrl: 'http://example.com/api' }, saved, tmpFile), /仅支持 HTTPS 或本机 HTTP/);
    const reloaded = loadVoiceSettings({}, tmpFile);
    assert.equal(reloaded.ttsApiKey, 'sk-secret-123');
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('ffmpeg 解码 22.05kHz WAV → 48kHz 单声道 20ms PCM 帧（Simple Voice Chat 规格）', async () => {
  // 生成 0.25 秒 22.05kHz 正弦波 WAV，交给真实 ffmpeg 解码并重采样成 48kHz PCM
  const inSamples = 5512;
  const raw = Buffer.alloc(inSamples * 2);
  for (let i = 0; i < inSamples; i++) {
    raw.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 520 * i) / 22050) * 14000), i * 2);
  }
  const wav = pcmToWav(raw, 22050, 1);
  const pcm48k = await decodeAudioToPcm(wav, { sampleRate: 48000, inputFormat: 'wav' });
  // 0.25s * 48000 * 2 bytes ≈ 24000 bytes
  assert.ok(pcm48k.length >= 20000 && pcm48k.length <= 28000, `期望约 24000 字节，实际 ${pcm48k.length}`);
  const frames = slicePcm48kFrames(pcm48k);
  assert.ok(frames.length >= 12);
  assert.ok(frames.every((f) => f.length === SVC_FRAME_BYTES));
});

test('模拟桥接 WebSocket 握手后，阿方回复按 48kHz PCM 帧传输', async (t) => {
  const tmpFile = path.join(os.tmpdir(), `mcagent-voice-mod-${crypto.randomBytes(4).toString('hex')}.json`);
  t.after(() => fs.rmSync(tmpFile, { force: true }));

  // 准备一段有效 WAV 供 mock OpenAI 兼容 TTS 返回
  const raw = Buffer.alloc(4800 * 2);
  for (let i = 0; i < 4800; i++) raw.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 12000), i * 2);
  const sampleWav = pcmToWav(raw, 48000, 1);

  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => sampleWav.buffer.slice(sampleWav.byteOffset, sampleWav.byteOffset + sampleWav.byteLength),
  }));

  const actions = createActionRegistry({ allowSkills: true, allowDig: true });
  const fakeChat = {
    onFeed: () => () => {},
    isThinking: () => false,
    getHistory: () => [],
    async sendFromVoice(text) { return `收到：${text}`; },
  };
  const voice = createVoiceService({
    config: {
      npc: { name: '阿方' },
      minecraft: { username: 'AgentBot' },
      voice: { ttsProvider: 'openai', ttsBaseUrl: 'http://localhost:9999/v1', ttsVoice: 'nova', ttsFallbackMacos: false },
    },
    actions,
    chat: fakeChat,
    settingsFile: tmpFile,
  });
  t.after(() => voice.stop());

  const fakeBot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    username: 'AgentBot',
    entity: { position: { x: -572, y: 66, z: 27 } },
    health: 20,
  });
  voice.attach(fakeBot);
  fakeBot._client.emit('custom_payload', { channel: 'minecraft:register', data: Buffer.from('voicechat:secret\0') });

  // 模拟 Fabric 桥接 Mod 连入 /ws/voice
  const outChunks = [];
  const socket = Object.assign(new EventEmitter(), {
    remoteAddress: '127.0.0.1',
    destroyed: false,
    setNoDelay() {},
    write(c) {
      outChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      return true;
    },
    end() { this.destroyed = true; this.emit('close'); },
    destroy() { this.destroyed = true; this.emit('close'); },
  });
  voice.handleUpgrade({
    headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
  }, socket);
  outChunks.length = 0; // 清掉握手和 welcome

  // 1. Mod 上报 hello → 游戏内语音自动激活
  socket.emit('data', makeMaskedClientFrame(0x1, Buffer.from(JSON.stringify({
    type: 'hello', role: 'mod', modVersion: '0.1.0', svcAvailable: true,
  }))));
  assert.equal(voice.getStatus().active, true);
  outChunks.length = 0;

  // 2. 触发阿方播报 → 应向 Mod 推送 tts_start + 多帧 1920B 二进制 PCM + tts_end
  await voice.speakToGame('搞定啦，煤炭都放进箱子了。', { emotion: 'proud' });
  const frames = parseServerFrames(Buffer.concat(outChunks));
  const jsonMsgs = frames.filter((f) => f.opcode === 0x1).map((f) => JSON.parse(f.payload.toString('utf8')));
  const binFrames = frames.filter((f) => f.opcode === 0x2);

  assert.equal(jsonMsgs[0].type, 'tts_start');
  assert.equal(jsonMsgs[0].speaker, 'AgentBot');
  assert.equal(jsonMsgs[0].sampleRate, 48000);
  assert.equal(jsonMsgs[0].emotion, 'proud');
  assert.ok(binFrames.length >= 4);
  assert.ok(binFrames.every((f) => f.payload.length === SVC_FRAME_BYTES));
  assert.equal(jsonMsgs.at(-1).type, 'tts_end');
});

test('3000 端口 Web 语音 API 与无 Mod 时静默关闭验证', async (t) => {
  const tmpFile = path.join(os.tmpdir(), `mcagent-voice-web-${crypto.randomBytes(4).toString('hex')}.json`);
  t.after(() => fs.rmSync(tmpFile, { force: true }));

  const actions = createActionRegistry({ allowSkills: true, allowDig: true });
  const chatCalls = [];
  const fakeChat = {
    onFeed: () => () => {},
    isThinking: () => false,
    getHistory: () => [],
    async sendFromVoice(text, opts) {
      chatCalls.push({ text, opts });
      return `收到，我这就帮你处理：${text}`;
    },
  };
  const voice = createVoiceService({
    config: {
      npc: { name: '阿方' },
      minecraft: { username: 'AgentBot' },
      voice: { ttsProvider: 'macos', ttsVoice: 'Tingting' },
    },
    actions,
    chat: fakeChat,
    settingsFile: tmpFile,
  });
  t.after(() => voice.stop());

  // 绑定无 Mod 的假 bot：验证 handleAssistantReply 静默不触发播报
  const fakeBot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    username: 'AgentBot',
    entity: { position: { x: 0, y: 64, z: 0 } },
    health: 20,
  });
  voice.attach(fakeBot);
  voice.handleAssistantReply({ text: '普通回复', channel: 'chat' });
  assert.equal(voice.getStatus().active, false);
  assert.equal(voice.getStatus().speaking, false);

  let handler;
  t.mock.method(http, 'createServer', (fn) => {
    handler = fn;
    return { listen() {}, on() {}, close() {} };
  });
  const server = startWebServer({
    config,
    actions,
    chat: fakeChat,
    voice,
    botHandle: { getBot: () => fakeBot, getStatus: () => ({ state: 'online' }), onStatusChange: () => () => {} },
  });
  t.after(() => server.stop());

  async function request(url, body, headers = {}, remoteAddress = '127.0.0.1') {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? 'POST' : 'GET',
      url,
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', ...headers },
      socket: { remoteAddress },
    });
    let response;
    await handler(req, { writeHead() {}, end(text) { response = JSON.parse(text); } });
    return response;
  }

  const st = await request('/api/voice/status');
  assert.equal(st.wsPath, '/ws/voice');
  assert.equal(st.npcName, '阿方');
  assert.equal(st.active, false);

  // 非本机尝试写 API Key 必须被拦截
  const denied = await request('/api/voice/settings', { ttsApiKey: 'sk-hack' }, { host: '192.168.1.5:3000' }, '192.168.1.99');
  assert.equal(denied.ok, false);

  for (const route of ['simulate','audition','cancel','transcribe']) {
    const denied = await request('/api/voice/' + route, {text:'测试'}, {}, '192.168.1.99');
    assert.equal(denied.ok, false);
    const cross = await request('/api/voice/' + route, {text:'测试'}, {origin:'https://example.com'});
    assert.equal(cross.ok,false);
  }
  assert.equal(chatCalls.length,0);
  t.mock.method(voice,'transcribeOnly',async (buffer,format) => {
    assert.equal(format,'webm');
    assert.equal(buffer.toString(), 'mock');
    return {text:'去砍树',provider:'mock'};
  });
  const result = await request('/api/voice/transcribe',{audioBase64:Buffer.from('mock').toString('base64'),format:'webm'});
  assert.equal(result.text,'去砍树');
  assert.equal(chatCalls.length,0);

  // 本机保存普通偏好成功
  const saved = await request('/api/voice/settings', { voiceTrigger: 'direct', speakTaskResults: true });
  assert.equal(saved.ok, true);

  // 模拟一次语音对话（文本直通 + 本机 TTS 合成回复）
  const sim = await request('/api/voice/simulate', { text: '阿方帮我挖点煤', player: 'zz', echoToGame: false });
  assert.equal(sim.ok, true);
  assert.equal(sim.ignored, false);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].text, '阿方帮我挖点煤');
  if (process.platform === 'darwin') {
    assert.ok(sim.audio?.audioBase64?.length > 100);
  }
});

function bridgeFixture(t, options = {}, token = '') {
  const settingsFile = path.join(os.tmpdir(), 'mg-bridge-' + crypto.randomUUID() + '.json');
  const calls = [];
  const voice = createVoiceService({
    config: { voice: options, voiceBridgeToken: token },
    settingsFile,
    chat: { async sendFromVoice(text, opts) { calls.push({ text, opts }); return '好'; } },
  });
  t.after(() => { voice.stop(); fs.rmSync(settingsFile, { force: true }); });
  const bot = Object.assign(new EventEmitter(), { entity: {}, _client: new EventEmitter(), health: 20 });
  voice.attach(bot);
  function connect({ address = '127.0.0.1', headers = {}, first } = {}) {
    const written = [];
    const socket = Object.assign(new EventEmitter(), {
      remoteAddress: address, setNoDelay() {},
      write(data) { written.push(data); this.emit('sent', data); return true; },
      end(data) { if (data) written.push(data); this.emit('close'); },
    });
    const send = message => socket.emit('data', makeMaskedClientFrame(1, Buffer.from(JSON.stringify(message))));
    const binary = data => socket.emit('data', makeMaskedClientFrame(2, data));
    const request = { method: 'GET', socket, headers: { host: 'localhost:3000', upgrade: 'websocket',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', ...headers } };
    voice.handleUpgrade(request, socket, first && makeMaskedClientFrame(1, Buffer.from(JSON.stringify(first))));
    const handshake = written.shift();
    const messages = () => parseServerFrames(Buffer.concat(written)).filter(f => f.opcode === 1).map(f => JSON.parse(f.payload));
    return { socket, send, binary, handshake, messages };
  }
  return { voice, calls, bot, connect };
}
const hello = { type: 'hello', role: 'mod', svcAvailable: true, player: 'zz' };
const textCommand = { type: 'speech_text', text: '回家', player: 'zz' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('桥接默认限本机，拒绝外站、未握手指令、重复握手及未就绪的桥接', async t => {
  const { connect, voice, bot, calls } = bridgeFixture(t);
  assert.match(connect({ address: '192.168.0.2' }).handshake, /403/);
  assert.match(connect({ headers: { origin: 'https://example.com' } }).handshake, /403/);
  bot._client.emit('custom_payload', { channel: 'voicechat:secret' });
  const c = connect();
  c.send(null);
  c.send(textCommand);
  c.send({ ...hello, svcAvailable: false });
  assert.equal(voice.getStatus().active, false);
  c.send(hello);
  const live = connect({ first: hello });
  await tick();
  assert.equal(voice.getStatus().active, true);
  c.send(textCommand);
  assert.deepEqual(c.messages().filter(m => m.code).map(m => m.code),
    ['BAD_JSON','HELLO_REQUIRED','BAD_HELLO','VOICE_DISABLED']);
  live.send(textCommand);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(live.messages().at(-1).audio, null);
  voice.updateSettings({ enabled: false });
  live.send(textCommand);
  assert.equal(live.messages().at(-1).code, 'VOICE_DISABLED');
  assert.equal(calls.length, 1);
  live.socket.emit('error', new Error('connection reset'));
  assert.equal(voice.getStatus().modCount, 1);
  c.socket.emit('data', Buffer.from([0x81,0x00]));
  assert.equal(voice.getStatus().modCount, 0);
});

test('跨机令牌不会出现在状态中，重连后旧 bot 的事件不再影响当前连接', t => {
  const { connect, voice, bot } = bridgeFixture(t, {}, 'bridge-credential');
  const address = '192.168.0.2';
  assert.match(connect({address}).handshake, /403/);
  const c = connect({address, headers: { authorization: 'Bearer bridge-credential' }});
  c.send(hello);
  voice.attach(Object.assign(new EventEmitter(), {entity: {}, _client: new EventEmitter()}));
  bot.emit('end');
  assert.equal(bot.listenerCount('health'), 0);
  assert.equal(bot._client.listenerCount('custom_payload'), 0);
  assert.equal(voice.getStatus().active, true);
  assert.doesNotMatch(JSON.stringify(voice.getStatus()), /bridge-credential/);
});

test('播放首帧后插话，后续 PCM 及 tts_end 均停止发送', async t => {
  const { voice, connect } = bridgeFixture(t, { ttsProvider: 'openai', ttsFallbackMacos: false });
  t.mock.method(globalThis, 'fetch', async () => new Response(pcmToWav(Buffer.alloc(48000), 48000, 1)));
  const c = connect();
  c.send(hello);
  let sent = 0;
  c.socket.on('sent', frame => {
    if ((frame[0] & 15) !== 2) return;
    if (++sent === 1) queueMicrotask(() => c.send({ type: 'speech_start' }));
  });
  await voice.speakToGame('试试打断');
  assert.equal(sent, 1);
  assert.equal(voice.getStatus().speaking, false);
  assert.deepEqual(c.messages().filter(m => m.type.startsWith('tts_')).map(m => m.type), ['tts_start','tts_cancel']);
});

test('无效录音整段丢弃，识别期间关停或断线不会触发旧指令', async t => {
  const { voice, connect, calls } = bridgeFixture(t, { asrProvider:'openai', asrApiKey:'test' });
  let resolve, signal;
  t.mock.method(globalThis, 'fetch', (_, opts) => {
    signal = opts.signal;
    return new Promise(done => { resolve = done; });
  });
  for (const reason of ['disabled','closed']) {
    const c = connect();
    c.send(hello);
    c.send({ type:'speech_start', sampleRate:1 });
    assert.equal(c.messages().at(-1).code, 'BAD_AUDIO');
    c.send({ type:'speech_start' });
    c.binary(Buffer.alloc(20000, 64));
    c.binary(Buffer.alloc(1));
    c.send({ type:'speech_end' });
    assert.equal(c.messages().at(-1).code, 'NO_AUDIO');
    c.send({ type:'speech_start' });
    c.binary(Buffer.alloc(20000, 64));
    c.send({ type:'speech_end' });
    assert.equal(signal.aborted, false);
    if (reason === 'disabled') voice.updateSettings({ enabled:false });
    else c.socket.emit('close');
    assert.ok(signal.aborted);
    voice.updateSettings({ enabled:true });
    resolve(Response.json({text:'去挖矿'}));
    await tick();
    assert.equal(calls.length, 0);
  }
});

test('百炼 ASR 使用音频消息，切换接口不沿用旧密钥，环境密钥不写入配置', async t => {
  const file = path.join(os.tmpdir(), 'mg-' + crypto.randomUUID() + '.json');
  t.after(() => fs.rmSync(file, {force:true}));
  const env = { asrProvider: 'dashscope', asrApiKey: 'private-asr', ttsApiKey: 'private-tts' };
  const svc = createVoiceService({config: {voice: env}, settingsFile:file});
  t.after(() => svc.stop());
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    const body = JSON.parse(opts.body);
    assert.equal(body.model, 'qwen3-asr-flash');
    assert.match(body.messages[0].content[0].input_audio.data, /^data:audio\/wav;base64,UklG/);
    return Response.json({choices:[{message:{content:'阿方你好'}}]});
  });
  const result = await svc.transcribeOnly(pcmToWav(Buffer.alloc(48000), 48000, 1), 'wav');
  assert.equal(result.text,'阿方你好');
  svc.updateSettings({voiceTrigger:'mention'});
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/);
  const saved = svc.updateSettings({asrBaseUrl:'https://example.com',ttsProvider:'openai'});
  assert.equal(saved.asrKeyConfigured,false);
  assert.equal(saved.ttsKeyConfigured,false);
  assert.equal(loadVoiceSettings(env,file).asrApiKey,'');
});

test('桥接连续发送多段 PCM，长错误后仍能识别下一段，半关闭时清理未完成录音', async t => {
  const { voice, connect, calls } = bridgeFixture(t, { asrProvider:'openai', asrApiKey:'test' });
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++count === 1) throw new Error('model missing\n' + 'usage '.repeat(1200));
    return Response.json({text:'阿方你好'});
  });
  const c = connect();
  c.send(hello);
  const pcm = Buffer.alloc(SVC_FRAME_BYTES, 32);
  for (let turn = 0; turn < 4; turn++) {
    c.send({type:'speech_start', player:'zz', sampleRate:48000, channels:1, encoding:'pcm_s16le'});
    for (let i=0; i<100; i++) c.binary(pcm);
    c.send({type:'speech_end'});
    await tick();
    const last = c.messages().at(-1);
    if (turn === 0) assert.deepEqual(last, {type:'error',code:'VOICE_ERROR',message:'model missing'});
    else assert.equal(last.type,'asr_result');
    assert.equal(voice.getStatus().modCount,1);
  }
  c.send({type:'speech_start', player:'zz'});
  c.binary(pcm);
  c.socket.emit('end');
  assert.equal(voice.getStatus().modCount,0);
  const fresh = connect();
  fresh.send(hello);
  fresh.send({type:'speech_end'});
  assert.equal(fresh.messages().at(-1).code,'NO_AUDIO');
  assert.equal(calls.length,3);
});

test('口语化启动回复与系统日志分离，自然断句与英文物品 ID 自动中文化', () => {
  const chop = humanizeTaskStart('chop_tree', { trees: 2 }, '已开始技能：整棵砍 2 棵树');
  assert.match(chop, /两棵树/);
  assert.doesNotMatch(chop, /已开始技能/);
  assert.equal(humanizeTaskStart('chop_tree', { trees: 2 }, '已开始技能：整棵砍 2 棵树', '好呀，我去砍两棵，等我一会儿～'), '好呀，我去砍两棵，等我一会儿～');

  const cleaned = prepareSpokenText('【任务结果】「智能合成」完成：stone_pickaxe x1，coal x12 (-36, 60, -14)');
  assert.match(cleaned, /石镐/);
  assert.match(cleaned, /煤炭/);
  assert.doesNotMatch(cleaned, /任务结果|stone_pickaxe|-36/);

  const sentences = splitSpeechSentences('好呀，我先帮你把箱子理顺了。煤炭和圆石也都放进地下室了，放心吧！');
  assert.equal(sentences.length, 2);
});

test('豆包 V3 流式 NDJSON PCM 合成直出 48kHz 20ms 帧，且附带正确鉴权头', async (t) => {
  const captured = [];
  const pcm24kChunk = Buffer.alloc(1920, 12);
  const ndjson =
    JSON.stringify({ code: 0, message: '', data: pcm24kChunk.toString('base64') }) + '\n' +
    JSON.stringify({ code: 0, message: '', data: pcm24kChunk.toString('base64') }) + '\n' +
    JSON.stringify({ code: 20000000, message: 'ok' }) + '\n';

  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    captured.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(ndjson));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const frames = [];
  const res = await synthesizeSpeechStream('好呀，我去砍两棵树，等我一会儿～', {
    ttsProvider: 'doubao',
    ttsVoice: 'zh_female_meilinvyou_moon_bigtts',
    ttsBaseUrl: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
    ttsAppId: 'app-123',
    ttsResourceId: 'volc.service_type.10029',
    ttsApiKey: 'tok-xyz',
    ttsRate: -4,
    ttsStreaming: true,
    ttsFallbackMacos: false,
  }, {
    emotion: 'normal',
    onFrame: (f) => frames.push(f),
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].headers['X-Api-App-Id'], 'app-123');
  assert.equal(captured[0].headers['X-Api-Access-Key'], 'tok-xyz');
  assert.equal(captured[0].headers['X-Api-Resource-Id'], 'volc.service_type.10029');
  assert.equal(captured[0].body.req_params.audio_params.format, 'pcm');
  assert.equal(captured[0].body.req_params.speaker, 'zh_female_meilinvyou_moon_bigtts');
  assert.equal(res.provider, 'doubao');
  assert.ok(frames.length >= 4);
  assert.ok(frames.every((f) => f.length === SVC_FRAME_BYTES));
});
