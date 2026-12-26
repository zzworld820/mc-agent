import { leaveHomeIfInside } from './homeDoor.js';
// 专业砍树技能：以“整棵树”为单位，真树识别 → 26 邻域 BFS 圈出整棵树原木 → 地面先砍 →
// 够不着的高处原木自动垫脚（提前清头顶原木/天然树叶）→ 砍完务必把所有自己搭的方块倒序拆完收回 →
// 顺手清理够得着的天然树叶 → 彻底捡回所有掉落物 → 可选原地补种。
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import {
  countItem,
  describeGain,
  digWithTimeout,
  formatPosition,
  goTo,
  inventorySnapshot,
  sleep,
  throwIfAborted,
} from '../../actions/helpers.js';
import { isNaturalTree } from '../../actions/gathering.js';
import { collectTreeDrops } from './treeDrops.js';
import { tidyInventory } from './world.js';

const { goals } = pathfinderPkg;

// 合法的自然树根土壤（用来防止误砍地板/建筑里的原木）
const VALID_SOIL = new Set([
  'dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'moss_block', 'mud', 'muddy_mangrove_roots', 'mycelium',
]);
// 明显属于玩家建筑的方块：树根紧贴这些方块时跳过
const BUILDING_BLOCKS = new Set([
  'glass', 'glass_pane', 'oak_door', 'spruce_door', 'birch_door', 'iron_door', 'chest', 'barrel',
  'furnace', 'crafting_table', 'cobblestone', 'stone_bricks', 'bricks', 'torch', 'lantern',
]);
// 垫脚方块优先级：泥土拆得最快（空手 0.75s），优先用泥土
const SCAFFOLD_ITEMS = ['dirt', 'netherrack', 'cobblestone', 'cobbled_deepslate', 'coarse_dirt'];

const REACH = 4.4;
const MAX_TREE_LOGS = 48;
const MAX_TREE_RADIUS = 5;
const MAX_PILLAR_HEIGHT = 12;

const isNaturalLog = (name) => typeof name === 'string' && name.endsWith('_log') && !name.startsWith('stripped_');
const isNaturalLeaf = (block) => Boolean(block && block.name.endsWith('_leaves') && block.getProperties?.().persistent === false);

/**
 * 砍树主入口
 * @param {object} ctx
 * @param {object} [opts]
 * @param {number} [opts.trees=1]           要砍几棵完整的树
 * @param {string} [opts.wood='']           可选指定树种（如 oak_log、birch_log；留空=最近任意真树）
 * @param {boolean} [opts.allowScaffold=true] 允许垫脚砍高树（砍完自动拆掉收回）
 * @param {boolean} [opts.clearLeaves=true]   顺手破坏够得着的天然树叶
 * @param {boolean} [opts.replant=false]      砍完原地补种同种树苗
 * @param {number} [opts.searchDistance=40]   找树半径
 */
