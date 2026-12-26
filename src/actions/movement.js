import { fail } from './result.js';
// 移动类动作：过来、跟随、去某个坐标、停下。
// 走路是耗时的，所以前三个都作为“后台任务”运行（见 taskManager.js），工具调用会立刻返回“已出发”。
import pathfinderPkg from 'mineflayer-pathfinder';
import { distanceTo, findPlayerEntity, formatPosition, goTo, sleep } from './helpers.js';
import { createLogger } from '../logger.js';
import { isInsideHome, loadHome } from '../autonomy/homeStore.js';
import { leaveHomeIfInside } from '../autonomy/skills/homeDoor.js';
import { escapeWater, isInWater } from '../autonomy/skills/world.js';

const { goals } = pathfinderPkg;
const log = createLogger('move');

/** 若机器人在安全屋室内且目的地在室外，返回待出门的 home；否则同步返回 null（不额外引入微任务延迟） */
function findHomeToExit(bot, destPos) {
  const home = loadHome(bot);
  if (!home || !isInsideHome(bot, home)) return null;
  if (home.bounds && destPos) {
    const px = Math.floor(destPos.x);
    const py = Math.floor(destPos.y);
    const pz = Math.floor(destPos.z);
    const { min, max } = home.bounds;
    if (px >= min.x && px <= max.x && py >= min.y && py <= max.y && pz >= min.z && pz <= max.z) {
      return null;
    }
  }
  return home;
}

// 走到离玩家几格以内算“到了”（太近会挤到玩家）
const ARRIVE_DISTANCE = 2;
// 跟随时保持的距离
const FOLLOW_DISTANCE = 2;
// go_to 最远走多远（太远的路寻路会很慢，区块也可能没加载）
const MAX_TRAVEL_DISTANCE = 200;

// 远处只规划约 24 格，每段允许绕开直线上的障碍。
// 在段末前用 hasChanged 换目标，避免每一段都触发插件的 fullStop。
export class ApproachGoal extends goals.Goal {
  constructor(bot, target, setProgress, finalGoal = null) {
    super();
    this.finalGoal = finalGoal;
    this.bot = bot;
    this.target = target;
    this.setProgress = setProgress;
    this.retries = 0;
    this.plan();
  }

  plan() {
    const from = this.bot.entity.position;
    this.anchor = from.clone();
    this.stillTicks = 0;
    this.destination = this.target.position.clone();
    const { x, y, z } = this.destination;
    const distance = Math.hypot(x - from.x, z - from.z);
    this.final = distance <= 28;
    this.horizontal = false;
    if (!this.final) {
      const ratio = 24 / distance;
      this.leg = new goals.GoalNearXZ(from.x + (x - from.x) * ratio, from.z + (z - from.z) * ratio, 4);
    } else if (this.finalGoal) {
      this.leg = this.finalGoal;
    } else {
      // 创造模式悬空或树冠过高时，靠近其水平位置，不要求机器人爬上去。
      const below = this.bot.blockAt(this.destination.floored().offset(0, -1, 0));
      this.horizontal = y - from.y > ARRIVE_DISTANCE &&
        (below?.name === 'air' || below?.name?.endsWith('_leaves'));
      this.leg = this.horizontal
        ? new goals.GoalNearXZ(x, z, ARRIVE_DISTANCE)
        : new goals.GoalNear(x, y, z, ARRIVE_DISTANCE);
    }
    const info = `水平剩余 ${Math.round(distance)} 格，高差 ${Math.round(y - from.y)} 格，${this.horizontal ? '靠近下方' : this.final ? '最后一段' : '分段接近'}`;
    this.setProgress(info);
    log.info(info);
  }

  heuristic(node) { return this.leg.heuristic(node); }
  isEnd(node) { return this.leg.isEnd(node); }
  isValid() { return this.target.isValid !== false; }

  hasChanged() {
    const p = this.bot.entity.position;
    const nextLeg = !this.final && Math.hypot(this.leg.x + 0.5 - p.x, this.leg.z + 0.5 - p.z) <= 6;
    const moved = this.target.position.distanceTo(this.destination) > (this.final ? 3 : 12);
    if (nextLeg || moved) {
      this.plan();
      return true;
    }
    // 坡边或树旁可能连续数帧无法迈步。仅在有路径、落地且没有位移时重算，
    // 不要因正常行走中没经过节点而打断，原地重算也要有上限。
    if (p.distanceTo(this.anchor) >= 0.3) {
      this.anchor = p.clone();
      this.stillTicks = this.retries = 0;
    } else if (this.bot.entity.onGround && this.bot.pathfinder.isMoving() && !this.bot.targetDigBlock) {
      if (++this.stillTicks >= 10 && this.retries < 3) {
        this.retries++;
        this.stillTicks = 0;
        log.info(`停在 ${formatPosition(p)}，局部重算 #${this.retries}`);
        return true;
      }
    } else {
      this.stillTicks = 0;
    }
    return false;
  }
}

