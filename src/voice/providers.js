// 语音合成（TTS）与语音识别（ASR）可插拔引擎：
//   - TTS：免费 Edge-TTS（晓辰温柔御姐音，支持时钟偏差自愈与流式） / 豆包大模型 V3 流式 / 阿里云百炼 / OpenAI 兼容 / macOS 离线
//   - ASR：本机 whisper-cli（免费离线，自动扫描 models/） / OpenAI 兼容（如 Groq） / 阿里云百炼
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { createLogger } from '../logger.js';
import {
  createPcmStreamDecoder,
  createSilenceFrames,
  decodeAudioToPcm,
  pcmToWav,
  resamplePcm16,
  slicePcm48kFrames,
  SVC_FRAME_MS,
  SVC_SAMPLE_RATE,
} from './audio.js';
import { polishSpokenText, splitSpeechSentences } from './speechStyle.js';

const log = createLogger('voice');

const EDGE_TOKEN = process.env.VOICE_EDGE_TOKEN?.trim();
const EDGE_CHROMIUM_MAJOR = '143';
const EDGE_GEC_VER = '1-143.0.3650.75';
const MC_ASR_PROMPT = '阿方，我的世界，圆石，煤炭，铁矿，钻石，安全屋，地下室，工作台，熔炉，箱子，梯子，木门，下界，停下，跟我来，回家，挖矿，砍树，整理仓库。';

// 自动同步 Edge 服务端时间偏移，防止本机时钟与微软服务端相差 > 5 分钟导致 Sec-MS-GEC 403
let edgeClockSkewMs = 0;

/** 阿方 4 种典型场景的试听台词（用于 Web 音色试听台对比御姐声线） */
export const AUDITION_LINES = [
  { id: 'chat', emotion: 'normal', label: '日常闲聊（温柔知性）', text: '嗯？叫我呢。放心吧，手头这点活儿很快就好，你想先盖房子还是下去挖点煤？' },
  { id: 'urgent', emotion: 'urgent', label: '遇险提醒（短促清晰）', text: '小心！矿道拐角有骷髅，别硬上，我先退回安全屋门后。' },
  { id: 'proud', emotion: 'proud', label: '任务完成（轻松略带得意）', text: '搞定啦，这片煤矿全挖干净了，煤炭和圆石也都帮你分类放进地下室箱子了。' },
  { id: 'hurt', emotion: 'hurt', label: '受伤示弱（简短自然）', text: '唔……刚才被偷袭了一下，有点疼，我先吃口东西缓一缓。' },
];

/** 情绪到语速/音调的微调（贴合温柔知性御姐人设：日常舒缓、遇险急促、完工轻快、受伤柔和） */
export const EMOTION_PROFILES = {
  normal: { rateDelta: 0, pitchDelta: 0, label: '日常舒缓' },
  urgent: { rateDelta: 14, pitchDelta: 2, label: '遇险急促' },
  proud: { rateDelta: 4, pitchDelta: 1, label: '完工轻快' },
  hurt: { rateDelta: -6, pitchDelta: -1, label: '受伤柔和' },
};

/** 根据上下文自动推断情绪 */
export function inferEmotion(text, { ok, status, kind } = {}) {
  const s = String(text ?? '');
  if (kind === 'hurt' || /挨打|掉血|受伤|疼|危险|低血量/.test(s)) return 'hurt';
  if (kind === 'urgent' || /骷髅|苦力怕|僵尸|敌对生物|岩浆|撤退|破壁|小心|快跑/.test(s)) return 'urgent';
  if (ok === true || status === 'success' || /完成了|搞定|已回到|全挖|已验收|已建好|齐了/.test(s)) return 'proud';
  return 'normal';
}

/**
 * 将回复文本整理为适合御姐音口语播报的短句：
 * 去掉系统日志前缀、Markdown 符号与坐标串，把常见英文物品 ID 转为中文，保持自然口语节奏。
 */
