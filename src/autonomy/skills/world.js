// 通用技能：放方块、捡掉落物、探索新区域、打一个生物。
// 每个技能都接收 ctx = { bot, signal, state, log }，signal 被取消时要尽快停下。
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { equipBestWeapon } from '../../actions/combat.js';
import { digWithTimeout, goTo, isProtectedHomeBlock, sleep, throwIfAborted } from '../../actions/helpers.js';
import { loadHome } from '../homeStore.js';
import { leaveHomeIfInside } from './homeDoor.js';

const { goals } = pathfinderPkg;

/** 登记在野外临时放置的可回收方块（绝不登记安全屋保护区内的永久建筑与设施） */
export function trackTempBlock(ctx, pos, name, kind = 'utility') {
  if (!ctx?.state || !pos || !name) return false;
  const p = pos.floored ? pos.floored() : new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  const home = loadHome(ctx.bot);
  if (home && isProtectedHomeBlock(home, p)) return false;
  const list = (ctx.state.tempBlocks ??= []);
  const key = `${p.x},${p.y},${p.z}`;
  if (!list.some((item) => item.key === key)) {
    list.push({ key, pos: p, name, kind });
  }
  return true;
}

/**
 * 回收本轮任务在野外临时放置且可打碎收回的方块（工作台、熔炉、垫脚方块等），避免在世界留下垃圾方块。
 * 规则：按后放先拆（倒序）回收；若缺工具无法完整掉落则保留不毁坏；安全屋保护区内绝不动。
 */
export async function cleanupTempBlocks(ctx) {
  const { bot, signal } = ctx;
  const list = ctx?.state?.tempBlocks?.splice(0) ?? [];
  if (list.length === 0 || !bot?.entity) return 0;

  const home = loadHome(bot);
  let recovered = 0;
  for (const entry of list.reverse()) {
    if (signal?.aborted) break;
    if (typeof bot.health === 'number' && bot.health <= 6) break;
    const { pos, name, kind } = entry;
    if (home && isProtectedHomeBlock(home, pos)) continue;
    const cur = bot.blockAt(pos);
    if (!cur || cur.name !== name) continue;

    // 垫脚方块只收近处且不在自己脚下悬空处的，防止把过河/跨洞桥脚拆塌
    const dist = bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
    if (kind === 'scaffold') {
      if (dist > 12) continue;
      const feet = bot.entity.position.floored();
      if (feet.x === pos.x && feet.z === pos.z && feet.y === pos.y + 1) {
        const below = bot.blockAt(pos.offset(0, -1, 0));
        if (!below || below.boundingBox !== 'block') continue;
      }
    } else if (dist > 32) {
      continue;
    }

    try {
      const tool = bot.pathfinder?.bestHarvestTool?.(cur);
      if (tool) {
        try { await bot.equip(tool, 'hand'); } catch {}
      }
      if (typeof cur.canHarvest === 'function' && !cur.canHarvest(bot.heldItem?.type ?? null)) {
        ctx.log?.(`临时方块 ${cur.name} (${pos.x}, ${pos.y}, ${pos.z}) 缺少合适工具无法完整收回，保留现场`);
        continue;
      }
      if (bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 4.2) {
        await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { signal, timeoutMs: 12000 });
        bot.pathfinder?.setGoal?.(null);
      }
      const fresh = bot.blockAt(pos);
      if (!fresh || fresh.name !== name) continue;
      // 回收临时熔炉前尽量取走残留产物/燃料，防止物品散落或浪费
      if (fresh.name === 'furnace' && typeof bot.openFurnace === 'function') {
        try {
          const f = await bot.openFurnace(fresh);
          try {
            if (f.outputItem?.()) await f.takeOutput();
            if (f.inputItem?.()) await f.takeInput();
            if (f.fuelItem?.()) await f.takeFuel();
          } finally {
            f.close();
          }
        } catch {
          // 忽略熔炉清理异常，继续正常打碎收回
        }
      }
      const latestTool = bot.pathfinder?.bestHarvestTool?.(fresh);
      if (latestTool) {
        try { await bot.equip(latestTool, 'hand'); } catch {}
      }
      await digWithTimeout(bot, fresh, 10000);
      recovered += 1;
      ctx.log?.(`已打碎收回临时方块：${name} (${pos.x}, ${pos.y}, ${pos.z})`);
      if (bot.entities && Object.values(bot.entities).some((e) => e?.name === 'item' && e.position?.distanceTo(pos) <= 5)) {
        await collectDrops(ctx, pos, 5).catch(() => {});
      }
    } catch (err) {
      if (err.name === 'AbortError') break;
    }
  }
  return recovered;
}

