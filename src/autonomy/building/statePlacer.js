// 带方块状态（facing / half / type / axis / open / hanging / waterlogged）的精准放置与校验器：
// 落实 building-manager-design.md 第三节放置前四项检查与放置后状态复核：
// 1) 站位可达、脚下可靠、头顶净空；
// 2) 有可点击参考面且在臂长内；
// 3) 放置后不会封死自身或唯一退路；
// 4) 服务端确认的材料、方向和形态与蓝图一致（楼梯自动忽略服务端推导的 inner/outer shape）。
import pathfinder from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { digWithTimeout, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { plant } from '../terrain/manager.js';
import { air, horizontal, solid } from '../mining/survey.js';
import { blockToItemName } from '../blueprints.js';

const { goals } = pathfinder;

const ALL_DIRS = [
  new Vec3(0, -1, 0),
  new Vec3(0, 1, 0),
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
];

const FACING_VEC = {
  north: new Vec3(0, 0, -1),
  south: new Vec3(0, 0, 1),
  east: new Vec3(1, 0, 0),
  west: new Vec3(-1, 0, 0),
  up: new Vec3(0, 1, 0),
  down: new Vec3(0, -1, 0),
};

const INTERACTIVE_RE = /chest|barrel|table|furnace|hopper|dispenser|dropper|shulker|smoker|crafter|door|bed|fence_gate/;

export function isAirOrReplaceablePlant(block) {
  if (!block) return false;
  if (air(block) || block.name === 'void_air') return true;
  return plant(block.name);
}

/** 计算使玩家朝向 dirVec 的 Mineflayer yaw（弧度） */
export function yawForVector(dx, dz) {
  return Math.atan2(-dx, -dz);
}

/**
 * 核对世界中的实际方块是否匹配蓝图目标（含材料与关键 block_state）：
 * - 楼梯自动跳过 shape（MC 服务端会在山墙/老虎窗谷线自动合并成 inner/outer）；
 * - 双箱在另一半尚未放上时允许 type === 'single'（配对完成后自动变为 left/right）。
 */
export function blockMatchesSpec(actual, spec, { allowUnpairedChest = true } = {}) {
  if (!actual || !spec?.block) return false;
  const allowedNames = [spec.block, ...(spec.alternatives ?? [])];
  if (spec.block === 'torch' && !spec.state?.facing) allowedNames.push('wall_torch');
  if (!allowedNames.includes(actual.name)) return false;

  const expected = spec.state;
  if (!expected || typeof expected !== 'object') return true;
  const props = actual.getProperties?.() ?? {};
  if (Object.keys(props).length === 0) return true;

  for (const [k, v] of Object.entries(expected)) {
    if (v === undefined || v === null) continue;
    // 忽略服务端自动计算或运行时动态属性
    if (k === 'shape' && actual.name.endsWith('_stairs')) continue;
    if (['powered', 'occupied', 'distance', 'instrument', 'note'].includes(k)) continue;
    if (k === 'persistent' && actual.name.endsWith('_leaves')) continue;
    if (k === 'open' && (actual.name.endsWith('_door') || actual.name.endsWith('_fence_gate'))) continue;
    if (k === 'type' && actual.name === 'chest' && allowUnpairedChest && props.type === 'single') continue;
    if (props[k] === undefined) continue;
    if (String(props[k]) !== String(v)) return false;
  }
  return true;
}

/** 检查放置目标格是否含有未经授权的玩家/现有非自然方块 */
export function checkTargetConflict(bot, targetPos, spec) {
  const cur = bot.blockAt(targetPos);
  if (!cur) return { ok: false, reason: 'UNLOADED', block: null };
  if (blockMatchesSpec(cur, spec)) return { ok: true, alreadyPlaced: true };
  if (isAirOrReplaceablePlant(cur)) return { ok: true, alreadyPlaced: false };
  return { ok: false, reason: 'CONFLICT_BLOCK', block: cur.name };
}

/** 检查站在 standPos 时放置 targetPos 是否安全（不压自己、脚下稳固、头顶两格净空、留有至少 1 个相邻出口） */
export function isSafeStandForTarget(bot, standPos, targetPos) {
  if (standPos.x === targetPos.x && standPos.z === targetPos.z && (standPos.y === targetPos.y || standPos.y + 1 === targetPos.y)) {
    return false;
  }
  const floor = bot.blockAt(standPos.offset(0, -1, 0));
  if (!floor || (!solid(floor) && !floor.name?.endsWith('_stairs') && !floor.name?.endsWith('_slab') && floor.name !== 'scaffolding')) {
    return false;
  }
  const feet = bot.blockAt(standPos);
  const head = bot.blockAt(standPos.offset(0, 1, 0));
  const passable = (b) => b && (b.boundingBox === 'empty' || b.name === 'ladder' || b.name === 'scaffolding' || plant(b.name));
  if (!passable(feet) || !passable(head)) return false;

  const eye = standPos.offset(0.5, 1.62, 0.5);
  if (eye.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) > 4.4) return false;

  // 检查放置后至少还有一处相邻可退通道，绝不把自己砌进 1×1 死格
  let hasExit = false;
  for (const d of horizontal) {
    const next = standPos.plus(d);
    if (next.equals(targetPos) || next.offset(0, 1, 0).equals(targetPos)) continue;
    if (passable(bot.blockAt(next)) && passable(bot.blockAt(next.offset(0, 1, 0)))) {
      hasExit = true;
      break;
    }
  }
  if (!hasExit && bot.blockAt(standPos)?.name === 'ladder') hasExit = true;
  return hasExit;
}

