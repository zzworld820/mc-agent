// 语音配置读写与安全校验：将 API 密钥和音色偏好持久化到 data/voice.local.json（0600 权限）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const DEFAULT_FILE = fileURLToPath(new URL('../../data/voice.local.json', import.meta.url));
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const TTS_PROVIDERS = ['edge', 'doubao', 'dashscope', 'openai', 'macos'];
export const ASR_PROVIDERS = ['auto', 'whisper_local', 'openai', 'dashscope'];
export const VOICE_TRIGGERS = ['direct', 'mention'];

/** 预设音色列表（结合设计稿：默认温柔知性的 28 岁御姐声线） */
export const TIMBRE_CATALOG = {
  edge: [
    { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓（免费·自然温柔御姐，推荐）', style: 'gentle' },
    { id: 'zh-TW-HsiaoChenNeural', name: '晓臻（免费·知性温柔女声）', style: 'calm' },
    { id: 'zh-TW-HsiaoYuNeural', name: '晓雨（免费·成熟沉稳女声）', style: 'calm' },
    { id: 'zh-CN-XiaoyiNeural', name: '晓伊（免费·轻快活泼女声）', style: 'cheerful' },
    { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北（免费·东北话幽默女声）', style: 'humorous' },
  ],
  doubao: [
    { id: 'zh_female_meilinvyou_moon_bigtts', name: '魅力女友（豆包大模型·温柔知性御姐，推荐）' },
    { id: 'zh_female_shuangkuaisisi_moon_bigtts', name: '爽快思思（豆包大模型·自然利落女声）' },
    { id: 'zh_female_cancan_mars_bigtts', name: '灿灿（豆包大模型·自然亲切女声）' },
    { id: 'zh_female_linjianvhai_moon_bigtts', name: '邻家女孩（豆包大模型·清甜自然女声）' },
    { id: 'zh_female_wanwanxiaohe_moon_bigtts', name: '湾湾小何（豆包大模型·软糯温柔女声）' },
  ],
  dashscope: [
    { id: 'Serena', name: '苏瑶（百炼·温柔女声）', model: 'qwen3-tts-flash' },
    { id: 'Cherry', name: '芊悦（百炼·亲切女声）', model: 'qwen3-tts-flash' },
  ],
  openai: [
    { id: 'nova', name: 'Nova（OpenAI 兼容·温柔女声）' },
    { id: 'shimmer', name: 'Shimmer（OpenAI 兼容·柔和女声）' },
    { id: 'alloy', name: 'Alloy（OpenAI 兼容·中性自然）' },
  ],
  macos: [
    { id: 'Tingting', name: 'Tingting（macOS 本地离线中文女声）' },
    { id: 'Meijia', name: 'Meijia（macOS 本地离线台湾温柔女声）' },
  ],
};

export const DEFAULT_VOICE_SETTINGS = {
  enabled: true,
  // 严格检测服务器是否安装了 Simple Voice Chat / 语音桥接 Mod：未检测到时自动关闭游戏内语音
  requireServerMod: true,
  // 语音触发方式：direct = 按麦说话默认直接跟阿方说（免喊名）；mention = 仍需喊「阿方」
  voiceTrigger: 'direct',
  // 任务完成/失败自动语音播报
  speakTaskResults: true,
  // 受伤/低血量简短语音提醒（带冷却防刷屏）
  speakDamageAlerts: true,
  // TTS 引擎：默认免费 Edge-TTS（支持豆包 V3 流式 / 百炼 / OpenAI 兼容；失败可自动回退 macOS）
  ttsProvider: 'edge',
  ttsVoice: 'zh-CN-XiaoxiaoNeural',
  ttsRate: -4, // 略微舒缓（-4%）
  ttsPitch: -2, // 声线偏低略带磁性（-2Hz）
  ttsStreaming: true, // 边合成边播 + 分句流水线
  ttsFallbackMacos: true,
  ttsBaseUrl: 'https://dashscope.aliyuncs.com/api/v1',
  ttsModel: 'qwen3-tts-flash',
  ttsAppId: '',
  ttsResourceId: 'volc.service_type.10029',
  ttsApiKey: '',
  // ASR 引擎：auto 自动挑选（优先本机 whisper-cli，否则用已配置的云端 Key）
  asrProvider: 'auto',
  asrBaseUrl: 'https://api.groq.com/openai/v1',
  asrModel: 'whisper-large-v3-turbo',
  asrApiKey: '',
  whisperBin: 'whisper-cli',
  whisperModelPath: '',
};

function validateUrl(raw, label) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}格式无效`);
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    trimmed.length > 500 ||
    !(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname)))
  ) {
    throw new Error(`${label}仅支持 HTTPS 或本机 HTTP 地址`);
  }
  return trimmed;
}

// 换服务商时不要把上一个服务商的凭据发给新地址。
export function voiceDefaults(kind, provider) {
  if (kind === 'tts') {
    if (provider === 'openai') return { ttsBaseUrl: 'https://api.openai.com/v1', ttsModel: 'tts-1' };
    if (provider === 'doubao') return {
      ttsBaseUrl: 'https://openspeech.bytedance.com/api/v3/tts/unidirectional',
      ttsModel: 'seed-tts-1.1',
      ttsResourceId: 'volc.service_type.10029',
    };
    return { ttsBaseUrl: DEFAULT_VOICE_SETTINGS.ttsBaseUrl, ttsModel: DEFAULT_VOICE_SETTINGS.ttsModel };
  }
  return provider === 'dashscope'
    ? { asrBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', asrModel: 'qwen3-asr-flash' }
    : { asrBaseUrl: DEFAULT_VOICE_SETTINGS.asrBaseUrl, asrModel: DEFAULT_VOICE_SETTINGS.asrModel };
}

export function loadVoiceSettings(envDefaults = {}, filename = DEFAULT_FILE) {
  const base = { ...DEFAULT_VOICE_SETTINGS, ...voiceDefaults('tts', envDefaults.ttsProvider),
    ...voiceDefaults('asr', envDefaults.asrProvider),
    ttsVoice: TIMBRE_CATALOG[envDefaults.ttsProvider]?.[0]?.id || DEFAULT_VOICE_SETTINGS.ttsVoice,
    ...envDefaults };
  for (const kind of ['asr','tts']) validateUrl(base[kind+'BaseUrl'], kind);
  if (!fs.existsSync(filename)) return base;
  try {
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!saved || typeof saved !== 'object') return base;
    const merged = { ...base, ...saved };
    // 微软 Edge 免费接口已下线部分旧中文音色，自动迁移到当前可用的晓晓御姐声线
    if (merged.ttsProvider === 'edge' && ['zh-CN-XiaochenNeural', 'zh-CN-XiaomoNeural', 'zh-CN-XiaoruiNeural'].includes(merged.ttsVoice)) {
      merged.ttsVoice = 'zh-CN-XiaoxiaoNeural';
    }
    // 旧版预置音色和 ASR 地址与百炼协议不匹配，迁移时不把旧凭据带往另一主机。
    if (merged.ttsProvider === 'dashscope' && merged.ttsModel === 'qwen3-tts-flash' &&
        ['xuyuyuan','xieshurou','anruorou','guyunshu','longanwen','longxiaochun_v2'].includes(merged.ttsVoice)) {
      merged.ttsVoice = 'Serena';
    }
    if (merged.asrProvider === 'dashscope' && merged.asrBaseUrl === DEFAULT_VOICE_SETTINGS.asrBaseUrl) {
      Object.assign(merged, voiceDefaults('asr','dashscope'), {asrApiKey: ''});
    }
    for (const kind of ['tts','asr']) {
      const url = kind+'BaseUrl', key = kind+'ApiKey';
      validateUrl(merged[url], kind);
      if (!Object.hasOwn(saved,key) && new URL(merged[url]).origin !== new URL(base[url]).origin) merged[key] = '';
    }
    return merged;
  } catch {
    return base;
  }
}

export function publicVoiceSettings(settings) {
  const s = { ...DEFAULT_VOICE_SETTINGS, ...settings };
  return {
    enabled: Boolean(s.enabled),
    requireServerMod: Boolean(s.requireServerMod),
    voiceTrigger: s.voiceTrigger,
    speakTaskResults: Boolean(s.speakTaskResults),
    speakDamageAlerts: Boolean(s.speakDamageAlerts),
    ttsProvider: s.ttsProvider,
    ttsVoice: s.ttsVoice,
    ttsRate: Number(s.ttsRate) || 0,
    ttsPitch: Number(s.ttsPitch) || 0,
    ttsStreaming: s.ttsStreaming !== false,
    ttsFallbackMacos: Boolean(s.ttsFallbackMacos),
    ttsBaseUrl: s.ttsBaseUrl,
    ttsModel: s.ttsModel,
    ttsAppId: s.ttsAppId || '',
    ttsResourceId: s.ttsResourceId || 'volc.service_type.10029',
    ttsKeyConfigured: Boolean(s.ttsApiKey),
    asrProvider: s.asrProvider,
    asrBaseUrl: s.asrBaseUrl,
    asrModel: s.asrModel,
    asrKeyConfigured: Boolean(s.asrApiKey),
    whisperBin: s.whisperBin,
    whisperModelPath: s.whisperModelPath,
  };
}

export function mergeVoiceSettings(patch, current) {
  const next = { ...DEFAULT_VOICE_SETTINGS, ...current };
  if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
  if (typeof patch?.requireServerMod === 'boolean') next.requireServerMod = patch.requireServerMod;
  if (typeof patch?.speakTaskResults === 'boolean') next.speakTaskResults = patch.speakTaskResults;
  if (typeof patch?.speakDamageAlerts === 'boolean') next.speakDamageAlerts = patch.speakDamageAlerts;
  if (typeof patch?.ttsStreaming === 'boolean') next.ttsStreaming = patch.ttsStreaming;
  if (typeof patch?.ttsFallbackMacos === 'boolean') next.ttsFallbackMacos = patch.ttsFallbackMacos;

  if (patch?.voiceTrigger !== undefined) {
    if (!VOICE_TRIGGERS.includes(patch.voiceTrigger)) throw new Error('语音触发模式无效');
    next.voiceTrigger = patch.voiceTrigger;
  }
  if (patch?.ttsProvider !== undefined) {
    if (!TTS_PROVIDERS.includes(patch.ttsProvider)) throw new Error('不支持的 TTS 引擎');
    next.ttsProvider = patch.ttsProvider;
  }
  if (patch?.asrProvider !== undefined) {
    if (!ASR_PROVIDERS.includes(patch.asrProvider)) throw new Error('不支持的 ASR 引擎');
    next.asrProvider = patch.asrProvider;
  }
  for (const kind of ['tts','asr']) {
    const provider = next[kind+'Provider'];
    const old = current[kind+'Provider'] || DEFAULT_VOICE_SETTINGS[kind+'Provider'];
    if (old === provider) continue;
    if (kind === 'tts') next.ttsVoice = TIMBRE_CATALOG[provider][0].id;
    const defaults = voiceDefaults(kind, old);
    if (next[kind+'BaseUrl'] === defaults[kind+'BaseUrl'] &&
        (kind === 'tts' ? ['openai','dashscope','doubao'].includes(provider) : ['openai','dashscope','auto'].includes(provider))) {
      Object.assign(next, voiceDefaults(kind, provider));
    }
  }
  if (typeof patch?.ttsVoice === 'string' && patch.ttsVoice.trim()) {
    next.ttsVoice = patch.ttsVoice.trim().slice(0, 120);
  }
  if (patch?.ttsRate !== undefined) {
    const r = Number(patch.ttsRate);
    if (!Number.isFinite(r) || r < -40 || r > 40) throw new Error('语速调整需在 -40 至 40 之间');
    next.ttsRate = Math.round(r);
  }
  if (patch?.ttsPitch !== undefined) {
    const p = Number(patch.ttsPitch);
    if (!Number.isFinite(p) || p < -20 || p > 20) throw new Error('音调调整需在 -20 至 20 之间');
    next.ttsPitch = Math.round(p);
  }
  if (typeof patch?.ttsBaseUrl === 'string') {
    next.ttsBaseUrl = validateUrl(patch.ttsBaseUrl, 'TTS 接口地址') || next.ttsBaseUrl;
  }
  if (typeof patch?.ttsModel === 'string' && patch.ttsModel.trim()) {
    next.ttsModel = patch.ttsModel.trim().slice(0, 120);
  }
  if (typeof patch?.ttsAppId === 'string') {
    next.ttsAppId = patch.ttsAppId.trim().slice(0, 120);
  }
  if (typeof patch?.ttsResourceId === 'string' && patch.ttsResourceId.trim()) {
    next.ttsResourceId = patch.ttsResourceId.trim().slice(0, 120);
  }
  if (typeof patch?.ttsApiKey === 'string' && patch.ttsApiKey.trim()) {
    const k = patch.ttsApiKey.trim();
    if (!/^[!-~]{1,4096}$/.test(k)) throw new Error('TTS API Key 格式无效');
    next.ttsApiKey = k;
  }
  if (typeof patch?.asrBaseUrl === 'string') {
    next.asrBaseUrl = validateUrl(patch.asrBaseUrl, 'ASR 接口地址') || next.asrBaseUrl;
  }
  if (typeof patch?.asrModel === 'string' && patch.asrModel.trim()) {
    next.asrModel = patch.asrModel.trim().slice(0, 120);
  }
  if (typeof patch?.asrApiKey === 'string' && patch.asrApiKey.trim()) {
    const k = patch.asrApiKey.trim();
    if (!/^[!-~]{1,4096}$/.test(k)) throw new Error('ASR API Key 格式无效');
    next.asrApiKey = k;
  }
  if (typeof patch?.whisperBin === 'string' && patch.whisperBin.trim()) {
    next.whisperBin = patch.whisperBin.trim().slice(0, 200);
  }
  if (typeof patch?.whisperModelPath === 'string') {
    next.whisperModelPath = patch.whisperModelPath.trim().slice(0, 400);
  }

  for (const kind of ['tts','asr']) {
    const url = kind+'BaseUrl', key = kind+'ApiKey';
    const previous = current[url] || DEFAULT_VOICE_SETTINGS[url];
    if (new URL(previous).origin !== new URL(next[url]).origin && !(typeof patch?.[key] === 'string' && patch[key].trim())) next[key] = '';
  }
  return next;
}

export function saveVoiceSettings(patch, current, filename = DEFAULT_FILE, env = {}) {
  const next = mergeVoiceSettings(patch, current);
  const persisted = { ...next };
  for (const key of ['asrApiKey','ttsApiKey']) {
    if (env[key] && env[key] === persisted[key]) delete persisted[key];
  }
  const tmp = `${filename}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, JSON.stringify(persisted, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filename);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return next;
}