/**
 * 在身边找个空位，把背包里的某个方块放下去（工作台、熔炉……），返回放好的方块。
 * 空位要求：本身是空气（或草这类没碰撞箱的），下面是实心方块，而且不是 NPC 自己站的那一格。
 * temporary=true 时会自动登记为野外临时方块，任务结束后打碎收回背包。
 */
export async function placeBlockNear(ctx, itemName, { temporary = false } = {}) {
  const { bot } = ctx;
  const item = bot.inventory.items().find((entry) => entry.name === itemName);
  if (!item) throw new Error(`背包里没有 ${itemName}，放不了`);

  const feet = bot.entity.position.floored();
  const spots = [];
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue; // 自己站的那一列
      for (let dy = -1; dy <= 1; dy++) {
        const position = feet.offset(dx, dy, dz);
        const here = bot.blockAt(position);
        const below = bot.blockAt(position.offset(0, -1, 0));
        if (!here || !below) continue;
        if (here.boundingBox !== 'empty' || here.name === 'water' || here.name === 'lava') continue;
        if (below.boundingBox !== 'block') continue;
        spots.push(position);
      }
    }
  }
  // 优先离得近、和脚同高的位置
  spots.sort((a, b) => scoreSpot(feet, a) - scoreSpot(feet, b));

  for (const position of spots.slice(0, 8)) {
    throwIfAborted(ctx.signal);
    try {
      await bot.equip(item, 'hand');
      await bot.placeBlock(bot.blockAt(position.offset(0, -1, 0)), new Vec3(0, 1, 0));
      const placed = bot.blockAt(position);
      if (placed?.name === itemName) {
        if (temporary) trackTempBlock(ctx, placed.position, placed.name, 'utility');
        ctx.log(`放下了 ${itemName}`);
        return placed;
      }
    } catch {
      // 这个位置放不了（被实体挡住、看不到面……），换下一个
    }
  }
  throw new Error(`身边找不到能放 ${itemName} 的地方`);
}

function scoreSpot(feet, position) {
  return Math.abs(position.x - feet.x) + Math.abs(position.z - feet.z) + Math.abs(position.y - feet.y) * 2;
}

// 挖矿挖出来的“垃圾”：最多留多少个（0 = 全扔）。泥土、圆石留一些用来垫脚搭路
const JUNK_KEEP = {
  dirt: 16, cobblestone: 64, cobbled_deepslate: 16, netherrack: 16,
  granite: 0, diorite: 0, andesite: 0, tuff: 0, calcite: 0, gravel: 0, sand: 0,
  wheat_seeds: 0, poppy: 0, dandelion: 0, rotten_flesh: 0, spider_eye: 0, bone: 0, string: 0,
};

/** 背包快满时扔掉挖矿挖出来的杂物（花岗岩、闪长岩、砂砾……），垫脚用的泥土、圆石留一些 */
export async function tidyInventory(ctx, minFreeSlots = 3) {
  const { bot } = ctx;
  if (bot.inventory.emptySlotCount() >= minFreeSlots) return;
  const counts = {};
  for (const item of bot.inventory.items()) counts[item.name] = (counts[item.name] ?? 0) + item.count;
  for (const [name, keep] of Object.entries(JUNK_KEEP)) {
    const extra = (counts[name] ?? 0) - keep;
    if (extra <= 0) continue;
    try {
      await bot.toss(bot.registry.itemsByName[name].id, null, extra);
    } catch {
      // 扔失败就算了，下次再扔
    }
  }
  ctx.log(`背包快满了，扔了些杂物（现在空 ${bot.inventory.emptySlotCount()} 格）`);
}