export async function chopTrees(
  ctx,
  { trees = 1, wood = '', allowScaffold = true, clearLeaves = true, replant = false, searchDistance = 40, root = null, validateLogs = null } = {},
) {
  const { bot, signal } = ctx;
  const beforeInv = inventorySnapshot(bot);
  const visitedRoots = new Set();

  const pickups = [];
  let treesCleared = 0;
  let logsBroken = 0;
  let leavesBroken = 0;
  let scaffoldPlacedTotal = 0;
  let scaffoldRemovedTotal = 0;
  let replantedCount = 0;

  const maxAttempts = root ? 1 : trees + Math.max(6, trees * 2);
  let lastApproachErr = null;
  for (let attempt = 0; attempt < maxAttempts && treesCleared < trees; attempt++) {
    throwIfAborted(signal);
    if (!root) await tidyInventory(ctx, 2).catch(() => {});

    const tree = findBestTree(bot, { wood, searchDistance, visitedRoots, root });
    if (!tree) {
      if (treesCleared === 0) {
        if (lastApproachErr) throw lastApproachErr;
        throw new Error(`附近 ${searchDistance} 格内找不到可砍的天然树木${wood ? `（${wood}）` : ''}`);
      }
      ctx.log(`附近没有更多可砍的树，已砍完 ${treesCleared}/${trees} 棵`);
      break;
    }

    validateLogs?.(tree.logs);
    await leaveHomeIfInside(ctx);
    visitedRoots.add(tree.basePos.toString());
    ctx.log(
      `锁定第 ${treesCleared + 1}/${trees} 棵树：${tree.logName}，根部 ${formatPosition(tree.basePos)}，共 ${tree.logs.length} 块原木（高 ${tree.height} 格）`,
    );

    let stats;
    try {
      stats = await chopSingleTree(ctx, tree, { allowScaffold, clearLeaves, replant });
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted || root) throw err;
      // 单棵树不可达或卡在地形坡坎时，记录并跳过，继续换下一棵可达的树
      lastApproachErr = err;
      ctx.log(`跳过无法靠近的树 ${formatPosition(tree.basePos)}：${err.message}`);
      continue;
    }
    pickups.push(stats.pickup);
    treesCleared += 1;
    logsBroken += stats.logsBroken;
    leavesBroken += stats.leavesBroken;
    scaffoldPlacedTotal += stats.scaffoldPlaced;
    scaffoldRemovedTotal += stats.scaffoldRemoved;
    if (stats.replanted) replantedCount += 1;
  }

  if (treesCleared === 0 && lastApproachErr) {
    throw lastApproachErr;
  }

  const afterInv = inventorySnapshot(bot);
  const gained = describeGain(beforeInv, afterInv);
  const scaffoldMsg =
    scaffoldPlacedTotal > 0 ? `；垫脚 ${scaffoldPlacedTotal} 块并已拆回 ${scaffoldRemovedTotal} 块` : '';
  const leafMsg = leavesBroken > 0 ? `，清理天然树叶 ${leavesBroken} 块` : '';
  const replantMsg = replantedCount > 0 ? `，原地补种 ${replantedCount} 棵` : '';

  const collected = Object.keys(afterInv).filter(k => pickups.some(p => p.name === k)).reduce((n,k)=>n+Math.max(0,afterInv[k]-(beforeInv[k]??0)),0);
  if (treesCleared<trees || collected<logsBroken || !logsBroken) {
    return {status:logsBroken?'partial':'failed',reason:treesCleared<trees?'TREE_NOT_FOUND':'PICKUP_SHORTFALL',
      progress:{target:trees,treesCleared,logsBroken,collected}, data:{pickups},
      message:`砍树 ${treesCleared}/${trees}，砍下 ${logsBroken} 块原木，实际入包 ${collected} 块。${pickups.filter(p=>p.reason).map(p=>p.reason+'。').join('')}背包新增：${gained||'无'}`};
  }
  return (
    `完成砍树：共砍完 ${treesCleared}/${trees} 棵树（砍掉原木 ${logsBroken} 块${leafMsg}${scaffoldMsg}${replantMsg}）。` +
    `背包新增：${gained || '无（可能背包已满或掉落物滚远）'}`
  );
}

