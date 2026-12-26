// 挖矿技能：找到最近的目标方块 → 挖一条路过去 → 换合适的工具 → 挖 → 捡掉落物，直到满足条件。
//
// 怎么“找到”埋在地下的矿？mineflayer 收到的区块数据里本来就有所有方块（包括地下的），
// 所以 bot.findBlocks 能直接搜到 64 格内的铁矿、钻石——相当于“透视”。真人玩家得靠挖矿道碰运气，
// 机器人可以直接挖一条路过去。
import pathfinderPkg from 'mineflayer-pathfinder';
import { isFightable } from '../../actions/combat.js';
import { digWithTimeout, goTo, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { hasLineOfSight } from '../mining/work.js';
import { leaveHomeIfInside } from './homeDoor.js';
import { collectDrops, explore, tidyInventory } from './world.js';

const { goals } = pathfinderPkg;

const UNREACHABLE_MS = 5 * 60 * 1000;
const MAX_FAILURES_BEFORE_EXPLORE = 6;
const DANGEROUS_EXTRA = new Set(['creeper', 'warden', 'wither', 'ender_dragon', 'elder_guardian', 'piglin_brute']);

function findMineDanger(bot) {
  if (!bot?.entity || bot.health <= 0) {
    return { reason: 'OFFLINE', message: '角色已死亡或离线' };
  }
  if (typeof bot.health === 'number' && bot.health < 12) {
    return { reason: 'LOW_HEALTH', message: `生命值过低（${Math.round(bot.health)}/20），停止野外挖掘，请先回安全屋回血` };
  }
  const pos = bot.entity.position;
  const hostile = bot.nearestEntity?.((e) =>
    (isFightable(e) || DANGEROUS_EXTRA.has(e.name)) &&
    e.position?.distanceTo(pos) < (e.name === 'creeper' ? 9 : 7) &&
    hasLineOfSight(bot, e),
  );
  if (hostile) {
    return {
      reason: 'HOSTILE_NEARBY',
      message: `野外挖掘遇到敌对生物靠近（${hostile.name ?? '怪物'} ${hostile.position.floored()}），立即停止挖掘并撤退`,
    };
  }
  return null;
}

/**
 * 一直挖 blockNames 里的方块，直到 isDone() 返回 true。
 * 过程自带 400ms 实时安全哨兵：血量低于 12 或视线内有敌对生物靠近时立刻中止并撤退，不再硬扛致死。
 * @param {object} ctx
 * @param {string[]} blockNames 要挖的方块
 * @param {() => boolean} isDone
 * @param {{ searchDistance?: number, maxExplore?: number }} [options]
 */
export async function mineUntil(ctx, blockNames, isDone, { searchDistance = 64, maxExplore = 8 } = {}) {
  const { bot, signal } = ctx;
  const ids = blockNames.map((name) => bot.registry.blocksByName[name]?.id).filter((id) => id !== undefined);
  if (ids.length === 0) throw new Error(`不认识方块 ${blockNames.join('/')}`);

  const initialDanger = findMineDanger(bot);
  if (initialDanger) fail(initialDanger.reason, initialDanger.message, { safe: false });

  await leaveHomeIfInside(ctx).catch((err) => {
    if (err.name === 'AbortError' || err.reason === 'EXIT_BLOCKED' || err.reason === 'HOME_UNSAFE') throw err;
  });

  // 子中断控制器：父信号取消或安全哨兵触发时都能立即打断寻路/挖掘
  const guardController = new AbortController();
  let guardFailure = null;
  const forwardAbort = () => guardController.abort();
  if (signal?.aborted) guardController.abort();
  else signal?.addEventListener('abort', forwardAbort, { once: true });

  const checkDanger = () => {
    if (guardFailure || guardController.signal.aborted) return;
    const danger = findMineDanger(bot);
    if (!danger) return;
    guardFailure = danger;
    guardController.abort();
    try { bot.pathfinder?.setGoal?.(null); } catch {}
    try { bot.stopDigging?.(); } catch {}
  };
  const timer = setInterval(checkDanger, 400);
  bot.on?.('health', checkDanger);
  const safeCtx = { ...ctx, signal: guardController.signal };

  let explores = 0;
  let failures = 0;
  try {
    while (!isDone()) {
      checkDanger();
      if (guardFailure) fail(guardFailure.reason, guardFailure.message, { safe: false });
      throwIfAborted(signal);
      await ctx.rest?.(); // 天黑了先睡觉
      await tidyInventory(safeCtx);
      if (bot.inventory.emptySlotCount() === 0) throw new Error('背包满了');

      const block = findTarget(safeCtx, ids, searchDistance);
      if (!block || failures >= MAX_FAILURES_BEFORE_EXPLORE) {
        if (explores >= maxExplore) throw new Error(`走了很远都没找到能挖的 ${blockNames[0]}`);
        explores += 1;
        failures = 0;
        await explore(safeCtx);
        continue;
      }

      try {
        await digBlock(safeCtx, block);
        failures = 0;
      } catch (err) {
        if (guardFailure) fail(guardFailure.reason, guardFailure.message, { safe: false });
        if (err.name === 'AbortError' || err.fatal || signal?.aborted) throw err;
        ctx.state.unreachable.set(block.position.toString(), Date.now() + UNREACHABLE_MS);
        failures += 1;
        ctx.log(`挖不到 ${block.name} ${block.position}：${err.message}`);
      }
    }
  } catch (err) {
    if (guardFailure) fail(guardFailure.reason, guardFailure.message, { safe: false });
    throw err;
  } finally {
    clearInterval(timer);
    bot.removeListener?.('health', checkDanger);
    signal?.removeEventListener('abort', forwardAbort);
  }
}

/** 挖一个方块：走到它附近 2 格内（或挖路到旁边）→ 换工具 → 挖 → 捡 */
export async function digBlock(ctx, block) {
  const { bot, signal } = ctx;
  const { x, y, z } = block.position;
  // 不用 GoalLookAtBlock（它在 1.21.x 树林里会频繁做射线检测导致算路超时或误判不可达），
  // 直接走到距离方块 2 格内（手长 4.5 格，2 格内肯定够得着）
  const goal = new goals.GoalNear(x, y, z, 2);
  await goTo(bot, goal, { signal, timeoutMs: 60000 });
  throwIfAborted(signal);

  const current = bot.blockAt(block.position);
  if (!current || current.type !== block.type) return; // 已经没了（可能挖路时顺手挖掉了）

  const tool = bot.pathfinder.bestHarvestTool(current);
  if (tool) await bot.equip(tool, 'hand');
  if (!current.canHarvest(bot.heldItem?.type ?? null)) {
    const err = new Error(`挖 ${current.name} 需要更好的镐子`);
    err.fatal = true;
    throw err;
  }

  const onAbort = () => bot.stopDigging();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await digWithTimeout(bot, current, bot.digTime(current) + 15000);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  await collectDrops(ctx, block.position, 5);
}

/** 找最近的、没被标记成“够不着”、旁边没有岩浆的目标方块 */
function findTarget(ctx, ids, searchDistance) {
  const { bot, state } = ctx;
  const positions = bot.findBlocks({ matching: ids, maxDistance: searchDistance, count: 48 });
  const now = Date.now();
  for (const position of positions) {
    if ((state.unreachable.get(position.toString()) ?? 0) > now) continue;
    if (nearLiquid(bot, position)) continue; // 挖开会让岩浆 / 水灌进来（测试时真的淹死过）
    return bot.blockAt(position);
  }
  return null;
}

function nearLiquid(bot, position) {
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    const name = bot.blockAt(position.offset(dx, dy, dz))?.name;
    if (name === 'lava' || name === 'water') return true;
  }
  return false;
}