/** 走过去把某个位置附近的掉落物捡起来（够不着的就算了） */
export async function collectDrops(ctx, center, radius = 6) {
  const { bot, signal } = ctx;
  await sleep(300, signal);
  for (let round = 0; round < 8; round++) {
    const drops = Object.values(bot.entities)
      .filter((entity) => entity.name === 'item' && entity.position.distanceTo(center) <= radius)
      .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
    if (drops.length === 0 || bot.inventory.emptySlotCount() === 0) return;
    const { x, y, z } = drops[0].position;
    try {
      await goTo(bot, new goals.GoalNear(x, y, z, 1), { signal, timeoutMs: 8000 });
      await sleep(250, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      return;
    }
  }
}

/**
 * 往一个方向走一段，让新的区块加载进来（找不到树、矿、动物时用）。
 * 方向记在 ctx.state 里，一直往同一个方向探索；走不通就转 90 度。
 */
export async function explore(ctx, distance = 48) {
  const { bot, signal, state } = ctx;
  await leaveHomeIfInside(ctx).catch((err) => {
    if (err.name === 'AbortError' || err.reason === 'EXIT_BLOCKED' || err.reason === 'HOME_UNSAFE') throw err;
  });
  state.heading ??= Math.random() * Math.PI * 2;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt === 0) await escapeWater(ctx); // 在水里的话先上岸，不然哪个方向都算不出路
    const from = bot.entity.position;
    const x = Math.round(from.x + Math.cos(state.heading) * distance);
    const z = Math.round(from.z + Math.sin(state.heading) * distance);
    ctx.log(`附近没有要找的东西，往 (${x}, ${z}) 探索`);
    try {
      await goTo(bot, new goals.GoalNearXZ(x, z, 4), { signal, timeoutMs: 90000 });
      return;
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      state.heading += Math.PI / 2; // 此路不通，换个方向
    }
  }
  throw new Error('四个方向都走不通，被困住了');
}

/** 是不是泡在水里（脚或头在水里） */
export function isInWater(bot) {
  const feet = bot.entity.position.floored();
  return bot.blockAt(feet)?.name === 'water' || bot.blockAt(feet.offset(0, 1, 0))?.name === 'water';
}

/**
 * 从水里出来：先往上游到水面，再手动游泳 + 寻路爬上最近的岸。
 * 寻路在深水里经常算不出路，因此不能只依赖 pathfinder；会朝岸边持续游泳并按住跳跃攀上河岸。
 * @returns {Promise<boolean>} 刚才是不是在水里
 */