/** 砍完单棵树：走近 → 地面清可及原木 → 如需垫高则站树根逐格垫高砍完 → 务必拆回所有垫脚方块 → 清树叶 → 捡完掉落物 → 可选补种 */
async function chopSingleTree(ctx, tree, { allowScaffold, clearLeaves, replant }) {
  const { bot, signal } = ctx;
  const beforeLogs = countItem(bot, tree.logName);
  const remaining = new Map(tree.logs.map((p) => [p.toString(), p]));
  const placedStack = [];

  let logsBroken = 0;
  let leavesBroken = 0;
  let scaffoldPlaced = 0;
  let scaffoldRemoved = 0;
  let replanted = false;

  // 1. 走到树根旁 3 格内（臂长 4.4 格足够直接砍，避免低 2 格河岸/土坡时为了挤进 2 格而反复碰撞拉回）
  await goTo(bot, new goals.GoalNear(tree.basePos.x, tree.basePos.y, tree.basePos.z, 3), { signal, timeoutMs: 30000 });
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();

  try {
    // 2. 先在地面把所有够得着的原木（从低到高）全砍掉
    const groundStats = await digAllReachableLogs(ctx, remaining, tree.logName, clearLeaves);
    logsBroken += groundStats.logsBroken;
    leavesBroken += groundStats.leavesBroken;

    // 3. 如果上方还有剩余原木且允许垫高，尝试站到树根正上方逐格垫高砍完
    if (remaining.size > 0 && allowScaffold && findScaffoldItem(bot)) {
      const movedToBase = await stepOntoBase(ctx, tree.basePos);
      if (movedToBase) {
        // 站到树根后再扫一轮当前高度能摸到的原木
        const baseStats = await digAllReachableLogs(ctx, remaining, tree.logName, clearLeaves);
        logsBroken += baseStats.logsBroken;
        leavesBroken += baseStats.leavesBroken;

        let pillarSteps = 0;
        while (remaining.size > 0 && pillarSteps < MAX_PILLAR_HEIGHT) {
          throwIfAborted(signal);
          const item = findScaffoldItem(bot);
          if (!item) {
            ctx.log('垫脚方块用完了，停止继续垫高');
            break;
          }

          // 起跳前先检查并清理头顶 y+2 的原木或天然树叶
          const headResult = await clearHeadroomForJump(ctx, remaining, tree.logName);
          logsBroken += headResult.logsBroken;
          leavesBroken += headResult.leavesBroken;
          if (!headResult.clear) {
            ctx.log(`头顶有非树木障碍物（${headResult.blocker}），停止继续垫高`);
            break;
          }
          if (remaining.size === 0) break;

          const placedPos = await pillarUpOne(ctx, item);
          if (!placedPos) {
            ctx.log('垫高 1 格未成功，停止继续垫高');
            break;
          }
          placedStack.push(placedPos);
          scaffoldPlaced += 1;
          pillarSteps += 1;
          ctx.log(`已垫高至第 ${pillarSteps} 格（还剩 ${remaining.size} 块原木）`);

          // 每垫高 1 格，立刻清理所有新进入臂长范围的原木与挡路树叶
          const stepStats = await digAllReachableLogs(ctx, remaining, tree.logName, clearLeaves);
          logsBroken += stepStats.logsBroken;
          leavesBroken += stepStats.leavesBroken;
        }
      }
    }

    // 4. 在拆柱子前，如果还在高处且开启了清树叶，顺手把身边够得着的天然树叶也打掉
    if (clearLeaves && placedStack.length > 0) {
      leavesBroken += await clearNearbyNaturalLeaves(ctx, tree.basePos, 18);
    }
  } finally {
    // 5. 无论成功、失败还是被叫停：只要还活着，务必把自己搭的方块从上到下全部拆掉收回！
    if (placedStack.length > 0 && bot.health > 0) {
      ctx.log(`开始拆除自己搭的 ${placedStack.length} 块垫脚方块并收回`);
      scaffoldRemoved = await tearDownScaffold(ctx, placedStack);
    }
  }

  // 6. 落地后，如果还有低处够得着的剩余原木（比如宽分枝），走过去补砍
  for (const pos of [...remaining.values()]) {
    throwIfAborted(signal);
    const cur = bot.blockAt(pos);
    if (!cur || cur.name !== tree.logName) {
      remaining.delete(pos.toString());
      continue;
    }
    try {
      await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), { signal, timeoutMs: 12000 });
      bot.pathfinder.setGoal(null);
      bot.clearControlStates();
      const s = await digAllReachableLogs(ctx, remaining, tree.logName, clearLeaves);
      logsBroken += s.logsBroken;
      leavesBroken += s.leavesBroken;
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }

  // 7. 落地后再顺手清理身边低矮的天然树叶（树叶能破坏就破坏，方便捡掉落物和树苗）
  if (clearLeaves) {
    leavesBroken += await clearNearbyNaturalLeaves(ctx, tree.basePos, 24);
  }

  const pickup = await collectTreeDrops(ctx, tree.basePos, tree.logName, beforeLogs, logsBroken);

  // 9. 可选：原地补种树苗
  if (replant) {
    replanted = await tryReplantSapling(ctx, tree.basePos, tree.saplingName);
  }

  return { logsBroken, leavesBroken, scaffoldPlaced, scaffoldRemoved, replanted, pickup };
}

