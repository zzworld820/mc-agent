import pathfinder from 'mineflayer-pathfinder';
import { digWithTimeout, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { isInsideHome, loadHome, toVec3 } from '../homeStore.js';
import { solid } from '../mining/survey.js';

const DOORWAY_HAZARD_RE = /^(water|lava|fire|soul_fire|powder_snow|sweet_berry_bush|bubble_column|wither_rose)$/;
const PROTECTED_DOORWAY_BLOCKS = new Set([
  'bedrock', 'obsidian', 'crying_obsidian', 'reinforced_deepslate', 'spawner',
  'beacon', 'enchanting_table', 'ender_chest', 'chest', 'trapped_chest', 'barrel',
  'furnace', 'blast_furnace', 'smoker', 'crafting_table', 'anvil', 'chipped_anvil',
  'damaged_anvil', 'respawn_anchor', 'lodestone', 'hopper', 'dispenser', 'dropper',
  'crafter', 'brewing_stand', 'jukebox', 'lectern', 'shulker_box',
]);

export function isDoorwayHazard(block) {
  if (!block) return false;
  return Boolean(block.getProperties?.().waterlogged || DOORWAY_HAZARD_RE.test(block.name));
}

export function isProtectedDoorwayBlock(block) {
  if (!block?.name) return false;
  return (
    PROTECTED_DOORWAY_BLOCKS.has(block.name) ||
    block.name.endsWith('_bed') ||
    block.name.endsWith('_door') ||
    block.name.endsWith('_trapdoor') ||
    block.name.endsWith('_shulker_box')
  );
}

export function findDoorwayObstacle(bot, pos) {
  for (const p of [pos, pos.offset(0, 1, 0)]) {
    const b = bot.blockAt(p);
    if (!b) continue;
    if (b.boundingBox !== 'empty' || isDoorwayHazard(b)) return { pos: p, block: b };
  }
  return null;
}

export async function leaveHomeIfInside(ctx, home = loadHome(ctx.bot)) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  if (!isInsideHome(bot, home)) return false;
  if (!home.insidePos || !home.outsidePos || !home.doorPos) {
    fail('HOME_UNSAFE', '安全屋缺少出入口坐标，请检查基地记录');
  }
  const inside = toVec3(home.insidePos);
  const outside = toVec3(home.outsidePos);
  ctx.log(`准备出门，当前位置 ${bot.entity.position}，门内 ${inside}，门外 ${outside}`);
  if (!bot.entity.position.floored().equals(inside)) {
    await goTo(bot, new pathfinder.goals.GoalBlock(inside.x, inside.y, inside.z), { signal });
  }
  throwIfAborted(signal);
  const floor = bot.blockAt(outside.offset(0, -1, 0));
  if (!solid(floor) || ['magma_block','campfire','soul_campfire'].includes(floor.name)) {
    fail('HOME_UNSAFE', `门外 ${outside} 无安全落脚点，脚下 ${floor?.name ?? '未知'}`, { obstacle: outside });
  }
  for (const p of [outside, outside.offset(0, 1, 0)]) {
    const b = bot.blockAt(p);
    if (b?.boundingBox !== 'empty' || isDoorwayHazard(b)) {
      fail('EXIT_BLOCKED', `门外 ${p} 无法安全通过，方块 ${b?.name ?? '未知'}`, {
        obstacle: p,
        block: b?.name ?? 'unknown',
      });
    }
  }
  await crossDoor(ctx, home, false);
  ctx.log(`已出门并确认关门，当前位置 ${bot.entity.position.floored()}`);
  return true;
}

async function digDoorwayBlock(bot, block, signal) {
  const onAbort = () => bot.stopDigging?.();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    await digWithTimeout(bot, block, 12000);
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
  throwIfAborted(signal);
}

/**
 * 精准清理安全屋门外堵路的 1~2 格方块（仅在 AI 征得确认或玩家明确指令后调用）。
 * 绝不破坏危险流体、箱子/熔炉/床等设施；清理后自动关门，或按 exitAfter 直接出门关门。
 */
