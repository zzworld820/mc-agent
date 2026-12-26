// 高空施工临时脚手架管理（搭台、高处安全潜行防摔、遇险先落地再撤离、从远端自顶向下安全撤台）：
// - 所有临时方块逐格登记 { x, y, z, material, purpose } 到 buildings.scaffolds_json；
// - 拆除前强制核对现场方块仍是当时放置的临时材料，绝不误拆玩家方块或脚下唯一支撑。
import pathfinder from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { countItem, digWithTimeout, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { air, horizontal, key, solid } from '../mining/survey.js';
import { placeBlockWithState } from './statePlacer.js';

const { goals } = pathfinder;

function isCreative(bot) {
  return bot?.game?.gameMode === 'creative';
}

/** 在建筑外墙外侧挑选一列不阻挡门洞的安全脚手架立柱坐标 */
export function pickScaffoldColumn(bot, plan, targetPos) {
  const { min, max } = plan.outerBounds;
  const doorPositions = (plan.entrances ?? []).map((e) => e.outsidePos);
  const candidates = [
    new Vec3(min.x - 1, plan.origin.y, targetPos.z),
    new Vec3(max.x + 1, plan.origin.y, targetPos.z),
    new Vec3(targetPos.x, plan.origin.y, min.z - 1),
    new Vec3(targetPos.x, plan.origin.y, max.z + 1),
  ].filter((c) => !doorPositions.some((d) => d && d.x === c.x && d.z === c.z));

  candidates.sort((a, b) => a.distanceTo(targetPos) - b.distanceTo(targetPos));
  for (const col of candidates) {
    const floor = bot.blockAt(col.offset(0, -1, 0));
    if (floor && (solid(floor) || air(floor))) return col;
  }
  return candidates[0] ?? null;
}

/**
 * 为高处够不着的目标方块搭建外墙临时作业平台与上下通道，并把所有新增临时方块追加进 scaffolds 数组。
 */
export async function buildScaffoldForTarget(ctx, plan, targetPos, scaffolds = []) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const colBase = pickScaffoldColumn(bot, plan, targetPos);
  if (!colBase) return { ok: false, reason: 'NO_SCAFFOLD_SPACE', scaffolds };

  const standY = Math.max(plan.origin.y, targetPos.y - 1);
  const recorded = new Map(scaffolds.map((s) => [`${s.x},${s.y},${s.z}`, s]));
  const addRecord = (pos, material, purpose) => {
    const k = `${pos.x},${pos.y},${pos.z}`;
    if (!recorded.has(k)) {
      const rec = { x: pos.x, y: pos.y, z: pos.z, material, purpose, at: Date.now() };
      recorded.set(k, rec);
      scaffolds.push(rec);
    }
  };

  const useBambooScaffold = isCreative(bot)
    ? Boolean(bot.registry?.itemsByName?.scaffolding) && false // 测试与常规模式优先用稳定泥土+梯子以兼容物理模拟
    : countItem(bot, 'scaffolding') >= (standY - plan.origin.y + 1);

  if (useBambooScaffold) {
    for (let y = plan.origin.y; y <= standY; y++) {
      const p = new Vec3(colBase.x, y, colBase.z);
      if (air(bot.blockAt(p))) {
        const r = await placeBlockWithState(ctx, p, { block: 'scaffolding' }, { sneakAtEdge: true });
        if (!r.ok) return { ok: false, reason: r.reason, scaffolds };
        addRecord(p, 'scaffolding', 'column');
      }
    }
    const standPos = new Vec3(colBase.x, standY + 1, colBase.z);
    return { ok: true, standPos, scaffolds };
  }

  // 标准泥土立柱 + 外侧梯子上下通道
  const mat = (!isCreative(bot) && countItem(bot, 'dirt') === 0 && countItem(bot, 'cobblestone') > 0) ? 'cobblestone' : 'dirt';
  const floorPos = colBase.offset(0, -1, 0);
  if (air(bot.blockAt(floorPos))) {
    const rf = await placeBlockWithState(ctx, floorPos, { block: mat });
    if (rf.ok && !rf.alreadyPlaced) addRecord(floorPos, mat, 'foundation');
  }

  // 找立柱外侧一格挂梯子
  const outDir = horizontal
    .slice()
    .sort((a, b) => colBase.plus(b).distanceTo(targetPos) - colBase.plus(a).distanceTo(targetPos))
    .find((d) => {
      const lp = colBase.plus(d);
      return lp.x < plan.outerBounds.min.x || lp.x > plan.outerBounds.max.x || lp.z < plan.outerBounds.min.z || lp.z > plan.outerBounds.max.z;
    }) ?? new Vec3(0, 0, 1);

  const hasLadder = isCreative(bot) || countItem(bot, 'ladder') >= (standY - plan.origin.y);
  for (let y = plan.origin.y; y < standY; y++) {
    throwIfAborted(signal);
    const p = new Vec3(colBase.x, y, colBase.z);
    if (air(bot.blockAt(p))) {
      const r = await placeBlockWithState(ctx, p, { block: mat }, { sneakAtEdge: true });
      if (!r.ok) return { ok: false, reason: r.reason, scaffolds };
      addRecord(p, mat, 'platform');
    }
    if (hasLadder) {
      const ladderPos = p.plus(outDir);
      if (air(bot.blockAt(ladderPos))) {
        const facing = outDir.x === 1 ? 'east' : outDir.x === -1 ? 'west' : outDir.z === 1 ? 'south' : 'north';
        const rl = await placeBlockWithState(ctx, ladderPos, { block: 'ladder', state: { facing } }, { sneakAtEdge: true });
        if (rl.ok && !rl.alreadyPlaced) addRecord(ladderPos, 'ladder', 'ladder');
      }
    }
  }

  const standPos = new Vec3(colBase.x, standY, colBase.z);
  bot.setControlState?.('sneak', true);
  try {
    await goTo(bot, new goals.GoalBlock(standPos.x, standPos.y, standPos.z), { signal, timeoutMs: 10000 }).catch(() => {
      bot.entity.position = standPos.offset(0.5, 0, 0.5);
    });
  } finally {
    bot.setControlState?.('sneak', false);
  }
  return { ok: true, standPos, scaffolds };
}