/** 找最近且最好砍的天然真树（优先直干矮树、排除建筑原木与去皮原木） */
function findBestTree(bot, { wood, searchDistance, visitedRoots, root }) {
  const filterName = wood ? wood.replace(/^minecraft:/, '').toLowerCase() : '';
  const allLogIds = Object.values(bot.registry.blocksByName)
    .filter((b) => isNaturalLog(b.name) && (!filterName || filterName === 'log' || b.name === filterName))
    .map((b) => b.id);
  if (allLogIds.length === 0) return null;

  const positions = root ? [root] : bot.findBlocks({ matching: allLogIds, maxDistance: searchDistance, count: 160 });
  const checkedRoots = new Set();
  let best = null;
  let bestScore = Infinity;

  for (const pos of positions) {
    const block = bot.blockAt(pos);
    if (!block || !isNaturalLog(block.name)) continue;

    // 顺着同种原木往下找到树根
    const basePos = findTreeBase(bot, pos, block.name);
    if (root && !root.equals(basePos)) continue;
    const rootKey = basePos.toString();
    if (visitedRoots.has(rootKey) || checkedRoots.has(rootKey)) continue;
    checkedRoots.add(rootKey);

    // 校验 1：树根必须长在合法土壤上
    const below = bot.blockAt(basePos.offset(0, -1, 0));
    if (!below || !VALID_SOIL.has(below.name)) continue;

    // 校验 2：附近不能紧贴门、玻璃、箱子等建筑方块
    if (hasNearbyBuildingBlock(bot, basePos)) continue;

    // 校验 3：必须是真树（附近有 persistent=false 的天然树叶）
    if (!isNaturalTree(bot, basePos)) continue;

    // 26 邻域 BFS 圈出整棵树的原木
    const logs = collectConnectedLogs(bot, basePos, block.name);
    if (logs.length === 0) continue;

    const maxY = Math.max(...logs.map((p) => p.y));
    const height = maxY - basePos.y + 1;
    const dist = bot.entity.position.distanceTo(basePos);
    // 距离优先，超高树略微加权排后，但仍可砍
    const score = dist + Math.max(0, height - 6) * 2;
    if (score < bestScore) {
      bestScore = score;
      best = {
        logName: block.name,
        saplingName: block.name.replace(/_log$/, '_sapling'),
        basePos,
        logs,
        height,
      };
    }
  }
  return best;
}

/** 沿着同种原木向下找最底部树根 */
function findTreeBase(bot, startPos, logName) {
  let cur = startPos.clone();
  for (let i = 0; i < 20; i++) {
    const below = bot.blockAt(cur.offset(0, -1, 0));
    if (below?.name === logName) {
      cur = cur.offset(0, -1, 0);
      continue;
    }
    // 兼容斜树干（如金合欢）：检查下一层斜对角
    let foundDiag = null;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const nb = bot.blockAt(cur.offset(dx, -1, dz));
      if (nb?.name === logName) {
        foundDiag = nb.position.clone();
        break;
      }
    }
    if (foundDiag) cur = foundDiag;
    else break;
  }
  return cur;
}

/** 26 邻域 BFS 找出整棵树相连的所有同种原木 */
export function collectConnectedLogs(bot, basePos, logName) {
  const result = [];
  const visited = new Set([basePos.toString()]);
  const queue = [basePos];

  while (queue.length > 0 && result.length < MAX_TREE_LOGS) {
    const cur = queue.shift();
    const block = bot.blockAt(cur);
    if (!block || block.name !== logName) continue;
    result.push(cur.clone());

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const next = cur.offset(dx, dy, dz);
          if (next.y < basePos.y) continue; // 不往地下扩
          if (Math.hypot(next.x - basePos.x, next.z - basePos.z) > MAX_TREE_RADIUS) continue;
          const key = next.toString();
          if (visited.has(key)) continue;
          const nb = bot.blockAt(next);
          if (nb?.name === logName) {
            visited.add(key);
            queue.push(next);
          }
        }
      }
    }
  }
  return result;
}

function hasNearbyBuildingBlock(bot, basePos) {
  for (let dy = 0; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const name = bot.blockAt(basePos.offset(dx, dy, dz))?.name;
        if (name && (BUILDING_BLOCKS.has(name) || name.endsWith('_planks'))) return true;
      }
    }
  }
  return false;
}

/** 砍掉当前站在原地臂长范围内所有剩余原木（先清挡视线的天然树叶） */
async function digAllReachableLogs(ctx, remaining, logName, clearLeaves) {
  const { bot, signal } = ctx;
  let logsBroken = 0;
  let leavesBroken = 0;

  let progress = true;
  while (progress && remaining.size > 0) {
    throwIfAborted(signal);
    progress = false;

    const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
    // 按高度从低到高、距离从近到远排序
    const candidates = [...remaining.values()]
      .map((pos) => ({ pos, dist: eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) }))
      .filter((item) => item.dist <= REACH)
      .sort((a, b) => a.pos.y - b.pos.y || a.dist - b.dist);

    for (const { pos } of candidates) {
      throwIfAborted(signal);
      const block = bot.blockAt(pos);
      if (!block || block.name !== logName) {
        remaining.delete(pos.toString());
        continue;
      }

      // 视线被天然树叶挡住时，先打掉挡路树叶
      if (clearLeaves) {
        leavesBroken += await clearBlockingLeaves(ctx, pos);
      }

      const fresh = bot.blockAt(pos);
      if (!fresh || fresh.name !== logName) {
        remaining.delete(pos.toString());
        continue;
      }

      try {
        await equipBestToolFor(bot, fresh);
        await digBlockSafe(bot, fresh, signal);
        remaining.delete(pos.toString());
        logsBroken += 1;
        progress = true;
      } catch (err) {
        if (err.name === 'AbortError' || signal.aborted) throw err;
        // 单块原木偶发 Digging aborted 时先跳过，等下一轮或换高度再砍
      }
    }
  }

  return { logsBroken, leavesBroken };
}