export async function clearDoorway(ctx, { exitAfter = false, home = loadHome(ctx.bot) } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  if (!home?.insidePos || !home?.outsidePos || !home?.doorPos) {
    fail('HOME_UNSAFE', '还没有安全屋出入口记录，无法清理门口');
  }
  const door = toVec3(home.doorPos);
  const inside = toVec3(home.insidePos);
  const outside = toVec3(home.outsidePos);
  const insideNow = isInsideHome(bot, home);

  if (insideNow) {
    if (!bot.entity.position.floored().equals(inside)) {
      await goTo(bot, new pathfinder.goals.GoalBlock(inside.x, inside.y, inside.z), { signal });
    }
  } else if (bot.entity.position.distanceTo(outside.offset(0.5, 0.5, 0.5)) > 3.5) {
    await goTo(bot, new pathfinder.goals.GoalNear(outside.x, outside.y, outside.z, 3), { signal, timeoutMs: 20000 });
  }
  throwIfAborted(signal);

  const targets = [outside.offset(0, 1, 0), outside];
  const inspectBlocking = () => targets
    .map((pos) => ({ pos, block: bot.blockAt(pos) }))
    .filter(({ block }) => block && (block.boundingBox !== 'empty' || isDoorwayHazard(block)));

  const initial = inspectBlocking();
  if (initial.length === 0) {
    if (insideNow && exitAfter) {
      await leaveHomeIfInside(ctx, home);
      return '安全屋门口已经畅通，并已出门关好门';
    }
    return '安全屋门口现在畅通，没有阻挡方块';
  }

  const validateBlock = async ({ pos, block }) => {
    if (isDoorwayHazard(block)) {
      fail('DOORWAY_HAZARD', `门外 ${pos} 是危险方块或流体（${block.name}），不能直接敲掉`, { obstacle: pos, block: block.name });
    }
    if (isProtectedDoorwayBlock(block)) {
      fail('PROTECTED_BLOCK', `门外 ${pos} 是受保护设施或贵重方块（${block.name}），不能直接敲掉`, { obstacle: pos, block: block.name });
    }
    const tool = bot.pathfinder?.bestHarvestTool?.(block);
    if (tool) await bot.equip(tool, 'hand');
    if (typeof block.canHarvest === 'function' && !block.canHarvest(bot.heldItem?.type ?? null)) {
      fail('MISSING_TOOL', `敲掉门外的 ${block.name} 需要合适的工具（如镐子），当前背包里没有`, { obstacle: pos, block: block.name });
    }
  };

  for (const item of initial) await validateBlock(item);

  const clearedCounts = new Map();
  let doorOpened = false;
  let exited = false;
  try {
    if (insideNow) {
      if (!(await ensureDoorState(ctx, door, true))) {
        fail('HOME_UNSAFE', '木门缺失或无法打开，无法清理门外障碍');
      }
      doorOpened = true;
    }

    // 最多 4 轮，顺便处理门外上方沙子/沙砾掉落补位的情况
    for (let round = 0; round < 4; round++) {
      throwIfAborted(signal);
      const blocking = inspectBlocking();
      if (blocking.length === 0) break;
      for (const entry of blocking) {
        const current = bot.blockAt(entry.pos);
        if (!current || (current.boundingBox === 'empty' && !isDoorwayHazard(current))) continue;
        await validateBlock({ pos: entry.pos, block: current });
        ctx.log(`清理门口障碍：${current.name} ${entry.pos}`);
        await bot.lookAt?.(entry.pos.offset(0.5, 0.5, 0.5), true);
        await digDoorwayBlock(bot, current, signal);
        clearedCounts.set(current.name, (clearedCounts.get(current.name) ?? 0) + 1);
        await sleep(120, signal);
      }
    }

    const remaining = inspectBlocking();
    if (remaining.length > 0) {
      const first = remaining[0];
      fail('EXIT_BLOCKED', `清理后门外 ${first.pos} 仍有阻挡方块（${first.block.name}）`, {
        obstacle: first.pos,
        block: first.block.name,
      });
    }

    if (insideNow && exitAfter) {
      const floor = bot.blockAt(outside.offset(0, -1, 0));
      if (!solid(floor) || ['magma_block', 'campfire', 'soul_campfire'].includes(floor.name)) {
        fail('HOME_UNSAFE', `门外 ${outside} 无安全落脚点，脚下 ${floor?.name ?? '未知'}`, { obstacle: outside });
      }
      await crossDoor(ctx, home, false);
      exited = true;
    }
  } finally {
    if (doorOpened && !exited) {
      await ensureDoorState({ bot }, door, false).catch(() => {});
    }
  }

  const summary = [...clearedCounts.entries()].map(([name, count]) => `${name} x${count}`).join('、');
  return exited
    ? `已清掉门口阻挡方块（${summary}），并已出门关好门`
    : `已清掉门口阻挡方块（${summary}），门口现在畅通，门已关好`;
}