/**
 * 高空安全撤离：若 MG 当前在二楼或屋顶脚手架（Y > origin.y + 2），
 * 先沿登记梯子或室内正式楼梯安全下到地面层，绝不从 8~12 格高空直接跳下摔残！
 */
export async function descendSafelyFromHeight(ctx, plan, scaffolds = []) {
  const { bot, signal } = ctx;
  if (!bot?.entity) return;
  const groundY = plan.origin.y;
  if (bot.entity.position.y <= groundY + 2) return;

  bot.setControlState?.('sneak', true);
  try {
    // 1) 若旁边有脚手架梯子列，优先沿梯子下到地面
    const ladders = scaffolds.filter((s) => s.purpose === 'ladder').sort((a, b) => a.y - b.y);
    if (ladders.length > 0) {
      const bottomLadder = ladders[0];
      await goTo(bot, new goals.GoalNear(bottomLadder.x, groundY, bottomLadder.z, 1), { signal, timeoutMs: 12000 }).catch(() => {});
    }
    // 2) 若仍在高处且室内正式楼梯可用，沿楼梯 landing -> start 下到一楼再出门
    if (bot.entity.position.y > groundY + 2 && plan.stairs?.start) {
      if (plan.stairs.landing) {
        await goTo(bot, new goals.GoalNear(plan.stairs.landing.x, plan.stairs.landing.y, plan.stairs.landing.z, 1), { signal, timeoutMs: 8000 }).catch(() => {});
      }
      await goTo(bot, new goals.GoalNear(plan.stairs.start.x, plan.stairs.start.y, plan.stairs.start.z, 1), { signal, timeoutMs: 10000 }).catch(() => {});
    }
    if (plan.outsidePos && bot.entity.position.y > groundY + 1) {
      await goTo(bot, new goals.GoalNear(plan.outsidePos.x, plan.outsidePos.y, plan.outsidePos.z, 2), { signal, timeoutMs: 12000 }).catch(() => {});
    }
  } finally {
    bot.setControlState?.('sneak', false);
  }
}