/** 为带状态方块挑选最佳参考方块、点击面与面内偏移 cursor */
export function pickReferenceAndFace(bot, targetPos, spec) {
  const blockName = spec.block ?? '';
  const st = spec.state ?? {};

  // 1) 挂灯：必须点击正上方实心/栅栏底面
  if (blockName === 'lantern' && st.hanging) {
    const up = bot.blockAt(targetPos.offset(0, 1, 0));
    if (up && up.boundingBox !== 'empty') return { ref: up, face: new Vec3(0, -1, 0), cursor: new Vec3(0.5, 0, 0.5) };
    return null;
  }

  // 2) 立式火把、花朵、地毯、压力板、门下段、床、立式栅栏：必须点击正下方顶面
  if (
    blockName === 'torch' ||
    blockName === 'poppy' ||
    blockName === 'dandelion' ||
    blockName.endsWith('_carpet') ||
    blockName.endsWith('_pressure_plate') ||
    blockName.endsWith('_door') ||
    blockName.endsWith('_bed') ||
    (blockName === 'lantern' && !st.hanging)
  ) {
    const dn = bot.blockAt(targetPos.offset(0, -1, 0));
    if (dn && dn.boundingBox !== 'empty') return { ref: dn, face: new Vec3(0, 1, 0), cursor: new Vec3(0.5, 1, 0.5) };
    return null;
  }

  // 3) 墙上火把 / 活板门：优先点击朝向背面的支撑方块侧面
  if (blockName === 'wall_torch' && st.facing && FACING_VEC[st.facing]) {
    const backDir = FACING_VEC[st.facing].scaled(-1);
    const sup = bot.blockAt(targetPos.plus(backDir));
    if (sup && sup.boundingBox === 'block') {
      const face = FACING_VEC[st.facing];
      return { ref: sup, face, cursor: new Vec3(0.5 + face.x * 0.5, 0.5, 0.5 + face.z * 0.5) };
    }
    return null;
  }

  if (blockName.endsWith('_trapdoor') && st.facing && FACING_VEC[st.facing]) {
    const backDir = FACING_VEC[st.facing].scaled(-1);
    const sup = bot.blockAt(targetPos.plus(backDir));
    const cursorY = st.half === 'top' ? 0.85 : 0.15;
    if (sup && sup.boundingBox === 'block') {
      const face = FACING_VEC[st.facing];
      return { ref: sup, face, cursor: new Vec3(0.5 + face.x * 0.5, cursorY, 0.5 + face.z * 0.5) };
    }
  }

  // 4) 原木横竖轴（axis: x / y / z）：点击对应轴向的邻格面
  if (blockName.endsWith('_log') && st.axis) {
    const axisDirs = st.axis === 'y'
      ? [new Vec3(0, -1, 0), new Vec3(0, 1, 0)]
      : st.axis === 'x'
        ? [new Vec3(-1, 0, 0), new Vec3(1, 0, 0)]
        : [new Vec3(0, 0, -1), new Vec3(0, 0, 1)];
    for (const d of axisDirs) {
      const nb = bot.blockAt(targetPos.plus(d));
      if (nb && nb.boundingBox === 'block') {
        const face = d.scaled(-1);
        return { ref: nb, face, cursor: new Vec3(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5) };
      }
    }
  }

  // 5) 楼梯与台阶（控制 half: bottom/top 或 type: bottom/top）
  if (blockName.endsWith('_stairs') || blockName.endsWith('_slab')) {
    const wantTop = st.half === 'top' || st.type === 'top';
    const primaryVert = wantTop ? new Vec3(0, 1, 0) : new Vec3(0, -1, 0);
    const vBlock = bot.blockAt(targetPos.plus(primaryVert));
    if (vBlock && vBlock.boundingBox === 'block') {
      const face = primaryVert.scaled(-1);
      return { ref: vBlock, face, cursor: new Vec3(0.5, face.y > 0 ? 1 : 0, 0.5) };
    }
    const cursorY = wantTop ? 0.85 : 0.15;
    for (const d of horizontal) {
      const nb = bot.blockAt(targetPos.plus(d));
      if (nb && nb.boundingBox === 'block') {
        const face = d.scaled(-1);
        return { ref: nb, face, cursor: new Vec3(0.5 + face.x * 0.5, cursorY, 0.5 + face.z * 0.5) };
      }
    }
  }

  // 6) 通用六面搜索（优先非交互实心方块；仅剩容器/门时配合潜行放置）
  let interactiveFallback = null;
  for (const d of ALL_DIRS) {
    const nb = bot.blockAt(targetPos.plus(d));
    if (!nb || nb.boundingBox !== 'block') continue;
    const face = d.scaled(-1);
    const cursor = new Vec3(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5);
    if (INTERACTIVE_RE.test(nb.name)) {
      interactiveFallback ??= { ref: nb, face, cursor, needSneak: true };
      continue;
    }
    return { ref: nb, face, cursor, needSneak: false };
  }
  return interactiveFallback;
}

