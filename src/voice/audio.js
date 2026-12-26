// 音频编解码与 PCM 工具：负责 Simple Voice Chat 的 48kHz 20ms 单声道帧切片、WAV 封装、重采样与 ffmpeg 解码。
import { spawn } from 'node:child_process';

export const SVC_SAMPLE_RATE = 48000;
export const SVC_CHANNELS = 1;
export const SVC_FRAME_MS = 20;
export const SVC_FRAME_SAMPLES = (SVC_SAMPLE_RATE * SVC_FRAME_MS) / 1000; // 960 samples
export const SVC_FRAME_BYTES = SVC_FRAME_SAMPLES * 2; // 1920 bytes (16-bit signed LE)

/** 将 16-bit signed LE PCM 打包成标准 WAV（纯 JS，零外部依赖） */
export function pcmToWav(pcmBuffer, sampleRate = 16000, channels = 1) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  const blockAlign = channels * 2;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** 轻量线性重采样（常用于 48kHz → 16kHz 送 ASR，避免频繁拉起子进程） */
export function resamplePcm16(pcmBuffer, fromRate, toRate) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  if (!pcm.length || fromRate === toRate) return pcm;
  const inSamples = Math.floor(pcm.length / 2);
  const ratio = fromRate / toRate;
  const outSamples = Math.max(1, Math.floor(inSamples / ratio));
  const out = Buffer.allocUnsafe(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = pcm.readInt16LE(Math.min(idx, inSamples - 1) * 2);
    const s1 = pcm.readInt16LE(Math.min(idx + 1, inSamples - 1) * 2);
    const val = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return out;
}

/** 计算 16-bit PCM 的 RMS 能量（0~1），过滤误触按键产生的纯静音 */
export function pcmRms(pcmBuffer) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

/**
 * 将 48kHz 单声道 16-bit PCM 按 20ms（1920 字节）切片，末帧不足补零，
 * 以便直接喂给 Simple Voice Chat 的 Opus 编码器。
 */
export function slicePcm48kFrames(pcmBuffer, frameBytes = SVC_FRAME_BYTES) {
  const pcm = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  if (!pcm.length) return [];
  const frames = [];
  for (let offset = 0; offset < pcm.length; offset += frameBytes) {
    const slice = pcm.subarray(offset, offset + frameBytes);
    if (slice.length === frameBytes) {
      frames.push(slice);
    } else {
      const padded = Buffer.alloc(frameBytes);
      slice.copy(padded);
      frames.push(padded);
    }
  }
  return frames;
}