// 寻路插件把打开的木门也当作障碍。只在门槛两侧之间手动走直线。
export async function crossDoor(ctx, home, entering) {
  const { bot, signal } = ctx;
  const door = toVec3(home.doorPos);
  const start = toVec3(entering ? home.outsidePos : home.insidePos);
  const end = toVec3(entering ? home.insidePos : home.outsidePos);
  throwIfAborted(signal);
  if (!bot.entity.position.floored().equals(start)) throw new Error('尚未站到门前');
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();
  let closed = false;
  try {
    if (!(await ensureDoorState(ctx, door, true))) throw new Error('木门缺失或无法打开');
    const deadline = Date.now() + 4500;
    for (;;) {
      throwIfAborted(signal);
      const pos = bot.entity.position;
      const dx = end.x + 0.5 - pos.x;
      const dz = end.z + 0.5 - pos.z;
      if (pos.floored().equals(end) && Math.hypot(dx, dz) < 0.28) break;
      if (Date.now() >= deadline || pos.distanceTo(door.offset(0.5, 0, 0.5)) > 3) {
        throw new Error('穿门失败，请检查门口障碍');
      }
      await bot.look(Math.atan2(-dx, -dz), 0, true);
      throwIfAborted(signal);
      bot.setControlState('forward', true);
      await sleep(50, signal);
    }
  } finally {
    bot.setControlState('forward', false);
    // 即使任务已取消，也只做原地关门清理，不再寻路。
    closed = await ensureDoorState({ bot }, door, false).catch(() => false);
    if (!closed) ctx.log('警告：未能确认关门');
  }
  throwIfAborted(signal);
  if (!closed) throw new Error('未能确认关门');
  if (!bot.entity.position.floored().equals(end)) throw new Error('穿门后未站稳');
}

/** 确保门处于目标开关状态（wantOpen: true=开, false=关）并二次核对 blockState.open */
export async function ensureDoorState(ctx, doorPos, wantOpen) {
  const { bot, signal } = ctx;
  for (let attempt = 0; attempt < 2; attempt++) {
    const door = bot.blockAt(doorPos);
    if (!door || !door.name.endsWith('_door')) return false;
    const isOpen = Boolean(door.getProperties?.().open);
    if (isOpen === wantOpen) return true;
    try {
      if (typeof bot.lookAt === 'function') {
        await bot.lookAt(doorPos.offset(0.5, 0.8, 0.5), true);
      }
      await (ctx.wait ?? sleep)(80, signal);
      await bot.activateBlock(door);
      await (ctx.wait ?? sleep)(250, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }
  const finalDoor = bot.blockAt(doorPos);
  return Boolean(finalDoor?.name.endsWith('_door') && Boolean(finalDoor.getProperties?.().open) === wantOpen);
}