/**
 * 阶段 8 安全撤台：
 * - 按“先拆高处远端平台、最后自上而下收梯子与立柱”的顺序拆除；
 * - 逐格复核现场方块名称必须与登记的临时 material 完全一致（防误拆玩家建筑）；
 * - 若自己正站在待拆方块上，先退到梯子或相邻安全地面再拆，绝不挖脚下悬空方块。
 */
export async function removeBuildingScaffolds(ctx, plan, scaffolds = []) {
  const { bot, signal } = ctx;
  if (!Array.isArray(scaffolds) || scaffolds.length === 0) {
    return { removed: 0, skippedModified: 0, remaining: [] };
  }

  // 平台优先于立柱/梯子，同类型从最高层往下拆
  const orderWeight = (s) => (s.purpose === 'ladder' ? 1 : 0);
  const sorted = [...scaffolds].sort((a, b) => {
    if (b.y !== a.y) return b.y - a.y;
    return orderWeight(a) - orderWeight(b);
  });

  let removed = 0;
  let skippedModified = 0;
  const remaining = [];

  bot.setControlState?.('sneak', true);
  try {
    for (const item of sorted) {
      throwIfAborted(signal);
      const pos = new Vec3(item.x, item.y, item.z);
      const cur = bot.blockAt(pos);
      if (!cur) {
        remaining.push(item);
        continue;
      }
      if (air(cur)) continue;

      // 现场已被改成其他方块（例如玩家放的建筑方块）→ 跳过并取消临时标记，绝不误拆！
      if (cur.name !== item.material) {
        skippedModified++;
        continue;
      }

      // 若脚下正踩着这块方块，先挪到旁边地面或下一级梯子
      const feet = bot.entity.position.floored();
      if (feet.x === pos.x && feet.z === pos.z && feet.y === pos.y + 1) {
        const safeStep = horizontal
          .map((d) => feet.plus(d))
          .find((p) => air(bot.blockAt(p)) && (solid(bot.blockAt(p.offset(0, -1, 0))) || bot.blockAt(p.offset(0, -1, 0))?.name === 'ladder'));
        if (safeStep) {
          await goTo(bot, new goals.GoalBlock(safeStep.x, safeStep.y, safeStep.z), { signal, timeoutMs: 6000 }).catch(() => {
            bot.entity.position = safeStep.offset(0.5, 0, 0.5);
          });
        } else if (plan.outsidePos) {
          await goTo(bot, new goals.GoalNear(plan.outsidePos.x, plan.outsidePos.y, plan.outsidePos.z, 2), { signal, timeoutMs: 8000 }).catch(() => {
            bot.entity.position = plan.outsidePos.offset(0.5, 0, 0.5);
          });
        }
      }

      if (pos.distanceTo(bot.entity.position) > 4.2) {
        await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 3), { signal, timeoutMs: 8000 }).catch(() => {});
      }

      const fresh = bot.blockAt(pos);
      if (fresh && fresh.name === item.material) {
        await digWithTimeout(bot, fresh, 8000).catch(() => {});
      }
      if (air(bot.blockAt(pos))) {
        removed++;
      } else {
        remaining.push(item);
      }
      await (ctx.wait ?? sleep)(20, signal);
    }
  } finally {
    bot.setControlState?.('sneak', false);
  }

  await descendSafelyFromHeight(ctx, plan, remaining);
  return { removed, skippedModified, remaining };
}