export async function escapeWater(ctx) {
  const { bot, signal } = ctx;
  if (!isInWater(bot)) return false;
  ctx.log('泡在水里，先游上岸');
  bot.pathfinder.setGoal(null);
  bot.setControlState('jump', true);
  try {
    const head = () => bot.blockAt(bot.entity.position.floored().offset(0, 1, 0));
    for (let i = 0; i < 40 && head()?.name === 'water'; i++) await sleep(200, signal);

    const lands = findNearestLands(bot, 32, 4);
    for (const land of lands) {
      if (!isInWater(bot)) break;
      ctx.log(`朝最近岸边 (${land.x}, ${land.y}, ${land.z}) 游过去`);
      const swimDeadline = Date.now() + 12000;
      let lastDist = Infinity;
      let stallTicks = 0;
      while (Date.now() < swimDeadline && isInWater(bot)) {
        throwIfAborted(signal);
        const pos = bot.entity.position;
        const dx = land.x + 0.5 - pos.x;
        const dz = land.z + 0.5 - pos.z;
        const dist = Math.hypot(dx, dz);
        await bot.look?.(Math.atan2(-dx, -dz), 0, true);
        bot.setControlState('jump', true);
        bot.setControlState('forward', true);
        await sleep(150, signal);
        if (dist < lastDist - 0.15) {
          lastDist = dist;
          stallTicks = 0;
        } else if (++stallTicks >= 16) {
          break; // 连续 2.4 秒没拉近距离，换寻路或换下一个岸边点
        }
      }
      bot.setControlState('forward', false);
      if (!isInWater(bot)) break;
      await goTo(bot, new goals.GoalBlock(land.x, land.y, land.z), { signal, timeoutMs: 12000 }).catch((err) => {
        if (err.name === 'AbortError') throw err;
      });
    }
  } finally {
    bot.setControlState('forward', false);
    bot.setControlState('sprint', false);
    // 若仍在水里保留 jump 浮水，由 survival 本能层接管防溺水
    if (!isInWater(bot)) bot.clearControlStates();
  }
  if (isInWater(bot)) {
    throw new Error('暂时没能爬上岸（仍在水中浮水换气），请看看附近岸边是不是太陡了');
  }
  return true;
}

/** 找出最近的若干个“岸边落脚点”：脚下实心、身体两格都是空气（非水），按距离由近到远排序 */
function findNearestLands(bot, radius, limit = 4) {
  const feet = bot.entity.position.floored();
  const spots = [];
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -3; dy <= 5; dy++) {
        const position = feet.offset(dx, dy, dz);
        const below = bot.blockAt(position.offset(0, -1, 0));
        if (below?.boundingBox !== 'block') continue;
        if (bot.blockAt(position)?.name !== 'air' || bot.blockAt(position.offset(0, 1, 0))?.name !== 'air') continue;
        spots.push({ position, dist: position.distanceTo(feet) });
      }
    }
  }
  spots.sort((a, b) => a.dist - b.dist);
  const picked = [];
  for (const s of spots) {
    if (picked.every((p) => p.distanceTo(s.position) >= 3)) picked.push(s.position);
    if (picked.length >= limit) break;
  }
  return picked;
}

/** 找最近的、名字在列表里的生物 */
export function findNearestEntity(bot, names, maxDistance = 64) {
  return bot.nearestEntity(
    (entity) => names.includes(entity.name) && entity.position.distanceTo(bot.entity.position) <= maxDistance,
  );
}

/** 追上去打一个生物，直到它死掉或跑没影。返回它最后的位置（用来捡掉落物） */
export async function attackUntilDead(ctx, target, timeoutMs = 30000) {
  const { bot, signal } = ctx;
  await leaveHomeIfInside(ctx).catch((err) => {
    if (err.name === 'AbortError' || err.reason === 'EXIT_BLOCKED' || err.reason === 'HOME_UNSAFE') throw err;
  });
  await equipBestWeapon(bot);
  const startedAt = Date.now();
  let lastPosition = target.position.clone();
  try {
    while (Date.now() - startedAt < timeoutMs) {
      throwIfAborted(signal);
      if (!target.isValid || !bot.entities[target.id]) return lastPosition;
      lastPosition = target.position.clone();
      const distance = target.position.distanceTo(bot.entity.position);
      if (distance > 64) throw new Error(`${target.name} 跑远了`);
      if (distance > 3) {
        if (!bot.pathfinder.goal) bot.pathfinder.setGoal(new goals.GoalFollow(target, 1.5), true);
      } else {
        await bot.lookAt(target.position.offset(0, target.height * 0.7, 0), true);
        bot.attack(target);
      }
      await sleep(600, signal);
    }
    throw new Error(`${target.name} 打了 ${timeoutMs / 1000} 秒还没打死`);
  } finally {
    bot.pathfinder.setGoal(null);
  }
}
