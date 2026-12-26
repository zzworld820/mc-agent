// 入口：读配置 → 准备各项能力 → 启动机器人与 Web 控制台，进服后把能力挂上去。
import { config } from './config.js';
import { assertNodeSqliteVersion } from './v2/db.js';
import { startBot } from './bot.js';
import { createActionRegistry } from './actions/index.js';
import { startAutonomy } from './autonomy/index.js';
import { createChatHandler } from './chat/chatHandler.js';
import { createVoiceService } from './voice/service.js';
import { startWebServer } from './web/server.js';
import { createLogger } from './logger.js';

const log = createLogger('main');
const nodeInfo = assertNodeSqliteVersion();
log.info(`运行环境校验通过：Node v${nodeInfo.version}（内置 node:sqlite 可用）`);

const actions = createActionRegistry({
  allowDig: config.npc.allowDig,
  allowCombat: config.npc.allowCombat,
  allowSkills: config.npc.allowSkills,
  allowTerrainLLM: config.npc.allowTerrainLLM,
  allowAutonomy: config.npc.autonomy !== 'off',
});
const chat = createChatHandler({ npc: config.npc, llm: config.llm, actions });
const voice = createVoiceService({ config, actions, chat });
chat.onAssistantReply((payload) => voice.handleAssistantReply(payload));

log.info(
  `能力开关：挖方块 ${config.npc.allowDig ? '开' : '关'}，打怪 ${config.npc.allowCombat ? '开' : '关'}，高级技能 ${config.npc.allowSkills ? '开' : '关'}，自主发育 ${config.npc.autonomy}`,
);
log.info('实时日志已同步写入 data/logs/latest.log（上一轮备份在 data/logs/prev.log）');

const botHandle = startBot(config.minecraft, (bot) => {
  actions.attach(bot); // 先装好动作（寻路插件、本能反应），聊天里才能调用
  chat.attach(bot);
  if (config.npc.autonomy === 'auto') {
    // 等区块加载一会儿再开始，不然一进服什么都“看不见”
    setTimeout(() => log.info(startAutonomy({ bot, tasks: actions.tasks })), Number(process.env.SURVIVE_DELAY_MS ?? 3000));
  }
}, {
  // 必须在 createBot 后立刻挂载，才能捕获 configuration / 早期 play 阶段服务端发来的 minecraft:register（voicechat:*）
  onCreate: (bot) => voice.attach(bot),
});

const webServer = config.web.enabled ? startWebServer({ config, botHandle, actions, chat, voice }) : null;

// Ctrl+C 时让机器人、语音桥接和 Web 服务体面退出
process.on('SIGINT', () => {
  log.info('收到退出信号，正在关闭机器人、语音桥接、SQLite 调度器与 Web 服务');
  actions.v2?.stopTimerLoop?.();
  actions.v2?.db?.close?.();
  voice.stop();
  webServer?.stop();
  botHandle.stop();
  setTimeout(() => process.exit(0), 300);
});
