// 冶炼技能：支持两种模式：
//   - wait=false（玩家/AI 烧矿默认）：全部原料和足够燃料一次性放进熔炉 → 登记定时提醒 → 立刻释放双手去干别的活，到点后再用 collect_furnace 一次收完；
//   - wait=true（obtain_item 内部急需产物时）：全部放进熔炉 → 按预计总时长整段等待，不每 5 秒烦人地开关炉子 → 烧完一次性全取。
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { countItem, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { isInsideHome, loadHome, toVec3 } from '../homeStore.js';
import { FUELS, SMELTING, WOOD_FUEL_PER_ITEM } from '../knowledge.js';
import { nearestTreeWood } from './craft.js';
import { moveIntoHomeArea } from './shelter.js';
import { cleanupTempBlocks, placeBlockNear } from './world.js';
import { getActiveV2 } from '../../v2/scheduler.js';

const { goals } = pathfinderPkg;

const SECONDS_PER_ITEM = 10;

// 异步熔炉任务表（按坐标去重），用于到点自动提醒 AI 收炉并在状态栏显示
const furnaceJobs = new Map();
const readyListeners = new Set();

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function onFurnaceReady(listener) {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

export function listFurnaceJobs() {
  const mem = [...furnaceJobs.values()].map(({ timer: _timer, ...job }) => ({
    ...job,
    remainingSeconds: Math.max(0, Math.ceil((job.readyAt - Date.now()) / 1000)),
  }));
  if (mem.length) return mem;
  const v2 = getActiveV2();
  if (!v2) return [];
  try {
    return v2.tree.listFurnaceLocks(v2.worldId).map((l) => ({
      key: l.posKey,
      pos: l.pos,
      input: l.input,
      output: l.output,
      count: l.count,
      owner: l.owner,
      isWhisper: l.isWhisper,
      startedAt: l.startedAt,
      readyAt: l.wakeAt,
      ready: l.ready,
      reminderOnly: l.reminderOnly,
      remainingSeconds: l.remainingSeconds,
    }));
  } catch {
    return [];
  }
}

export function clearFurnaceJobs() {
  for (const job of furnaceJobs.values()) {
    if (job.timer) clearTimeout(job.timer);
  }
  furnaceJobs.clear();
}

export function describeFurnaceJobs() {
  const jobs = listFurnaceJobs();
  if (jobs.length === 0) return '';
  return jobs
    .map((j) =>
      j.ready || j.remainingSeconds <= 0
        ? `${j.output} x${j.count} 已烧好待用 collect_furnace 取走`
        : `${j.output} x${j.count} 正在烧（约剩 ${j.remainingSeconds} 秒）`,
    )
    .join('；');
}

function scheduleFurnaceJob({ pos, input, output, count, owner, isWhisper, delayMs }) {
  const k = posKey(pos);
  const old = furnaceJobs.get(k);
  if (old?.timer) clearTimeout(old.timer);
  const job = {
    key: k,
    pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    input,
    output,
    count,
    owner: owner ?? null,
    isWhisper: Boolean(isWhisper),
    startedAt: Date.now(),
    readyAt: Date.now() + delayMs,
    ready: delayMs <= 0,
    timer: null,
  };
  job.timer = setTimeout(() => {
    job.ready = true;
    job.timer = null;
    for (const listener of readyListeners) {
      try {
        listener({ ...job, timer: undefined });
      } catch {
        // 忽略通知回调异常
      }
    }
  }, Math.max(50, delayMs));
  job.timer.unref?.();
  furnaceJobs.set(k, job);
  return job;
}

/** 烧到背包里有 count 个 outputName 为止；wait=false 时一次性投料登记后台提醒后立刻返回 */
export async function smelt(ctx, outputName, count, prepared = null, { wait = true, owner = null, isWhisper = false } = {}) {
  const { bot, signal } = ctx;
  const inputName = SMELTING[outputName];
  const want = count - countItem(bot, outputName);
  if (want <= 0) return { async: false, output: outputName, count: 0 };

  if (!prepared && countItem(bot, inputName) < want) await ctx.obtain(inputName, want);
  const fuel = prepared?.fuel ?? await ensureFuel(ctx, want);
  const furnaceBlock = prepared?.furnace ?? await ensureFurnace(ctx, { temporary: wait });
  const v2 = getActiveV2();
  if (v2 && !ctx.wait) {
    const access = v2.tree.checkFurnaceAccess(v2.worldId, furnaceBlock.position, v2.activeTaskNodeId);
    if (!access.allowed) throw new Error(access.reason);
  }

  let keepTempFurnace = !wait;
  try {
    ctx.log(`用熔炉烧 ${inputName} x${want} → ${outputName}（燃料 ${fuel.name} x${fuel.count}${wait ? '' : '，投料后后台烧炼'}）`);
    await withFurnace(bot, furnaceBlock, async (furnace) => {
      if (prepared && (furnace.outputItem() || furnace.inputItem() || furnace.fuelItem()))
        throw new Error('家中熔炉有物品，保留原样，稍后再烤肉');
      if (furnace.outputItem()) await furnace.takeOutput(); // 上次没取走的
      await furnace.putFuel(bot.registry.itemsByName[fuel.name].id, null, fuel.count);
      await furnace.putInput(bot.registry.itemsByName[inputName].id, null, want);
    });

    const totalMs = want * SECONDS_PER_ITEM * 1000;
    if (!wait) {
      const wakeAt = Date.now() + totalMs + 3000;
      scheduleFurnaceJob({
        pos: furnaceBlock.position,
        input: inputName,
        output: outputName,
        count: want,
        owner,
        isWhisper,
        delayMs: totalMs + 3000,
      });
      if (v2 && !ctx.wait) {
        try {
          v2.tree.lockFurnace(v2.worldId, {
            pos: furnaceBlock.position,
            taskId: v2.activeTaskNodeId,
            owner,
            isWhisper,
            input: inputName,
            output: outputName,
            count: want,
            wakeAt,
          });
        } catch {}
      }
      return {
        async: true,
        input: inputName,
        output: outputName,
        count: want,
        fuel: fuel.name,
        fuelCount: fuel.count,
        seconds: want * SECONDS_PER_ITEM,
        pos: furnaceBlock.position,
      };
    }

    // 同步等待模式：算准总时长整段等待，不再每 5 秒开关一次炉子打扰玩家
    const readyAt = Date.now() + totalMs;
    const deadline = readyAt + 25000;
    let firstWait = true;
    while (countItem(bot, outputName) < count && Date.now() < deadline) {
      const remaining = Math.max(0, readyAt - Date.now());
      const waitStep = firstWait ? Math.max(1000, remaining + 1500) : 10000;
      firstWait = false;
      if (ctx.wait) {
        await ctx.wait(waitStep, signal);
      } else {
        // 按 2 秒小步可中断睡眠，等够目标时长后只开一次炉全取
        let slept = 0;
        while (slept < waitStep) {
          throwIfAborted(signal);
          const slice = Math.min(2000, waitStep - slept);
          await sleep(slice, signal);
          slept += slice;
        }
      }
      if (furnaceBlock.position.distanceTo(bot.entity.position) > 4) {
        const { x, y, z } = furnaceBlock.position;
        await goTo(bot, new goals.GoalNear(x, y, z, 2), { signal, timeoutMs: 30000 });
      }
      await withFurnace(bot, bot.blockAt(furnaceBlock.position), async (furnace) => {
        if (furnace.outputItem()) await furnace.takeOutput();
      });
    }
    if (countItem(bot, outputName) < count) throw new Error(`${outputName} 没烧够（可能燃料不够）`);
    furnaceJobs.delete(posKey(furnaceBlock.position));
    return { async: false, output: outputName, count: want, pos: furnaceBlock.position };
  } finally {
    if (!keepTempFurnace && !prepared && (ctx.depth ?? 0) === 0 && ctx.state?.tempBlocks?.length) {
      await cleanupTempBlocks(ctx).catch(() => {});
    }
  }
}

/** 走到熔炉一次性取出全部已烧好成品；若因区块卸载还没全烧完，先取走已烧好的并续订剩余时间提醒 */
export async function collectFurnace(ctx, { owner = null, isWhisper = false } = {}) {
  const { bot, signal } = ctx;
  const home = loadHome(bot);
  const v2 = getActiveV2();
  const persistedLocks = v2 && !ctx.wait ? v2.tree.listFurnaceLocks(v2.worldId) : [];
  const tracked = [...furnaceJobs.values()][0] ?? (persistedLocks[0] ? {
    pos: persistedLocks[0].pos,
    output: persistedLocks[0].output,
    owner: persistedLocks[0].owner,
    isWhisper: persistedLocks[0].isWhisper,
  } : null);

  let furnacePos = tracked ? new Vec3(tracked.pos.x, tracked.pos.y, tracked.pos.z) : null;
  if (!furnacePos && home?.slots?.furnace?.[0]) {
    furnacePos = toVec3(home.slots.furnace[0]);
  }
  if (!furnacePos) {
    const found = bot.findBlock({ matching: bot.registry.blocksByName.furnace.id, maxDistance: 24 });
    if (found) furnacePos = found.position.clone();
  }
  if (!furnacePos) throw new Error('附近和家里都没有找到熔炉');

  // 如果目标熔炉在家中且当前在屋外，先走正门回家
  if (home?.bounds && !isInsideHome(bot, home)) {
    const { min, max } = home.bounds;
    if (
      furnacePos.x >= min.x && furnacePos.x <= max.x &&
      furnacePos.y >= min.y && furnacePos.y <= max.y &&
      furnacePos.z >= min.z && furnacePos.z <= max.z
    ) {
      await moveIntoHomeArea(ctx, home, true);
    }
  }

  if (furnacePos.distanceTo(bot.entity.position) > 3.8) {
    await goTo(bot, new goals.GoalNear(furnacePos.x, furnacePos.y, furnacePos.z, 2), { signal, timeoutMs: 30000 });
  }

  const block = bot.blockAt(furnacePos);
  if (!block || block.name !== 'furnace') {
    furnaceJobs.delete(posKey(furnacePos));
    if (v2 && !ctx.wait) { try { v2.tree.releaseFurnaceLock(v2.worldId, furnacePos); } catch {} }
    throw new Error(`坐标 (${furnacePos.x}, ${furnacePos.y}, ${furnacePos.z}) 处没有熔炉`);
  }

  let taken = null;
  let remainingInput = null;
  await withFurnace(bot, block, async (furnace) => {
    const out = furnace.outputItem();
    if (out) {
      taken = { name: out.name, count: out.count };
      await furnace.takeOutput();
    }
    const inp = furnace.inputItem();
    if (inp && inp.count > 0) {
      remainingInput = { name: inp.name, count: inp.count };
    }
  });

  const k = posKey(furnacePos);
  if (remainingInput) {
    const outputName = Object.entries(SMELTING).find(([, raw]) => raw === remainingInput.name)?.[0] ?? tracked?.output ?? remainingInput.name;
    const sec = remainingInput.count * SECONDS_PER_ITEM;
    const wakeAt = Date.now() + sec * 1000 + 3000;
    scheduleFurnaceJob({
      pos: furnacePos,
      input: remainingInput.name,
      output: outputName,
      count: remainingInput.count,
      owner: owner ?? tracked?.owner ?? null,
      isWhisper: isWhisper || Boolean(tracked?.isWhisper),
      delayMs: sec * 1000 + 3000,
    });
    if (v2 && !ctx.wait) {
      try {
        v2.tree.lockFurnace(v2.worldId, {
          pos: furnacePos,
          taskId: v2.activeTaskNodeId,
          owner: owner ?? tracked?.owner ?? null,
          isWhisper: isWhisper || Boolean(tracked?.isWhisper),
          input: remainingInput.name,
          output: outputName,
          count: remainingInput.count,
          wakeAt,
        });
      } catch {}
    }
    const takenPart = taken ? `已取出 ${taken.name} x${taken.count}，` : '目前还没有新成品，';
    return `${takenPart}炉里还剩 ${remainingInput.name} x${remainingInput.count} 正在烧，约 ${sec} 秒后再提醒来收`;
  }

  const old = furnaceJobs.get(k);
  if (old?.timer) clearTimeout(old.timer);
  furnaceJobs.delete(k);
  if (v2 && !ctx.wait) { try { v2.tree.releaseFurnaceLock(v2.worldId, furnacePos); } catch {} }
  return taken ? `已从熔炉全部取出：${taken.name} x${taken.count}` : '熔炉里已经空了，没有待取成品';
}

async function withFurnace(bot, block, work) {
  const furnace = await bot.openFurnace(block);
  try {
    await work(furnace);
  } finally {
    furnace.close();
  }
}

/** 备燃料：优先煤（1 个烧 8 个），附近有煤矿就去挖；实在没有就烧木板 */
async function ensureFuel(ctx, items) {
  const { bot } = ctx;
  for (const [name, perItem] of Object.entries(FUELS)) {
    const needed = Math.ceil(items / perItem);
    if (countItem(bot, name) >= needed) return { name, count: needed };
  }

  const coalNeeded = Math.ceil(items / FUELS.coal);
  const coalOre = bot.findBlock({
    matching: ['coal_ore', 'deepslate_coal_ore'].map((name) => bot.registry.blocksByName[name].id),
    maxDistance: 32,
  });
  if (coalOre && items >= 4) {
    try {
      await ctx.obtain('coal', coalNeeded);
      return { name: 'coal', count: coalNeeded };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      ctx.log(`挖煤失败（${err.message}），改烧木板`);
    }
  }

  const planksNeeded = Math.ceil(items / WOOD_FUEL_PER_ITEM);
  const planks = `${nearestTreeWood(bot)}_planks`;
  const existing = bot.inventory.items().find((item) => item.name.endsWith('_planks') && item.count >= planksNeeded);
  if (existing) return { name: existing.name, count: planksNeeded };
  await ctx.obtain(planks, planksNeeded);
  return { name: planks, count: planksNeeded };
}

/** 附近（24 格内）有熔炉就走过去用，没有就弄一个放下 */
async function ensureFurnace(ctx, { temporary = true } = {}) {
  const { bot, signal } = ctx;
  const furnaceId = bot.registry.blocksByName.furnace.id;
  const existing = bot.findBlock({ matching: furnaceId, maxDistance: 24 });
  if (existing) {
    if (existing.position.distanceTo(bot.entity.position) > 3.5) {
      const { x, y, z } = existing.position;
      await goTo(bot, new goals.GoalNear(x, y, z, 2), { signal, timeoutMs: 30000 });
    }
    return bot.blockAt(existing.position);
  }
  await ctx.obtain('furnace', 1);
  return placeBlockNear(ctx, 'furnace', { temporary });
}
