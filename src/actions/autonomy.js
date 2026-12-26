// 自主发育的开关与进度查询：让大模型或 Web 控制台可以启动“从零发育”或查看里程碑进度。
import { getAutonomyProgress, startAutonomy } from '../autonomy/index.js';

/** @type {import('./index.js').Action[]} */
export const autonomyActions = [
  {
    name: 'start_autonomy',
    label: '启动全自动自主发育',
    category: 'autonomy',
    isAsync: true,
    description:
      '开始从零自主发育：自己砍树、做工具、挖矿、烧铁、做盔甲、找钻石，一步步往打败末影龙的方向发展。' +
      '玩家说“自己去发育”“自己玩吧”“去打末影龙”时使用。可选填 from_stage 从指定阶段开始。',
    parameters: {
      type: 'object',
      properties: {
        from_stage: {
          type: 'string',
          description: '可选：从指定里程碑阶段开始，如 木器时代、石器时代、铁器时代、铁甲、钻石、下界传送门、下界',
        },
      },
    },
    run({ bot, tasks, player, isWhisper }, { from_stage: fromStage = '' }) {
      return startAutonomy({ bot, tasks, owner: player, isWhisper, fromStage });
    },
  },
  {
    name: 'check_autonomy_progress',
    label: '查看发育里程碑进度',
    category: 'autonomy',
    isAsync: false,
    description: '查看自主发育各个里程碑（木器、石器、铁器、钻石、下界等）的完成情况。',
    parameters: { type: 'object', properties: {} },
    run({ bot }) {
      const stages = getAutonomyProgress(bot);
      return stages
        .map((s) => `${s.todo ? '🚧' : s.done ? '✅' : '⬜'} ${s.name}${s.todo ? '（待实现）' : ''}`)
        .join(' → ');
    },
  },
];