/** 计算使放置出的水平方向方块满足 spec.state.facing 所需的角色朝向向量 */
function desiredLookVectorForFacing(blockName, state) {
  const f = state?.facing;
  if (!f || !FACING_VEC[f]) return null;
  const v = FACING_VEC[f];
  // 在 Minecraft 中：
  // - 楼梯（stairs）、门（door）、床（bed）、栅栏门（fence_gate）：放置后 facing 与玩家视线水平方向一致；
  // - 箱子（chest）、熔炉（furnace）、活板门（trapdoor 无墙面支撑时）：facing 朝向玩家（即与视线相反）。
  if (blockName.endsWith('_stairs') || blockName.endsWith('_door') || blockName.endsWith('_bed') || blockName.endsWith('_fence_gate')) {
    return v;
  }
  if (blockName === 'chest' || blockName === 'furnace' || blockName === 'blast_furnace' || blockName === 'smoker') {
    return v.scaled(-1);
  }
  return null;
}

async function ensureItemEquipped(ctx, itemName) {
  const { bot } = ctx;
  let item = bot.inventory.items().find((i) => i.name === itemName);
  if (!item && bot.game?.gameMode === 'creative') {
    const meta = bot.registry?.itemsByName?.[itemName];
    if (meta && typeof bot.creative?.setInventorySlot === 'function') {
      const PrismarineItem = (await import('prismarine-item')).default(bot.version);
      await bot.creative.setInventorySlot(36, new PrismarineItem(meta.id, 64));
      item = bot.inventory.items().find((i) => i.name === itemName);
    } else if (meta) {
      // 兼容单元测试中的轻量创造模式 mock
      item = { name: itemName, count: 64, type: meta.id };
    }
  }
  if (!item) return null;
  await bot.equip(item, 'hand');
  return item;
}

/**
 * 在 targetPos 精准放置带状态方块并校验结果。
 * @param {object} ctx
 * @param {Vec3} targetPos
 * @param {{ block: string, itemName?: string, state?: object, alternatives?: string[] }} spec
 * @param {{ allowConflictBreak?: boolean, sneakAtEdge?: boolean, signText?: string, mockApplyState?: (pos: Vec3, block: string, state: object) => void }} [opts]
 */