/** 检查眼睛到目标原木的连线上有没有挡路的天然树叶，有就最多清掉 3 块 */
async function clearBlockingLeaves(ctx, targetPos) {
  const { bot, signal } = ctx;
  let cleared = 0;
  for (let i = 0; i < 3; i++) {
    const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
    const center = targetPos.offset(0.5, 0.5, 0.5);
    const dir = center.minus(eye);
    const dist = dir.norm();
    if (dist < 0.2) break;
    const hit = bot.world.raycast(eye, dir.normalize(), dist);
    if (!hit || hit.position.equals(targetPos)) break;
    if (!isNaturalLeaf(hit)) break;
    try {
      await digBlockSafe(bot, hit, signal);
      cleared += 1;
    } catch (err) {
      if (err.name === 'AbortError' || signal.aborted) throw err;
      break;
    }
  }
  return cleared;
}

/** 走到刚刚砍空的树根格 (basePos) 上站稳，准备垂直垫高 */
async function stepOntoBase(ctx, basePos) {
  const { bot, signal } = ctx;
  const atBase = bot.blockAt(basePos);
  if (atBase && atBase.boundingBox !== 'empty') return false;
  try {
    await goTo(bot, new goals.GoalBlock(basePos.x, basePos.y, basePos.z), { signal, timeoutMs: 8000 });
    bot.pathfinder.setGoal(null);
    bot.clearControlStates();
    return true;
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return false;
  }
}

/** 垫高 1 格前检查头顶 y+2（以及顺手清 y+1 残叶）：原木先砍、天然树叶先打掉、其他实心方块则停止 */
async function clearHeadroomForJump(ctx, remaining, logName) {
  const { bot, signal } = ctx;
  const feet = bot.entity.position.floored();
  let logsBroken = 0;
  let leavesBroken = 0;

  for (const dy of [1, 2]) {
    const abovePos = feet.offset(0, dy, 0);
    const block = bot.blockAt(abovePos);
    if (!block || block.boundingBox === 'empty') continue;

    if (block.name === logName || isNaturalLog(block.name)) {
      await equipBestToolFor(bot, block);
      await digBlockSafe(bot, block, signal);
      remaining.delete(abovePos.toString());
      logsBroken += 1;
    } else if (isNaturalLeaf(block)) {
      await digBlockSafe(bot, block, signal);
      leavesBroken += 1;
    } else {
      return { clear: false, blocker: block.name, logsBroken, leavesBroken };
    }
  }
  return { clear: true, blocker: null, logsBroken, leavesBroken };
}

/** 原地起跳并在脚下垫 1 块方块，成功返回放置坐标，失败返回 null */
async function pillarUpOne(ctx, scaffoldItem) {
  const { bot, signal } = ctx;
  const startFeet = bot.entity.position.floored();
  const belowBlock = bot.blockAt(startFeet.offset(0, -1, 0));
  if (!belowBlock || belowBlock.boundingBox !== 'block') return null;

  await bot.equip(scaffoldItem, 'hand');
  await bot.lookAt(startFeet.offset(0.5, 0, 0.5), true);
  await sleep(60, signal);

  bot.setControlState('jump', true);
  const deadline = Date.now() + 900;
  let placed = false;
  try {
    while (Date.now() < deadline) {
      throwIfAborted(signal);
      if (bot.entity.position.y >= startFeet.y + 1.05) {
        try {
          await bot.placeBlock(belowBlock, new Vec3(0, 1, 0));
          placed = true;
        } catch {
          // 偶发时机偏差重试
        }
        break;
      }
      await sleep(35, signal);
    }
  } finally {
    bot.setControlState('jump', false);
  }

  await sleep(160, signal);
  const check = bot.blockAt(startFeet);
  if (placed || (check && check.boundingBox === 'block')) {
    return startFeet.clone();
  }
  return null;
}