export function prepareSpokenText(rawText, maxChars = 160) {
  return polishSpokenText(rawText, maxChars);
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function generateEdgeSecMsGec() {
  let ticks = Math.floor((Date.now() + edgeClockSkewMs) / 1000) + 11644473600;
  ticks -= ticks % 300;
  const winTicks = BigInt(ticks) * 10000000n;
  return crypto.createHash('sha256').update(`${winTicks}${EDGE_TOKEN}`).digest('hex').toUpperCase();
}

const EDGE_DEPRECATED_VOICES = new Set(['zh-CN-XiaochenNeural', 'zh-CN-XiaomoNeural', 'zh-CN-XiaoruiNeural']);
function normalizeEdgeVoice(voice) {
  if (!voice || !voice.includes('Neural') || EDGE_DEPRECATED_VOICES.has(voice)) return 'zh-CN-XiaoxiaoNeural';
  return voice;
}
const EDGE_HOST = 'api.msedgeservices.com';
const EDGE_WS_PATH = '/tts/cognitiveservices/websocket/v1';

/** 单次 Edge-TTS WebSocket 合成，支持边收到音频分片边通过 onAudioChunk 流式回调 */
function synthesizeEdgeTtsOnce(text, { voice, rate = -4, pitch = -2, signal = null, onAudioChunk = null } = {}) {
  return new Promise((resolve, reject) => {
    const connId = crypto.randomBytes(16).toString('hex');
    const wsKey = crypto.randomBytes(16).toString('base64');
    if (!EDGE_TOKEN || !/^[a-zA-Z0-9_-]+$/.test(EDGE_TOKEN))
      return reject(new Error('请在 .env 配置有效的 VOICE_EDGE_TOKEN，或选择其他语音引擎'));
    const gec = generateEdgeSecMsGec();
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const reqPath =
      `${EDGE_WS_PATH}?Ocp-Apim-Subscription-Key=${EDGE_TOKEN}` +
      `&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_GEC_VER}&ConnectionId=${connId}`;

    const socket = tls.connect({
      host: EDGE_HOST,
      port: 443,
      servername: EDGE_HOST,
    });

    let settled = false;
    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    const audioChunks = [];
    const timeout = setTimeout(() => finish(new Error('Edge-TTS 合成超时')), 15000);

    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      try { socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(buf);
    };

    const onAbort = () => {
      const e = new Error('TTS 已取消');
      e.name = 'AbortError';
      finish(e);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    function sendMaskedText(str) {
      const payload = Buffer.from(str, 'utf8');
      const mask = crypto.randomBytes(4);
      const len = payload.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(6);
        header[0] = 0x81;
        header[1] = 0x80 | len;
        mask.copy(header, 2);
      } else {
        header = Buffer.alloc(8);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
        mask.copy(header, 4);
      }
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
      socket.write(Buffer.concat([header, masked]));
    }

    socket.on('secureConnect', () => {
      socket.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: ${EDGE_HOST}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Pragma: no-cache\r\n` +
          `Cache-Control: no-cache\r\n` +
          `Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n` +
          `Cookie: MUID=${muid};\r\n` +
          `User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_CHROMIUM_MAJOR}.0.0.0\r\n\r\n`,
      );
    });

    socket.on('data', (chunk) => {
      if (settled) return;
      recvBuf = Buffer.concat([recvBuf, chunk]);

      if (!upgraded) {
        const headerEnd = recvBuf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headText = recvBuf.subarray(0, headerEnd).toString('utf8');
        if (!/^HTTP\/1\.1 101 /i.test(headText)) {
          const statusLine = headText.split('\r\n')[0];
          const dateMatch = headText.match(/^Date:\s*(.+)$/im);
          const err = new Error(`Edge-TTS 握手被拒：${statusLine}`);
          if (/\b403\b/.test(statusLine) && dateMatch) {
            const serverMs = Date.parse(dateMatch[1].trim());
            if (Number.isFinite(serverMs)) {
              err.serverDateMs = serverMs;
            }
          }
          return finish(err);
        }
        upgraded = true;
        recvBuf = recvBuf.subarray(headerEnd + 4);

        const ts = new Date(Date.now() + edgeClockSkewMs).toUTCString();
        const cfg =
          `X-Timestamp:${ts}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                  outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
                },
              },
            },
          });
        sendMaskedText(cfg);

        const rateStr = `${rate >= 0 ? '+' : ''}${Math.round(rate)}%`;
        const pitchStr = `${pitch >= 0 ? '+' : ''}${Math.round(pitch)}Hz`;
        const reqId = crypto.randomBytes(16).toString('hex');
        const ssml =
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
          `<voice name='${escapeXml(normalizeEdgeVoice(voice))}'>` +
          `<prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>${escapeXml(text)}</prosody>` +
          `</voice></speak>`;
        const msg =
          `X-RequestId:${reqId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${ts}Z\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml;
        sendMaskedText(msg);
      }

      // 解析服务端返回帧
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        let len = recvBuf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (recvBuf.length < 4) return;
          len = recvBuf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (recvBuf.length < 10) return;
          len = Number(recvBuf.readBigUInt64BE(2));
          off = 10;
        }
        if (recvBuf.length < off + len) return;
        const payload = recvBuf.subarray(off, off + len);
        recvBuf = recvBuf.subarray(off + len);

        if (opcode === 0x8) {
          if (audioChunks.length) return finish(null, Buffer.concat(audioChunks));
          const closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 0;
          const closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8').trim() : '';
          return finish(new Error(`Edge-TTS 提前断开连接${closeCode ? ` (${closeCode}${closeReason ? ': ' + closeReason : ''})` : ''}`));
        }
        if (opcode === 0x1) {
          const str = payload.toString('utf8');
          if (str.includes('Path:turn.end')) {
            if (!audioChunks.length) return finish(new Error('Edge-TTS 返回空音频'));
            return finish(null, Buffer.concat(audioChunks));
          }
        } else if (opcode === 0x2 && payload.length > 2) {
          const headerLen = payload.readUInt16BE(0);
          const headerStr = payload.subarray(2, 2 + headerLen).toString('utf8');
          if (headerStr.includes('Path:audio')) {
            const mp3Chunk = Buffer.from(payload.subarray(2 + headerLen));
            if (mp3Chunk.length) {
              audioChunks.push(mp3Chunk);
              try { onAudioChunk?.(mp3Chunk); } catch {}
            }
          }
        }
      }
    });

    socket.on('error', (err) => finish(new Error(`Edge-TTS 连接失败：${err.message}`)));
    socket.on('close', () => {
      if (!settled) {
        if (audioChunks.length) finish(null, Buffer.concat(audioChunks));
        else finish(new Error('Edge-TTS 连接关闭且无音频返回'));
      }
    });
  });
}

/** 零依赖 TLS WebSocket 客户端直连微软免费 Edge-TTS，带 403 时钟偏差自动对齐重试 */
async function synthesizeEdgeTts(text, opts = {}) {
  try {
    return await synthesizeEdgeTtsOnce(text, opts);
  } catch (err) {
    if (err.serverDateMs && !opts.signal?.aborted) {
      const nextSkew = err.serverDateMs - Date.now();
      if (Math.abs(nextSkew - edgeClockSkewMs) > 60_000) {
        edgeClockSkewMs = nextSkew;
        log.info(`已自动校准 Edge-TTS 服务器时钟偏差（${Math.round(nextSkew / 1000)}s），立即重试`);
        return synthesizeEdgeTtsOnce(text, opts);
      }
    }
    throw err;
  }
}

/**
 * 豆包（火山引擎）大模型 V3 单向流式语音合成：
 *   - 端点：https://openspeech.bytedance.com/api/v3/tts/unidirectional
 *   - 支持流式 NDJSON 返回 base64 PCM（24kHz，直出零 ffmpeg 延迟）或 MP3（浏览器试听）
 */
async function synthesizeDoubaoTts(text, settings, { rate = 0, wantPcm = false, onAudioChunk = null, signal = null } = {}) {
  if (!settings.ttsAppId) throw new Error('未配置豆包语音 AppID（X-Api-App-Id）');
  if (!settings.ttsApiKey) throw new Error('未配置豆包语音 Access Token（X-Api-Access-Key）');
  const endpoint = (settings.ttsBaseUrl || 'https://openspeech.bytedance.com/api/v3/tts/unidirectional').replace(/\/+$/, '');
  const format = wantPcm ? 'pcm' : 'mp3';
  const speechRate = Math.max(-50, Math.min(100, Math.round(Number(rate) || 0)));

  const resp = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-App-Id': settings.ttsAppId,
      'X-Api-Access-Key': settings.ttsApiKey,
      'X-Api-Resource-Id': settings.ttsResourceId || 'volc.service_type.10029',
    },
    body: JSON.stringify({
      user: { uid: 'mcagent' },
      req_params: {
        text,
        speaker: settings.ttsVoice || 'zh_female_meilinvyou_moon_bigtts',
        audio_params: {
          format,
          sample_rate: 24000,
          speech_rate: speechRate,
          loudness_rate: 0,
        },
      },
    }),
    signal,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`豆包 TTS 失败（HTTP ${resp.status}）${errText ? '：' + errText.slice(0, 120) : ''}`);
  }

  const audioChunks = [];
  const reader = resp.body?.getReader?.();
  if (!reader) {
    const raw = await resp.text();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let event;
      try { event = JSON.parse(trimmed); } catch { continue; }
      if (event?.data) {
        const chunk = Buffer.from(event.data, 'base64');
        if (chunk.length) {
          audioChunks.push(chunk);
          onAudioChunk?.(chunk);
        }
      } else if (event?.code && event.code !== 0 && event.code !== 20000000) {
        throw new Error(`豆包 TTS 返回错误（${event.code}）：${event.message || '请检查 AppID / Token / 音色权限'}`);
      }
    }
  } else {
    const decoder = new TextDecoder('utf-8');
    let lineBuf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        lineBuf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = lineBuf.indexOf('\n')) >= 0) {
          const trimmed = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          if (!trimmed) continue;
          let event;
          try { event = JSON.parse(trimmed); } catch { continue; }
          if (event?.data) {
            const chunk = Buffer.from(event.data, 'base64');
            if (chunk.length) {
              audioChunks.push(chunk);
              onAudioChunk?.(chunk);
            }
          } else if (event?.code && event.code !== 0 && event.code !== 20000000) {
            throw new Error(`豆包 TTS 返回错误（${event.code}）：${event.message || '请检查 AppID / Token / 音色权限'}`);
          }
        }
      }
      const rest = (lineBuf + decoder.decode()).trim();
      if (rest) {
        try {
          const event = JSON.parse(rest);
          if (event?.data) {
            const chunk = Buffer.from(event.data, 'base64');
            if (chunk.length) {
              audioChunks.push(chunk);
              onAudioChunk?.(chunk);
            }
          } else if (event?.code && event.code !== 0 && event.code !== 20000000) {
            throw new Error(`豆包 TTS 返回错误（${event.code}）：${event.message || '请检查 AppID / Token / 音色权限'}`);
          }
        } catch (err) {
          if (err.message?.startsWith('豆包 TTS')) throw err;
        }
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  if (!audioChunks.length) throw new Error('豆包 TTS 未返回音频数据');
  const full = Buffer.concat(audioChunks);
  return {
    buffer: full,
    format,
    mimeType: wantPcm ? 'audio/pcm' : 'audio/mpeg',
    sampleRate: 24000,
  };
}

/** 阿里云百炼 DashScope TTS（Qwen3-TTS-Flash） */
async function synthesizeDashScopeTts(text, settings, { signal = null } = {}) {
  if (!settings.ttsApiKey) throw new Error('未配置阿里云百炼 TTS API Key');
  const baseUrl = (settings.ttsBaseUrl || 'https://dashscope.aliyuncs.com/api/v1').replace(/\/+$/, '');
  if (new URL(baseUrl).hostname === 'api.openai.com') throw new Error('请填写百炼 TTS 地址');
  const endpoint = `${baseUrl}/services/aigc/multimodal-generation/generation`;
  const resp = await fetch(endpoint, {
    method: 'POST', redirect: 'error',
    headers: {
      Authorization: `Bearer ${settings.ttsApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: settings.ttsModel || 'qwen3-tts-flash',
      input: {
        text,
        voice: settings.ttsVoice || 'Serena',
        language_type: 'Chinese',
      },
    }),
    signal,
  });
  if (!resp.ok) {
    await resp.body?.cancel?.();
    throw new Error(`阿里云百炼 TTS 失败（HTTP ${resp.status}）`);
  }
  const data = await resp.json();
  const audioInfo = data?.output?.audio;
  if (audioInfo?.data) {
    return { buffer: Buffer.from(audioInfo.data, 'base64'), format: 'wav', mimeType: 'audio/wav' };
  }
  if (audioInfo?.url) {
    if (new URL(audioInfo.url).protocol !== 'https:') throw new Error('无效的百炼音频地址');
    const audioResp = await fetch(audioInfo.url, { signal, redirect: 'error' });
    if (!audioResp.ok) throw new Error(`下载百炼合成音频失败（HTTP ${audioResp.status}）`);
    const ab = await audioResp.arrayBuffer();
    const ct = audioResp.headers.get('content-type') || 'audio/wav';
    return {
      buffer: Buffer.from(ab),
      format: ct.includes('mpeg') || ct.includes('mp3') ? 'mp3' : 'wav',
      mimeType: ct.split(';')[0],
    };
  }
  throw new Error(`阿里云百炼 TTS 未返回音频`);
}