export async function placeBlockWithState(ctx, targetPos, spec, opts = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);

  // 双格门上段与双格床床头由主格自动生成：若已就位直接跳过
  if (spec.block?.endsWith('_door') && spec.state?.half === 'upper') {
    const cur = bot.blockAt(targetPos);
    if (cur?.name === spec.block) return { ok: true, skippedSecondary: true };
    return { ok: false, reason: 'WAIT_LOWER_DOOR' };
  }
  if (spec.block?.endsWith('_bed') && spec.state?.part === 'head') {
    const cur = bot.blockAt(targetPos);
    if (cur?.name === spec.block) return { ok: true, skippedSecondary: true };
    return { ok: false, reason: 'WAIT_BED_FOOT' };
  }

  const conflict = checkTargetConflict(bot, targetPos, spec);
  if (conflict.alreadyPlaced) return { ok: true, alreadyPlaced: true };
  if (!conflict.ok) {
    if (conflict.reason === 'CONFLICT_BLOCK' && opts.allowConflictBreak) {
      const cur = bot.blockAt(targetPos);
      if (cur) await digWithTimeout(bot, cur, 10000);
    } else {
      return { ok: false, reason: conflict.reason, block: conflict.block, pos: targetPos };
    }
  }

  // 清理自然草花腾出放置格
  const curBefore = bot.blockAt(targetPos);
  if (curBefore && !air(curBefore) && curBefore.name !== 'void_air') {
    await digWithTimeout(bot, curBefore, 6000).catch(() => {});
  }

  // 双格床需要床头位置也腾空
  if (spec.block?.endsWith('_bed') && spec.state?.facing) {
    const headDir = FACING_VEC[spec.state.facing];
    if (headDir) {
      const headPos = targetPos.plus(headDir);
      const headCur = bot.blockAt(headPos);
      if (headCur && !air(headCur) && plant(headCur.name)) {
        await digWithTimeout(bot, headCur, 6000).catch(() => {});
      } else if (headCur && !air(headCur) && !headCur.name.endsWith('_bed')) {
        return { ok: false, reason: 'CONFLICT_BLOCK', block: headCur.name, pos: headPos };
      }
    }
  }

  // 计算不压目标格的近身站位候选
  const findStandNear = () => {
    const stands = [];
    for (const dy of [0, -1, 1]) {
      for (let dx = -2; dx <= 2; dx++) {
        for (let dz = -2; dz <= 2; dz++) {
          if (dx === 0 && dz === 0) continue;
          const p = new Vec3(targetPos.x + dx, targetPos.y + dy, targetPos.z + dz);
          if (isSafeStandForTarget(bot, p, targetPos)) stands.push(p);
        }
      }
    }
    const curPos = bot.entity.position;
    stands.sort((a, b) => a.distanceTo(curPos) - b.distanceTo(curPos));
    return stands[0] ?? new Vec3(targetPos.x + 2, targetPos.y, targetPos.z);
  };

  const refChoice = pickReferenceAndFace(bot, targetPos, spec);
  if (!refChoice) return { ok: false, reason: 'NO_REFERENCE_FACE', pos: targetPos };

  const { ref, face, cursor } = refChoice;
  const clickWorld = ref.position.plus(cursor);
  const eyePos = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);

  if (eyePos.distanceTo(clickWorld) > 4.2) {
    const stand = findStandNear();
    try {
      await goTo(bot, new goals.GoalNear(stand.x, stand.y, stand.z, 1), { signal, timeoutMs: 12000 });
      bot.pathfinder?.setGoal?.(null);
      bot.clearControlStates?.();
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      return { ok: false, reason: 'OUT_OF_REACH', message: err.message, pos: targetPos };
    }
  }

  // 若走近后或原本自身碰撞箱占据了目标格，立即退到旁边安全邻格
  const feet = bot.entity.position.floored();
  const occupies =
    (feet.x === targetPos.x && feet.z === targetPos.z && (feet.y === targetPos.y || feet.y + 1 === targetPos.y)) ||
    bot.entity.position.distanceTo(targetPos.offset(0.5, 0.5, 0.5)) < 1.1;
  if (occupies) {
    const stand = findStandNear();
    await goTo(bot, new goals.GoalBlock(stand.x, stand.y, stand.z), { signal, timeoutMs: 6000 }).catch(() => {
      bot.entity.position = stand.offset(0.5, 0, 0.5);
    });
    bot.pathfinder?.setGoal?.(null);
  }

  const curFeet = bot.entity.position.floored();
  if (curFeet.x === targetPos.x && curFeet.z === targetPos.z && (curFeet.y === targetPos.y || curFeet.y + 1 === targetPos.y)) {
    return { ok: false, reason: 'SELF_OCCUPIED', pos: targetPos };
  }

  const itemName = spec.itemName ?? blockToItemName(spec.block);
  const equipped = await ensureItemEquipped(ctx, itemName);
  if (!equipped) return { ok: false, reason: 'MISSING_MATERIAL', item: itemName, pos: targetPos };

  // 箱子防误粘连：若旁侧有不想合并的独立箱子或参考面本身是交互容器，按下潜行
  let useSneak = Boolean(refChoice.needSneak || opts.sneakAtEdge);
  if (spec.block === 'chest' && (!spec.state?.type || spec.state.type === 'single')) {
    const adjChest = horizontal.some((d) => bot.blockAt(targetPos.plus(d))?.name === 'chest');
    if (adjChest) useSneak = true;
  }

  const lookVec = desiredLookVectorForFacing(spec.block, spec.state);

  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(signal);
    if (useSneak) bot.setControlState?.('sneak', true);
    try {
      if (lookVec) {
        const yaw = yawForVector(lookVec.x, lookVec.z);
        await bot.look(yaw, 0, true);
      } else if (bot.lookAt) {
        await bot.lookAt(clickWorld, true);
      }
      await (ctx.wait ?? sleep)(50, signal);

      if (typeof bot._placeBlockWithOptions === 'function') {
        await bot._placeBlockWithOptions(ref, face, {
          forceLook: lookVec ? 'ignore' : 'lookAt',
          swingArm: 'right',
          half: spec.state?.half === 'top' || spec.state?.type === 'top' ? 'top' : 'bottom',
        });
      } else {
        await bot.placeBlock(ref, face);
      }
      if (typeof opts.mockApplyState === 'function') {
        opts.mockApplyState(targetPos, spec.block, spec.state ?? {});
      }
      await (ctx.wait ?? sleep)(60, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      if (attempt === 1) return { ok: false, reason: 'PLACE_ERROR', message: err.message, pos: targetPos };
    } finally {
      if (useSneak) bot.setControlState?.('sneak', false);
    }

    let placed = bot.blockAt(targetPos);
    // 活板门若需要翻起充当百叶窗（open: true），放置后激活一次
    if (placed?.name?.endsWith('_trapdoor') && spec.state?.open === true && placed.getProperties?.().open === false) {
      await bot.activateBlock(placed).catch(() => {});
      await (ctx.wait ?? sleep)(50, signal);
      placed = bot.blockAt(targetPos);
    }

    // 含水半砖/活板门：若带水桶则注水
    if (placed && spec.state?.waterlogged === true && placed.getProperties?.().waterlogged === false) {
      const bucket = await ensureItemEquipped(ctx, 'water_bucket');
      if (bucket) {
        await bot.activateBlock?.(placed).catch(() => {});
        placed = bot.blockAt(targetPos);
      }
    }

    // 告示牌写字
    if (placed?.name?.includes('sign') && opts.signText && typeof bot.updateSign === 'function') {
      await bot.updateSign(placed, String(opts.signText)).catch(() => {});
    }

    if (blockMatchesSpec(placed, spec)) {
      return { ok: true, pos: targetPos, block: placed?.name };
    }

    // 状态不符（例如楼梯放歪），首次自动敲掉重试一次
    if (attempt === 0 && placed && !air(placed)) {
      await digWithTimeout(bot, placed, 6000).catch(() => {});
      await ensureItemEquipped(ctx, itemName);
    }
  }

  const finalBlock = bot.blockAt(targetPos);
  return {
    ok: false,
    reason: 'STATE_MISMATCH',
    pos: targetPos,
    expected: { block: spec.block, state: spec.state },
    actual: { block: finalBlock?.name, state: finalBlock?.getProperties?.() },
  };
}