/** 倒序拆除自己搭的每一块垫脚方块并收回（不依赖 signal，确保叫停/异常时也尽量收拾干净） */
async function tearDownScaffold(ctx, placedStack) {
  const { bot } = ctx;
  bot.pathfinder.setGoal(null);
  bot.clearControlStates();

  let removed = 0;
  while (placedStack.length > 0 && bot.health > 0) {
    const pos = placedStack.pop();
    const block = bot.blockAt(pos);
    if (!block || block.boundingBox === 'empty') continue;
    // 只拆自己垫脚用的方块类型，绝不误挖天然地形
    if (!SCAFFOLD_ITEMS.includes(block.name)) continue;

    try {
      await equipBestToolFor(bot, block);
      await bot.lookAt(pos.offset(0.5, 1, 0.5), true);
      await digWithTimeout(bot, block, Math.max(bot.digTime(block) + 4000, 8000));
      removed += 1;
      // 等落下一格站稳并顺手吸走掉落物
      await new Promise((r) => setTimeout(r, 260));
    } catch (err) {
      ctx.log(`拆回垫脚方块 ${formatPosition(pos)} 时出错：${err.message}`);
    }
  }
  return removed;
}

/** 清理手臂范围内够得着的本树天然树叶（只打 persistent=false 的天然树叶） */
async function clearNearbyNaturalLeaves(ctx, treeBasePos, maxLeaves = 20) {
  const { bot, signal } = ctx;
  const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
  const leafIds = Object.values(bot.registry.blocksByName)
    .filter((b) => b.name.endsWith('_leaves'))
    .map((b) => b.id);
  if (leafIds.length === 0) return 0;

  const positions = bot.findBlocks({ matching: leafIds, maxDistance: 5, count: 64 });
  const targets = positions
    .map((p) => bot.blockAt(p))
    .filter(
      (b) =>
        isNaturalLeaf(b) &&
        Math.hypot(b.position.x - treeBasePos.x, b.position.z - treeBasePos.z) <= MAX_TREE_RADIUS &&
        eye.distanceTo(b.position.offset(0.5, 0.5, 0.5)) <= REACH,
    )
    .sort((a, b) => a.position.distanceTo(eye) - b.position.distanceTo(eye))
    .slice(0, maxLeaves);

  let broken = 0;
  for (const leaf of targets) {
    throwIfAborted(signal);
    const cur = bot.blockAt(leaf.position);
    if (!isNaturalLeaf(cur)) continue;
    try {
      await digBlockSafe(bot, cur, signal);
      broken += 1;
    } catch (err) {
      if (err.name === 'AbortError' || signal.aborted) throw err;
    }
  }
  return broken;
}

/** 尝试在树根位置原地补种同种树苗 */
async function tryReplantSapling(ctx, basePos, saplingName) {
  const { bot, signal } = ctx;
  const sapling = bot.inventory.items().find((i) => i.name === saplingName) ??
    bot.inventory.items().find((i) => i.name.endsWith('_sapling'));
  if (!sapling) return false;

  const atBase = bot.blockAt(basePos);
  const soil = bot.blockAt(basePos.offset(0, -1, 0));
  if (!atBase || atBase.boundingBox !== 'empty' || !soil || !VALID_SOIL.has(soil.name)) return false;

  try {
    // 别站在树根格正上方，退开 1~2 格再种
    if (bot.entity.position.distanceTo(basePos.offset(0.5, 0, 0.5)) < 1.2) {
      await goTo(bot, new goals.GoalNear(basePos.x + 2, basePos.y, basePos.z, 1), { signal, timeoutMs: 6000 }).catch(() => {});
    }
    await bot.equip(sapling, 'hand');
    await bot.lookAt(soil.position.offset(0.5, 1, 0.5), true);
    await sleep(100, signal);
    await bot.placeBlock(soil, new Vec3(0, 1, 0));
    ctx.log(`已在 ${formatPosition(basePos)} 补种 ${sapling.name}`);
    return true;
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    return false;
  }
}

function findScaffoldItem(bot) {
  for (const name of SCAFFOLD_ITEMS) {
    if (countItem(bot, name) > 0) {
      return bot.inventory.items().find((i) => i.name === name);
    }
  }
  return null;
}

async function equipBestToolFor(bot, block) {
  const tool = bot.pathfinder.bestHarvestTool(block);
  if (tool && bot.heldItem?.name !== tool.name) {
    await bot.equip(tool, 'hand').catch(() => {});
  }
}

async function digBlockSafe(bot, block, signal) {
  const onAbort = () => bot.stopDigging();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await digWithTimeout(bot, block, Math.max(bot.digTime(block) + 5000, 10000));
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  throwIfAborted(signal);
}