/** OpenAI 兼容 /v1/audio/speech（适配 GPT-SoVITS / CosyVoice 本地服 / Fish-Speech / OpenAI） */
async function synthesizeOpenAiTts(text, settings, { rate = 0, signal = null } = {}) {
  const baseUrl = (settings.ttsBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (new URL(baseUrl).hostname === 'dashscope.aliyuncs.com' && baseUrl.endsWith('/api/v1')) throw new Error('请填写 OpenAI 兼容 TTS 地址');
  const endpoint = /\/audio\/speech$/i.test(baseUrl) ? baseUrl : `${baseUrl}/audio/speech`;
  const speed = Math.max(0.5, Math.min(2.0, Number((1 + rate / 100).toFixed(2))));
  const headers = { 'Content-Type': 'application/json' };
  if (settings.ttsApiKey) headers.Authorization = `Bearer ${settings.ttsApiKey}`;
  const resp = await fetch(endpoint, {
    method: 'POST', redirect: 'error',
    headers,
    body: JSON.stringify({
      model: settings.ttsModel || 'tts-1',
      voice: settings.ttsVoice || 'nova',
      input: text,
      response_format: 'mp3',
      speed,
    }),
    signal,
  });
  if (!resp.ok) {
    await resp.body?.cancel?.();
    throw new Error(`OpenAI 兼容 TTS 失败（HTTP ${resp.status}）`);
  }
  const ab = await resp.arrayBuffer();
  const buf = Buffer.from(ab);
  const isWav = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF';
  return { buffer: buf, format: isWav ? 'wav' : 'mp3', mimeType: isWav ? 'audio/wav' : 'audio/mpeg' };
}

/** macOS 本机离线 /usr/bin/say 兜底（零网络、免费，导出 16-bit WAV） */
function synthesizeMacosTts(text, { voice = 'Tingting', rate = 0, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') {
      return reject(new Error('本地 say 语音仅支持 macOS'));
    }
    const tmpWav = path.join(os.tmpdir(), `mcagent-tts-${crypto.randomBytes(6).toString('hex')}.wav`);
    const wpm = Math.max(130, Math.min(250, Math.round(180 * (1 + rate / 100))));
    const safeVoice = /^[A-Za-z0-9 _()-]{1,40}$/.test(voice) ? voice : 'Tingting';
    const child = spawn('say', ['-v', safeVoice, '-r', String(wpm), '--file-format=WAVE', '--data-format=LEI16@22050', '-o', tmpWav, '--', text], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const errChunks = [];
    let settled = false;

    const cleanup = () => {
      try { fs.rmSync(tmpWav, { force: true }); } catch {}
    };
    const finish = (err, buf) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        cleanup();
        reject(err);
      } else {
        cleanup();
        resolve({ buffer: buf, format: 'wav', mimeType: 'audio/wav' });
      }
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      const e = new Error('TTS 已取消');
      e.name = 'AbortError';
      finish(e);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => finish(new Error(`调用 macOS say 失败：${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        return finish(new Error(`macOS say 失败（退出码 ${code}）：${Buffer.concat(errChunks).toString('utf8').trim()}`));
      }
      try {
        const buf = fs.readFileSync(tmpWav);
        finish(null, buf);
      } catch (e) {
        finish(e);
      }
    });
  });
}

/**
 * 统一语音合成入口：按配置调用对应 TTS 引擎，并按需解码成 48kHz 单声道 PCM 供游戏 3D 播放。
 */
export async function synthesizeSpeech(rawText, settings, { emotion = 'normal', needPcm48k = false, signal = null } = {}) {
  signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  signal.throwIfAborted();
  const spoken = prepareSpokenText(rawText);
  if (!spoken) throw new Error('播报文本为空');

  const profile = EMOTION_PROFILES[emotion] ?? EMOTION_PROFILES.normal;
  const effectiveRate = (Number(settings.ttsRate) || 0) + profile.rateDelta;
  const effectivePitch = (Number(settings.ttsPitch) || 0) + profile.pitchDelta;

  let provider = settings.ttsProvider || 'edge';
  let voice = settings.ttsVoice;
  let audio;
  let fallbackUsed = false;

  const runProvider = async (p) => {
    if (p === 'edge') {
      const edgeVoice = normalizeEdgeVoice(voice);
      voice = edgeVoice;
      const mp3 = await synthesizeEdgeTts(spoken, {
        voice: edgeVoice,
        rate: effectiveRate,
        pitch: effectivePitch,
        signal,
      });
      return { buffer: mp3, format: 'mp3', mimeType: 'audio/mpeg' };
    }
    if (p === 'doubao') {
      return synthesizeDoubaoTts(spoken, settings, { rate: effectiveRate, wantPcm: false, signal });
    }
    if (p === 'dashscope') {
      return synthesizeDashScopeTts(spoken, settings, { signal });
    }
    if (p === 'openai') {
      return synthesizeOpenAiTts(spoken, settings, { rate: effectiveRate, signal });
    }
    if (p === 'macos') {
      const macVoice = ['Tingting', 'Meijia'].includes(voice) ? voice : 'Tingting';
      voice = macVoice;
      return synthesizeMacosTts(spoken, { voice: macVoice, rate: effectiveRate, signal });
    }
    throw new Error(`未知 TTS 引擎：${p}`);
  };

  try {
    audio = await runProvider(provider);
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') throw err;
    if (provider !== 'macos' && settings.ttsFallbackMacos && process.platform === 'darwin') {
      log.warn(`${provider} TTS 不可用（${err.message}），自动回退到 macOS 本地离线语音`);
      provider = 'macos';
      voice = 'Tingting';
      fallbackUsed = true;
      audio = await runProvider('macos');
    } else {
      throw err;
    }
  }

  let pcm48k = null;
  let durationMs = 0;
  if (needPcm48k) {
    pcm48k = audio.format === 'pcm'
      ? resamplePcm16(audio.buffer, audio.sampleRate || 24000, SVC_SAMPLE_RATE)
      : await decodeAudioToPcm(audio.buffer, { sampleRate: SVC_SAMPLE_RATE, inputFormat: audio.format, signal });
    durationMs = Math.round((pcm48k.length / 2 / SVC_SAMPLE_RATE) * 1000);
  }

  return {
    text: spoken,
    emotion,
    provider,
    voice,
    fallbackUsed,
    buffer: audio.buffer,
    format: audio.format,
    mimeType: audio.mimeType,
    pcm48k,
    durationMs,
  };
}

/**
 * 端到端流式语音合成（供游戏内 3D 语音实时播报）：
 *   1. 对支持流式的引擎（豆包 V3 流式 PCM、Edge-TTS 流式 MP3）边收到分片边解码并回调 onFrame(20ms PCM)；
 *   2. 对多句长回复按中文自然标点拆句，播放第 1 句的同时后台并发预合成第 2 句，句间插入 180ms 自然换气停顿。
 */
export async function synthesizeSpeechStream(rawText, settings, { emotion = 'normal', onFrame, signal = null } = {}) {
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000);
  effectiveSignal.throwIfAborted();
  const spoken = prepareSpokenText(rawText);
  if (!spoken) throw new Error('播报文本为空');

  const profile = EMOTION_PROFILES[emotion] ?? EMOTION_PROFILES.normal;
  const effectiveRate = (Number(settings.ttsRate) || 0) + profile.rateDelta;
  const effectivePitch = (Number(settings.ttsPitch) || 0) + profile.pitchDelta;
  const sentences = settings.ttsStreaming === false ? [spoken] : splitSpeechSentences(spoken);

  let activeProvider = settings.ttsProvider || 'edge';
  let activeVoice = settings.ttsVoice;
  let fallbackUsed = false;
  let totalFrames = 0;

  const emitFrame = (frame) => {
    if (effectiveSignal.aborted) return;
    totalFrames += 1;
    onFrame(frame);
  };

  async function streamSingleSentence(sentenceText, emitDirect) {
    const collected = emitDirect ? null : [];
    const sink = emitDirect ? emitFrame : (f) => collected.push(f);

    const run = async (p) => {
      if (p === 'doubao') {
        const decoder = createPcmStreamDecoder({
          inputFormat: 'pcm',
          inputSampleRate: 24000,
          sampleRate: SVC_SAMPLE_RATE,
          onFrame: sink,
          signal: effectiveSignal,
        });
        try {
          await synthesizeDoubaoTts(sentenceText, settings, {
            rate: effectiveRate,
            wantPcm: true,
            onAudioChunk: (chunk) => decoder.write(chunk),
            signal: effectiveSignal,
          });
          await decoder.end();
        } catch (err) {
          decoder.abort();
          throw err;
        }
        return;
      }

      if (p === 'edge') {
        activeVoice = normalizeEdgeVoice(activeVoice);
        const decoder = createPcmStreamDecoder({
          inputFormat: 'mp3',
          sampleRate: SVC_SAMPLE_RATE,
          onFrame: sink,
          signal: effectiveSignal,
        });
        try {
          await synthesizeEdgeTts(sentenceText, {
            voice: activeVoice,
            rate: effectiveRate,
            pitch: effectivePitch,
            onAudioChunk: (chunk) => decoder.write(chunk),
            signal: effectiveSignal,
          });
          await decoder.end();
        } catch (err) {
          decoder.abort();
          throw err;
        }
        return;
      }

      // 其他引擎（dashscope / openai / macos）按整句合成后切片输出
      const res = await synthesizeSpeech(sentenceText, { ...settings, ttsProvider: p, ttsVoice: activeVoice, ttsFallbackMacos: false }, {
        emotion,
        needPcm48k: true,
        signal: effectiveSignal,
      });
      for (const frame of slicePcm48kFrames(res.pcm48k)) sink(frame);
    };

    const framesBefore = totalFrames;
    try {
      await run(activeProvider);
    } catch (err) {
      if (effectiveSignal.aborted || err.name === 'AbortError') throw err;
      // 若尚未输出任何音频帧且允许本机回退，则无缝降级为 macOS 离线语音
      const alreadyEmitted = emitDirect ? totalFrames > framesBefore : collected.length > 0;
      if (!alreadyEmitted && activeProvider !== 'macos' && settings.ttsFallbackMacos && process.platform === 'darwin') {
        log.warn(`${activeProvider} 流式 TTS 不可用（${err.message}），自动回退到 macOS 本地离线语音`);
        activeProvider = 'macos';
        activeVoice = 'Tingting';
        fallbackUsed = true;
        await run('macos');
      } else {
        throw err;
      }
    }
    return collected;
  }

  if (sentences.length === 1) {
    await streamSingleSentence(sentences[0], true);
  } else {
    // 流水线：当前句直出播放的同时，并发预合成下一句，实现句间零等待
    let nextTask = null;
    for (let i = 0; i < sentences.length; i++) {
      effectiveSignal.throwIfAborted();
      if (i === 0) {
        nextTask = streamSingleSentence(sentences[1], false).catch((e) => ({ __err: e }));
        await streamSingleSentence(sentences[0], true);
      } else {
        const prefetched = await nextTask;
        nextTask = i + 1 < sentences.length
          ? streamSingleSentence(sentences[i + 1], false).catch((e) => ({ __err: e }))
          : null;
        if (prefetched?.__err) throw prefetched.__err;
        for (const pauseFrame of createSilenceFrames(180)) emitFrame(pauseFrame);
        for (const frame of prefetched || []) emitFrame(frame);
      }
    }
  }

  return {
    text: spoken,
    emotion,
    provider: activeProvider,
    voice: activeVoice,
    fallbackUsed,
    totalFrames,
    durationMs: totalFrames * SVC_FRAME_MS,
  };
}

// ======================================================
// ASR（语音识别：玩家语音 PCM / WAV → 中文文本）
// ======================================================

const DEFAULT_WHISPER_MODELS = [
  'models/ggml-small.bin',
  'models/ggml-base.bin',
  'models/ggml-medium.bin',
  'models/ggml-large-v3-turbo.bin',
  'models/ggml-tiny.bin',
];

function resolveWhisperModelPath(configured) {
  if (configured) return configured;
  for (const rel of DEFAULT_WHISPER_MODELS) {
    const abs = path.resolve(rel);
    if (fs.existsSync(abs)) return abs;
  }
  return '';
}

// 仅在加速后端失败时重试。当前进程后续录音直接沿用可用的 CPU 后端。
const cpuWhisperBins = new Set();
async function runLocalWhisper(wavBuffer, settings, { signal = null } = {}) {
  const bin = settings.whisperBin || 'whisper-cli';
  const cpu = cpuWhisperBins.has(bin);
  try {
    return await recognizeLocal(wavBuffer, settings, signal, cpu);
  } catch (err) {
    if (cpu || signal?.aborted || err.code !== 'WHISPER_GPU_ERROR') throw err;
    log.warn('Whisper 硬件加速不可用，正在用 CPU 重试本次录音');
    const text = await recognizeLocal(wavBuffer, settings, signal, true);
    cpuWhisperBins.add(bin);
    return text;
  }
}

function recognizeLocal(wavBuffer, settings, signal, cpu) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const bin = settings.whisperBin || 'whisper-cli';
    const modelPath = resolveWhisperModelPath(settings.whisperModelPath);
    if (!modelPath) {
      return reject(new Error('未找到本机 Whisper 模型文件：请下载 ggml-small.bin（或 ggml-base.bin）放到项目 models/ 目录，或在语音设置中填写模型路径'));
    }
    const tmpWav = path.join(os.tmpdir(), `mcagent-asr-${crypto.randomBytes(6).toString('hex')}.wav`);
    fs.writeFileSync(tmpWav, wavBuffer, { flag: 'wx', mode: 0o600 });

    const args = [...(cpu ? ['--no-gpu'] : []), '-m', modelPath, '-l', 'zh', '--no-timestamps', '--prompt', MC_ASR_PROMPT, '-f', tmpWav];

    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const cleanup = () => {
      try { fs.rmSync(tmpWav, { force: true }); } catch {}
    };
    const finish = (err, text) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      cleanup();
      if (err) reject(err);
      else resolve(text);
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      const e = new Error('ASR 已取消');
      e.name = 'AbortError';
      finish(e);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => finish(new Error(`未找到本机 Whisper（${bin}）：${err.message}`)));
    child.on('close', (code, termination) => {
      if (settled) return;
      if (code !== 0) {
        const lines = Buffer.concat(errChunks).toString('utf8').trim().split(/\r?\n/);
        const detail = lines.find(line => /failed|error|invalid/i.test(line)) || lines[0] || '未知错误';
        const error = new Error('本机 Whisper 识别失败（' + (code ?? termination) + '）：' + detail.slice(0, 220));
        if (lines.some(line => /(?:metal|cuda|gpu|MTL0).*(?:failed|error)|failed.*(?:metal|cuda|gpu|MTL0)/i.test(line))) {
          error.code = 'WHISPER_GPU_ERROR';
        }
        return finish(error);
      }
      const text = Buffer.concat(outChunks)
        .toString('utf8')
        .replace(/\[[^\]]*\]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      finish(null, text);
    });
  });
}

async function runOpenAiAsr(audioBuffer, settings, { mimeType = 'audio/wav', ext = 'wav', signal = null } = {}) {
  if (!settings.asrApiKey && !['127.0.0.1','localhost','[::1]'].includes(new URL(settings.asrBaseUrl).hostname)) {
    throw new Error('未配置云端 ASR API Key');
  }
  const baseUrl = (settings.asrBaseUrl || 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
  const endpoint = /\/audio\/transcriptions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([audioBuffer], { type: mimeType }), `speech.${ext}`);
  form.append('model', settings.asrModel || 'whisper-large-v3-turbo');
  form.append('language', 'zh');
  form.append('prompt', MC_ASR_PROMPT);

  const headers = {};
  if (settings.asrApiKey) headers.Authorization = `Bearer ${settings.asrApiKey}`;
  const resp = await fetch(endpoint, { method: 'POST', headers, body: form, signal, redirect: 'error' });
  if (!resp.ok) {
    await resp.body?.cancel?.();
    throw new Error(`云端 ASR 失败（HTTP ${resp.status}）`);
  }
  const data = await resp.json();
  return String(data?.text ?? '').trim();
}

/**
 * 统一语音识别入口：支持直接传入 48kHz/16kHz PCM 或 WAV/WebM 音频。
 */
export async function transcribeAudio(inputBuffer, settings, { format = 'pcm', sampleRate = SVC_SAMPLE_RATE, signal = null } = {}) {
  signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
  signal.throwIfAborted();
  if (!inputBuffer?.length || !['pcm','wav','ogg','mp3','webm','mp4','m4a'].includes(format)) throw new Error('录音为空或格式不支持');
  let wavBuffer;
  if (format === 'pcm') {
    const pcm16k = sampleRate === 16000 ? inputBuffer : resamplePcm16(inputBuffer, sampleRate, 16000);
    wavBuffer = pcmToWav(pcm16k, 16000, 1);

  } else {
    const pcm16k = await decodeAudioToPcm(inputBuffer, { sampleRate: 16000, inputFormat: ['m4a','mp4'].includes(format) ? 'mov' : format, signal, maxSeconds: 30 });
    wavBuffer = pcmToWav(pcm16k, 16000, 1);
  }

  let provider = settings.asrProvider || 'auto';
  if (provider === 'auto') {
    if (settings.asrApiKey && !settings.whisperModelPath) provider = 'openai';
    else provider = 'whisper_local';
  }

  if (provider === 'whisper_local') {
    const text = await runLocalWhisper(wavBuffer, settings, { signal });
    return { text, provider: 'whisper_local' };
  }
  if (provider === 'dashscope') {
    if (!settings.asrApiKey) throw new Error('未配置百炼 ASR 密钥');
    const base = settings.asrBaseUrl.replace(/\/+$/, '');
    if (new URL(base).hostname === 'api.groq.com') throw new Error('请将百炼 ASR 地址改为百炼 compatible-mode/v1 接口');
    const url = base.endsWith('/chat/completions') ? base : base + '/chat/completions';
    const data = 'data:audio/wav;base64,' + wavBuffer.toString('base64');
    const response = await fetch(url, {
      method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + settings.asrApiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.asrModel || 'qwen3-asr-flash',
        messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data } }] }],
      }),
    });
    if (!response.ok) throw new Error('百炼 ASR 失败（HTTP ' + response.status + '）');
    const text = (await response.json())?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new Error('百炼 ASR 未返回识别文字');
    return { text: text.trim(), provider };
  }
  if (provider === 'openai') {
    const text = await runOpenAiAsr(wavBuffer, settings, { signal });
    return { text, provider };
  }
  throw new Error(`未知 ASR 引擎：${provider}`);
}