/** @type {import('./index.js').Action[]} */
export const movementActions = [
  {
    name: 'come_to_player',
    description: '走到某个玩家身边。玩家说“过来”“来找我”“到我这来”时使用。后台执行，立刻返回。',
    parameters: {
      type: 'object',
      properties: {
        player: { type: 'string', description: '要走过去找的玩家游戏 ID' },
      },
      required: ['player'],
    },
    run({ bot, tasks, player: requester, isWhisper }, { player }) {
      const target = findPlayerEntity(bot, player);
      if (!target) fail('NOT_FOUND',`看不到玩家 ${player}（可能离得太远或不在同一个维度）`);

      const distance = distanceTo(bot, target.position);
      if (distance <= ARRIVE_DISTANCE + 1) return `已经在 ${player} 身边了（${distance} 格）`;

      tasks.start({ label: `走向 ${player}`, kind: 'move', owner: requester, isWhisper, report: 'failure' }, async ({ signal, setProgress }) => {
        const homeToExit = findHomeToExit(bot, target.position);
        if (homeToExit) await leaveHomeIfInside({ bot, signal, log: (m) => log.info(m) }, homeToExit);
        if (isInWater(bot)) await escapeWater({ bot, signal, log: (m) => log.info(m) });
        const goal = new ApproachGoal(bot, target, setProgress);
        await goTo(bot, goal, { signal, timeoutMs: Math.min(180000, 60000 + distance * 500) });
        if (!goal.isValid() || !goal.final) throw new Error(`未能跟上 ${player}`);
        if (bot.entity.position.distanceTo(target.position) > ARRIVE_DISTANCE + 1) {
          if (goal.horizontal) return `已靠近 ${player} 的水平位置，高差 ${Math.round(target.position.y - bot.entity.position.y)} 格，未到同一高度`;
          throw new Error(`${player} 已移动，未到达身边`);
        }
        return `走到 ${player} 身边了`;
      });
      return `已出发去找 ${player}，距离约 ${distance} 格`;
    },
  },

  {
    name: 'follow_player',
    description: '一直跟着某个玩家走，直到被叫停或开始别的任务。玩家说“跟着我”“跟我走”时使用。',
    parameters: {
      type: 'object',
      properties: {
        player: { type: 'string', description: '要跟随的玩家游戏 ID' },
      },
      required: ['player'],
    },
    run({ bot, tasks, player: requester, isWhisper }, { player }) {
      if (!findPlayerEntity(bot, player)) fail('NOT_FOUND',`看不到玩家 ${player}，没法跟随`);

      tasks.start({ label: `跟随 ${player}`, kind: 'follow', owner: requester, isWhisper, report: 'failure' }, async ({ signal }) => {
        const initialTarget = findPlayerEntity(bot, player);
        const homeToExit = initialTarget ? findHomeToExit(bot, initialTarget.position) : null;
        if (homeToExit) await leaveHomeIfInside({ bot, signal, log: (m) => log.info(m) }, homeToExit);
        // 不直接开 GoalFollow 的 dynamic=true（玩家每动一丁点就会触发 path_reset，导致走两步停一下）；
        // 改为定时检查：只有当玩家移出当前目标 2 格以上、且离机器人超过 FOLLOW_DISTANCE + 0.8 格时才平滑更新目的地
        let lastTargetPos = null;
        try {
          while (true) {
            const target = findPlayerEntity(bot, player);
            if (!target) {
              bot.pathfinder.setGoal(null);
              throw new Error(`跟丢了：看不到 ${player} 了`);
            }
            const distToPlayer = bot.entity.position.distanceTo(target.position);
            const movedEnough = !lastTargetPos || lastTargetPos.distanceTo(target.position) >= 2;
            if (distToPlayer > FOLLOW_DISTANCE + 0.8 && (movedEnough || !bot.pathfinder.isMoving())) {
              lastTargetPos = target.position.clone();
              const { x, y, z } = lastTargetPos;
              bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, FOLLOW_DISTANCE), false);
            } else if (distToPlayer <= FOLLOW_DISTANCE && bot.pathfinder.isMoving()) {
              bot.pathfinder.setGoal(null);
            }
            await sleep(500, signal);
          }
        } finally {
          bot.pathfinder.setGoal(null);
        }
      });
      return `开始跟随 ${player}`;
    },
  },

  {
    name: 'go_to',
    description: '走到指定坐标。玩家给出坐标、或你要去某个找到的方块附近时使用。后台执行，到了会收到任务结果。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        z: { type: 'number' },
      },
      required: ['x', 'y', 'z'],
    },
    run({ bot, tasks, player, isWhisper }, { x, y, z }) {
      if (![x, y, z].every(Number.isFinite)) fail('INVALID_ARGUMENT','坐标格式不对，需要三个数字 x、y、z');
      const distance = Math.round(bot.entity.position.distanceTo({ x, y, z }));
      if (distance > MAX_TRAVEL_DISTANCE) fail('INVALID_ARGUMENT',`太远了（${distance} 格），我一次最多走 ${MAX_TRAVEL_DISTANCE} 格`);

      const where = formatPosition({ x, y, z });
      tasks.start({ label: `前往 ${where}`, kind: 'move', owner: player, isWhisper, report: 'always' }, async ({ signal }) => {
        const homeToExit = findHomeToExit(bot, { x, y, z });
        if (homeToExit) await leaveHomeIfInside({ bot, signal, log: (m) => log.info(m) }, homeToExit);
        if (isInWater(bot)) await escapeWater({ bot, signal, log: (m) => log.info(m) });
        await goTo(bot, new goals.GoalNear(x, y, z, 1), { signal, timeoutMs: 120000 });
        return `到达 ${where}`;
      });
      return `已出发前往 ${where}，距离约 ${distance} 格`;
    },
  },

  {
    name: 'stop',
    description: '停下手上的一切：不再走路、跟随、挖方块、打怪。玩家说“停下”“别动”“别跟了”“算了”时使用。',
    parameters: { type: 'object', properties: {} },
    run({ tasks }) {
      const label = tasks.current?.label;
      tasks.cancel('玩家叫停');
      return label ? `已停下（之前在：${label}）` : '本来就没在做事，站着呢';
    },
  },
];