/** 调用本机 ffmpeg 将任意音频字节（mp3/wav/aiff/ogg/webm 等）解码为 48kHz 单声道 s16le PCM */
export function decodeAudioToPcm(audioBuffer, { sampleRate = SVC_SAMPLE_RATE, inputFormat = null, signal = null, maxSeconds = 90 } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const args = ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe'];
    if (inputFormat) args.push('-f', inputFormat);
    args.push('-i', 'pipe:0', '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1');

    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    const errChunks = [];
    let settled = false;

    const done = (err, out) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(out);
    };

    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      const e = new Error('音频解码已取消');
      e.name = 'AbortError';
      done(e);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    let bytes = 0;
    child.stdout.on('data', (c) => {
      if (settled) return;
      bytes += c.length;
      if (bytes > sampleRate * 2 * maxSeconds) {
        child.kill('SIGKILL');
        return done(new Error('音频超过 ' + maxSeconds + ' 秒，整段已忽略'));
      }
      chunks.push(c);
    });
    child.stderr.on('data', (c) => { if (errChunks.length < 4) errChunks.push(c); });
    child.on('error', (err) => done(new Error(`调用 ffmpeg 失败（请确认已安装 ffmpeg）：${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) return done(null, Buffer.concat(chunks));
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      done(new Error(`ffmpeg 解码失败（退出码 ${code}）：${stderr || '未知错误'}`));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer));
  });
}

/** 生成指定毫秒数的 48kHz 单声道静音帧数组（用于流式句间自然呼吸停顿） */
export function createSilenceFrames(ms = 180) {
  const count = Math.max(0, Math.round(ms / SVC_FRAME_MS));
  if (!count) return [];
  const zero = Buffer.alloc(SVC_FRAME_BYTES);
  return Array.from({ length: count }, () => zero);
}

/**
 * 流式音频解码器：边写入音频分片（MP3 或原始 PCM），边吐出 48kHz 单声道 20ms PCM 帧（1920 字节）。
 *   - inputFormat === 'pcm'：纯 JS 线性重采样直接切片，零子进程延迟（最适合豆包 V3 流式 PCM）；
 *   - 其他格式（如 mp3 / wav）：通过流式 ffmpeg 管道实时解码并切片（适合 Edge-TTS / OpenAI 流式 MP3）。
 */
export function createPcmStreamDecoder({
  inputFormat = 'mp3',
  inputSampleRate = 24000,
  sampleRate = SVC_SAMPLE_RATE,
  onFrame,
  signal = null,
  maxSeconds = 90,
} = {}) {
  signal?.throwIfAborted();
  const maxBytes = sampleRate * 2 * maxSeconds;
  let totalOutBytes = 0;
  let remainder = Buffer.alloc(0);

  function pushPcmChunk(pcmChunk) {
    if (!pcmChunk?.length) return;
    totalOutBytes += pcmChunk.length;
    if (totalOutBytes > maxBytes) {
      throw new Error('音频超过 ' + maxSeconds + ' 秒，整段已忽略');
    }
    const buf = remainder.length ? Buffer.concat([remainder, pcmChunk]) : pcmChunk;
    let offset = 0;
    while (offset + SVC_FRAME_BYTES <= buf.length) {
      onFrame(Buffer.from(buf.subarray(offset, offset + SVC_FRAME_BYTES)));
      offset += SVC_FRAME_BYTES;
    }
    remainder = offset < buf.length ? Buffer.from(buf.subarray(offset)) : Buffer.alloc(0);
  }

  function flushRemainder() {
    if (!remainder.length) return;
    const padded = Buffer.alloc(SVC_FRAME_BYTES);
    remainder.copy(padded);
    remainder = Buffer.alloc(0);
    onFrame(padded);
  }

  // 原始 s16le PCM 快速通道：直接重采样并切片，无需拉起 ffmpeg
  if (inputFormat === 'pcm') {
    let rawCarry = Buffer.alloc(0);
    let aborted = false;
    return {
      write(chunk) {
        if (aborted || signal?.aborted || !chunk?.length) return;
        const raw = rawCarry.length ? Buffer.concat([rawCarry, chunk]) : chunk;
        const evenLen = raw.length & ~1;
        rawCarry = evenLen < raw.length ? Buffer.from(raw.subarray(evenLen)) : Buffer.alloc(0);
        if (!evenLen) return;
        const resampled = resamplePcm16(raw.subarray(0, evenLen), inputSampleRate, sampleRate);
        pushPcmChunk(resampled);
      },
      async end() {
        if (aborted || signal?.aborted) return;
        flushRemainder();
      },
      abort() {
        aborted = true;
        rawCarry = Buffer.alloc(0);
        remainder = Buffer.alloc(0);
      },
    };
  }

  // 压缩音频（MP3/WAV 等）流式通道：实时喂给 ffmpeg pipe，解码一帧吐一帧
  const args = ['-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'pipe'];
  if (inputFormat) args.push('-f', inputFormat);
  args.push('-i', 'pipe:0', '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1');

  const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const errChunks = [];
  let settled = false;
  let resolveDone;
  let rejectDone;
  const donePromise = new Promise((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  donePromise.catch(() => {}); // 允许在尚未调用 end() 前主动 abort()，避免未处理 Promise 拒绝

  const finish = (err) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener('abort', onAbort);
    if (err) rejectDone(err);
    else resolveDone();
  };

  const onAbort = () => {
    try { child.kill('SIGKILL'); } catch {}
    const e = new Error('音频解码已取消');
    e.name = 'AbortError';
    finish(e);
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  child.stdout.on('data', (c) => {
    if (settled) return;
    try {
      pushPcmChunk(c);
    } catch (err) {
      try { child.kill('SIGKILL'); } catch {}
      finish(err);
    }
  });
  child.stderr.on('data', (c) => { if (errChunks.length < 4) errChunks.push(c); });
  child.stdin.on('error', () => {});
  child.on('error', (err) => finish(new Error(`调用 ffmpeg 失败（请确认已安装 ffmpeg）：${err.message}`)));
  child.on('close', (code) => {
    if (settled) return;
    if (code === 0) {
      flushRemainder();
      return finish(null);
    }
    const stderr = Buffer.concat(errChunks).toString('utf8').trim();
    finish(new Error(`ffmpeg 解码失败（退出码 ${code}）：${stderr || '未知错误'}`));
  });

  return {
    write(chunk) {
      if (settled || !chunk?.length) return;
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(chunk);
      } catch {}
    },
    end() {
      if (!settled) {
        try {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
        } catch {}
      }
      return donePromise;
    },
    abort() {
      onAbort();
    },
  };
}
