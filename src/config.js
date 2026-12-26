// 配置中心：所有可调参数都从环境变量（.env 文件）读取，代码里不写死。
// 新增配置时：1) 在这里加一行  2) 在 .env.example 里补上说明
import 'dotenv/config';
import { loadModel } from './modelSettings.js';

function readString(name, fallback) {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function readNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function readBoolean(name, fallback) {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === '') return fallback;
  return !['false', '0', 'no', 'off'].includes(value);
}

export const config = {
  shelterDebug: readBoolean('SHELTER_DEBUG', true),

  // —— Minecraft 连接 ——
  minecraft: {
    host: readString('MC_HOST', 'localhost'),
    port: readNumber('MC_PORT', 25565),
    username: readString('MC_USERNAME', 'AgentBot'),
    // offline：离线/盗版服、局域网离线账号；microsoft：正版服（首次会让你在浏览器登录）
    auth: readString('MC_AUTH', 'offline'),
    // 留空 = 自动探测服务器版本
    version: readString('MC_VERSION', undefined),
    reconnectDelayMs: readNumber('MC_RECONNECT_DELAY_MS', 5000),
  },

  // —— NPC 人设与聊天规则 ——
  npc: {
    // 人设里的名字，玩家喊这个名字或游戏 ID 都会触发回复
    name: readString('NPC_NAME', '阿方'),
    // mention：被点名（或私聊）才回复；all：公屏每句都回复
    chatTrigger: readString('CHAT_TRIGGER', 'mention'),
    // 每个玩家记住最近多少条消息（一问一答算 2 条）
    memorySize: readNumber('CHAT_MEMORY_SIZE', 12),
    // 允许挖天然方块（原木、泥土、石头、矿石……，只在玩家要求时挖，建材一律不碰）
    allowDig: readBoolean('NPC_ALLOW_DIG', true),
    // 允许打敌对怪物（永远不打玩家和动物）
    allowCombat: readBoolean('NPC_ALLOW_COMBAT', true),
    // 允许大模型单独调用高级技能库（规划获取物品、智能合成、冶炼、挖矿、睡觉、穿甲、下界等）
    allowTerrainLLM: readBoolean('NPC_ALLOW_TERRAIN_LLM', false),
    allowSkills: readBoolean('NPC_ALLOW_SKILLS', true),
    // 自主发育：off = 关闭；on = 玩家让它“自己去发育”时才开始；auto = 进服就开始。会大量挖方块、放方块，只在测试服用！
    autonomy: readString('NPC_AUTONOMY', 'off'),
  },

  // —— Web 控制台 ——
  web: {
    enabled: readBoolean('WEB_ENABLED', true),
    // 默认 0.0.0.0：局域网内的手机 / 平板 / 其他电脑都能通过电脑 IP 访问
    host: readString('WEB_HOST', '0.0.0.0'),
    port: readNumber('WEB_PORT', 3000),
  },

  // —— 大模型（任意 OpenAI 兼容接口，默认 DeepSeek）——
  llm: loadModel({
    baseUrl: readString('LLM_BASE_URL', 'https://api.deepseek.com'),
    apiKey: readString('LLM_API_KEY', ''),
    model: readString('LLM_MODEL', 'deepseek-flash'),
    adaptive: readBoolean('LLM_ADAPTIVE_EFFORT', true),
    thinking: readBoolean('LLM_THINKING', true),
    timeoutMs: readNumber('LLM_TIMEOUT_MS', 90000),
  }),

  // —— 游戏内语音（统一复用 3000 端口 /ws/voice；未检测到服务器 Mod 时自动关闭游戏内语音）——
  voiceBridgeToken: readString('VOICE_BRIDGE_TOKEN', ''),
  voice: {
    enabled: readBoolean('VOICE_ENABLED', true),
    requireServerMod: readBoolean('VOICE_REQUIRE_SERVER_MOD', true),
    voiceTrigger: readString('VOICE_TRIGGER', 'direct'),
    ttsProvider: readString('VOICE_TTS_PROVIDER', 'edge'),
    ...Object.fromEntries(Object.entries({
      ttsVoice: 'VOICE_TTS_VOICE', ttsBaseUrl: 'VOICE_TTS_BASE_URL', ttsModel: 'VOICE_TTS_MODEL',
      ttsAppId: 'VOICE_TTS_APP_ID', ttsResourceId: 'VOICE_TTS_RESOURCE_ID',
      asrBaseUrl: 'VOICE_ASR_BASE_URL', asrModel: 'VOICE_ASR_MODEL',
      whisperBin: 'VOICE_WHISPER_BIN', whisperModelPath: 'VOICE_WHISPER_MODEL_PATH',
    }).map(([key, name]) => [key, readString(name, '')]).filter(([, value]) => value)),
    ttsApiKey: readString('VOICE_TTS_API_KEY',
      process.env.VOICE_TTS_PROVIDER === 'dashscope' && !process.env.VOICE_TTS_BASE_URL ? readString('DASHSCOPE_API_KEY', '') : ''),
    asrProvider: readString('VOICE_ASR_PROVIDER', 'auto'),
    asrApiKey: readString('VOICE_ASR_API_KEY', ''),
  },
};
