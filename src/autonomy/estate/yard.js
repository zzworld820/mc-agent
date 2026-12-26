// EstateManager：庄园布局规划器（支持选址降级、近水黄金缓冲与背水扩展跑道检查）与
// 可扩展安全大院子围栏（严格执行“先围新外框验收闭合，再拆旧内墙回收复用”）。
import { Vec3 } from 'vec3';
import { digWithTimeout, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { getActiveV2 } from '../../v2/scheduler.js';
import { listBuildings, upsertBuildingRecord } from '../../v2/estateState.js';
import { computeWorldId } from '../../v2/worldState.js';
import { loadHome } from '../homeStore.js';
import { air, hazard, key, solid } from '../mining/survey.js';
import { plant, terrainBlock, tree } from '../terrain/manager.js';
import { placeBlockWithState } from '../building/statePlacer.js';
import { planFarmGeometry, planGranaryGeometry } from '../farm/blueprint.js';
import { describeSite } from '../terrain/blueprintSite.js';
import { loadBlueprint } from '../blueprints.js';

function boxesOverlapXZ(a, b, gap = 0) {
  return !(
    a.max.x + gap < b.min.x ||
    a.min.x - gap > b.max.x ||
    a.max.z + gap < b.min.z ||
    a.min.z - gap > b.max.z
  );
}

const SURFACE_FIXTURE_RE = /(_fence|_fence_gate|_wall|_sign|torch|lantern|_carpet|_pressure_plate)$/;

/** 扫描单列真实去树/去围栏火把地面高度与顶层地面方块（未加载返回 null） */
export function findGroundColumn(bot, x, z, refY = 64) {
  const startY = Math.min((bot.game?.minY ?? -64) + (bot.game?.height ?? 384) - 2, refY + 20);
  const minY = Math.max(bot.game?.minY ?? -64, refY - 20);
  for (let y = startY; y >= minY; y--) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (!b) return null;
    if (air(b) || b.name === 'void_air' || plant(b.name) || tree(b.name) || SURFACE_FIXTURE_RE.test(b.name)) continue;
    return { y, block: b };
  }
  return null;
}

/** 检查矩形地块是否平坦安全、不撞已有建筑、无水/岩浆/人工保护方块 */
export function evaluatePlot(bot, rect, occupiedBoxes, { refY = 64, maxHeightDiff = 3, walkwayGap = 3 } = {}) {
  for (const occ of occupiedBoxes) {
    if (boxesOverlapXZ(rect, occ, walkwayGap)) {
      return { ok: false, reason: 'BUILDING_COLLISION', conflictWith: occ.name ?? 'existing_building' };
    }
  }
  let minY = Infinity;
  let maxY = -Infinity;
  const heights = [];
  let trees = 0;

  for (let z = rect.min.z; z <= rect.max.z; z++) {
    for (let x = rect.min.x; x <= rect.max.x; x++) {
      const col = findGroundColumn(bot, x, z, refY);
      if (!col) return { ok: false, reason: 'UNLOADED', at: { x, z } };
      const h = hazard(col.block);
      if (h) return { ok: false, reason: h, at: { x, y: col.y, z } };
      if (!terrainBlock(col.block)) {
        return { ok: false, reason: 'ARTIFICIAL_BLOCK', block: col.block.name, at: { x, y: col.y, z } };
      }
      if (bot.blockAt(new Vec3(x, col.y + 1, z))?.name?.endsWith('_log')) trees++;
      minY = Math.min(minY, col.y);
      maxY = Math.max(maxY, col.y);
      heights.push(col.y);
    }
  }

  if (maxY - minY > maxHeightDiff) {
    return { ok: false, reason: 'TOO_STEEP', heightDiff: maxY - minY };
  }

  // 取众数高度作为整平基准地面 floorY，施工原点 origin.y = floorY + 1
  const freq = new Map();
  for (const h of heights) freq.set(h, (freq.get(h) ?? 0) + 1);
  let floorY = heights[0];
  let bestCount = 0;
  for (const [h, c] of freq) {
    if (c > bestCount) { bestCount = c; floorY = h; }
  }
  let dig = 0;
  let fill = 0;
  for (const h of heights) {
    if (h > floorY) dig += h - floorY;
    else if (h < floorY) fill += floorY - h;
  }

  return { ok: true, floorY, originY: floorY + 1, heightDiff: maxY - minY, dig, fill, trees };
}

/** 探测农场沿扩展方向（+X 旋转后方向）还能安全扩展几个 9×9 模块（背水扩展跑道检查） */
export function measureExpansionRunway(bot, farmPlan, occupiedBoxes, { maxExtraBays = 2 } = {}) {
  let extra = 0;
  const dir = farmPlan.expandDir;
  const baseMin = farmPlan.outerBounds.min;
  const baseMax = farmPlan.outerBounds.max;

  for (let step = 1; step <= maxExtraBays; step++) {
    const shiftX = dir.x * 9 * step;
    const shiftZ = dir.z * 9 * step;
    const probeRect = {
      min: {
        x: Math.min(baseMin.x + shiftX, baseMax.x + shiftX),
        z: Math.min(baseMin.z + shiftZ, baseMax.z + shiftZ),
      },
      max: {
        x: Math.max(baseMin.x + shiftX, baseMax.x + shiftX),
        z: Math.max(baseMin.z + shiftZ, baseMax.z + shiftZ),
      },
    };
    // 只测新增出来的那一截跑道区
    const check = evaluatePlot(bot, probeRect, occupiedBoxes, {
      refY: farmPlan.origin.y - 1,
      maxHeightDiff: 4,
      walkwayGap: 2,
    });
    if (!check.ok) break;
    extra = step;
  }
  return extra;
}

/** 搜索附近最近天然水源距离（用于评估 12~25 格近水黄金缓冲区） */
export function nearestWaterDistance(bot, center, radius = 36) {
  const waterId = bot.registry?.blocksByName?.water?.id;
  if (waterId == null || typeof bot.findBlocks !== 'function') return null;
  const found = bot.findBlocks({ point: center, matching: waterId, maxDistance: radius, count: 8 });
  if (!found?.length) return null;
  let best = Infinity;
  for (const p of found) {
    const d = Math.hypot(p.x - center.x, p.z - center.z);
    if (d < best) best = d;
  }
  return Math.round(best);
}

/** 收集当前世界已登记的全部永久建筑包围盒（防止新建筑踩旧屋/旧农田/粮仓） */
export function collectOccupiedBuildingBoxes(bot, { db = null, worldId = null, home = null, excludeTypes = ['yard'] } = {}) {
  const boxes = [];
  const activeHome = home ?? loadHome(bot);
  if (activeHome?.origin && activeHome?.footprint) {
    boxes.push({
      name: activeHome.name ?? '主安全屋',
      type: 'shelter',
      min: { x: activeHome.origin.x, y: activeHome.origin.y, z: activeHome.origin.z },
      max: {
        x: activeHome.origin.x + activeHome.footprint.width - 1,
        y: activeHome.origin.y + (activeHome.footprint.height ?? 3) - 1,
        z: activeHome.origin.z + activeHome.footprint.depth - 1,
      },
    });
  }
  if (activeHome?.granary?.outerBounds && !excludeTypes.includes('granary')) {
    boxes.push({
      name: '庄园粮仓',
      type: 'granary',
      min: activeHome.granary.outerBounds.min,
      max: activeHome.granary.outerBounds.max,
    });
  }
  const v2 = getActiveV2();
  const conn = db ?? v2?.db ?? null;
  const wId = worldId ?? v2?.worldId ?? computeWorldId({ dimension: bot?.game?.dimension });
  if (conn) {
    for (const b of listBuildings(conn, wId)) {
      if (excludeTypes.includes(b.type) || !b.bounds?.min || !b.bounds?.max) continue;
      const dup = boxes.some((x) => x.min.x === b.bounds.min.x && x.min.z === b.bounds.min.z && x.max.x === b.bounds.max.x);
      if (!dup) {
        boxes.push({ name: b.name, type: b.type, id: b.id, min: b.bounds.min, max: b.bounds.max });
      }
    }
  }
  return boxes;
}

/** 计算包住所有院内建筑的安全庄园大院包围盒 yardBounds（外扩 margin 格通道） */
export function computeYardBounds(buildingBoxes, { margin = 3 } = {}) {
  const valid = buildingBoxes.filter((b) => b.type !== 'yard' && b.min && b.max);
  if (!valid.length) return null;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const b of valid) {
    minX = Math.min(minX, b.min.x);
    minY = Math.min(minY, b.min.y);
    minZ = Math.min(minZ, b.min.z);
    maxX = Math.max(maxX, b.max.x);
    maxY = Math.max(maxY, b.max.y);
    maxZ = Math.max(maxZ, b.max.z);
  }
  return {
    min: { x: minX - margin, y: minY, z: minZ - margin },
    max: { x: maxX + margin, y: maxY + 2, z: maxZ + margin },
    width: (maxX - minX + 1) + margin * 2,
    depth: (maxZ - minZ + 1) + margin * 2,
    margin,
  };
}

/**
 * 只读规划庄园新建筑（农场+粮仓，或第二套住宅）：
 * 支持 Codex 评审建议的三级选址降级：
 * 1) 优先双水源 + 4 朝向 + 18 格扩展跑道 + 12~25 格近水缓冲；
 * 2) 放宽扩展跑道与近水距离偏好（如实记录 maxExpandableBays）；
 * 3) 若仍无解则降级尝试单水源 80 格（若 strictBays=true 则不擅自施工，返回需确认降级）。
 */
export function planEstateLayout(bot, {
  home = loadHome(bot),
  target = 'farm_and_granary',
  bays = 2,
  strictBays = false,
  granaryChests = 2,
  blueprintId = 'homestead_wheatwind',
  preferRotation = null,
  radius = 40,
  yardMargin = 3,
} = {}) {
  const anchor = home?.origin
    ? new Vec3(home.origin.x, home.origin.y, home.origin.z)
    : bot.entity.position.floored();
  const occupied = collectOccupiedBuildingBoxes(bot, { home });
  const rotations = preferRotation != null ? [preferRotation] : [0, 90, 180, 270];

  if (target === 'building') {
    const bp = loadBlueprint(blueprintId);
    let best = null;
    const rejections = {};
    for (let dist = 5; dist <= radius; dist += 2) {
      for (let dz = -dist; dz <= dist; dz += 2) {
        for (let dx = -dist; dx <= dist; dx += 2) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) < dist - 1) continue;
          for (const rotDeg of rotations) {
            const site = describeSite(bp, rotDeg);
            const ox = anchor.x + dx;
            const oz = anchor.z + dz;
            const rect = {
              min: { x: ox + site.offsets.minX, z: oz + site.offsets.minZ },
              max: { x: ox + site.offsets.maxX, z: oz + site.offsets.maxZ },
            };
            const evalRes = evaluatePlot(bot, rect, occupied, { refY: anchor.y - 1, maxHeightDiff: 3, walkwayGap: 3 });
            if (!evalRes.ok) {
              rejections[evalRes.reason] = (rejections[evalRes.reason] ?? 0) + 1;
              continue;
            }
            const score = dist * 2 + evalRes.dig + evalRes.fill + evalRes.trees * 2;
            if (!best || score < best.score) {
              best = {
                score,
                origin: { x: ox, y: evalRes.originY, z: oz },
                rotation: rotDeg,
                footprint: site.house,
                site: site.site,
                earthwork: { dig: evalRes.dig, fill: evalRes.fill, trees: evalRes.trees },
              };
            }
          }
        }
      }
      if (best) break;
    }
    if (!best) {
      return { ok: false, reason: 'NO_ESTATE_SITE', target, rejections };
    }
    const newBox = {
      name: bp.name ?? blueprintId,
      type: 'house',
      min: { x: best.origin.x, y: best.origin.y, z: best.origin.z },
      max: {
        x: best.origin.x + best.footprint.width - 1,
        y: best.origin.y + bp.size?.height - 1 || best.origin.y + 12,
        z: best.origin.z + best.footprint.depth - 1,
      },
    };
    return {
      ok: true,
      target,
      blueprintId,
      buildingPlan: best,
      yardBounds: computeYardBounds([...occupied, newBox], { margin: yardMargin }),
      occupiedCount: occupied.length,
    };
  }

  // 规划农场 + 紧邻粮仓组合
  const bayTrials = bays >= 2 ? [bays, 1] : [1];
  const rejections = {};

  for (const tryBays of bayTrials) {
    const candidates = [];
    for (let dist = 5; dist <= radius; dist += 3) {
      for (let dz = -dist; dz <= dist; dz += 3) {
        for (let dx = -dist; dx <= dist; dx += 3) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) < dist - 2) continue;
          for (const rotDeg of rotations) {
            const ox = anchor.x + dx;
            const oz = anchor.z + dz;
            const farmTmp = planFarmGeometry({ x: ox, y: anchor.y, z: oz }, { bays: tryBays, rotation: rotDeg });
            const farmRect = { min: farmTmp.outerBounds.min, max: farmTmp.outerBounds.max };
            const farmEval = evaluatePlot(bot, farmRect, occupied, { refY: anchor.y - 1, maxHeightDiff: 3, walkwayGap: 3 });
            if (!farmEval.ok) {
              rejections[farmEval.reason] = (rejections[farmEval.reason] ?? 0) + 1;
              continue;
            }
            const farmPlan = planFarmGeometry({ x: ox, y: farmEval.originY, z: oz }, { bays: tryBays, rotation: rotDeg });
            const extraRunwayBays = measureExpansionRunway(bot, farmPlan, occupied, { maxExtraBays: 2 });

            // 在麦田门侧或西侧（避开东向扩展跑道！）紧邻摆放粮仓（留 2~3 格通道）
            const granaryOffsets = [
              [-9, 0],
              [0, farmPlan.footprint.depth + 3],
              [0, -(5 + 3)],
            ];
            let granaryMatch = null;
            const occWithFarm = [...occupied, { name: '候选麦田', type: 'farm', min: farmPlan.outerBounds.min, max: farmPlan.outerBounds.max }];
            for (const [gxOff, gzOff] of granaryOffsets) {
              const gTmp = planGranaryGeometry({ x: ox + gxOff, y: farmEval.originY, z: oz + gzOff }, {
                doubleChests: granaryChests,
                rotation: rotDeg,
              });
              // 确保粮仓不挡住麦田东向扩展跑道
              const runwayProbe = measureExpansionRunway(bot, farmPlan, [...occWithFarm, { name: '候选粮仓', type: 'granary', min: gTmp.outerBounds.min, max: gTmp.outerBounds.max }], { maxExtraBays: 1 });
              if (extraRunwayBays > 0 && runwayProbe === 0) continue;

              const gEval = evaluatePlot(bot, { min: gTmp.outerBounds.min, max: gTmp.outerBounds.max }, occWithFarm, {
                refY: farmEval.floorY,
                maxHeightDiff: 2,
                walkwayGap: 2,
              });
              if (gEval.ok) {
                granaryMatch = {
                  plan: planGranaryGeometry({ x: ox + gxOff, y: gEval.originY, z: oz + gzOff }, {
                    doubleChests: granaryChests,
                    rotation: rotDeg,
                  }),
                  eval: gEval,
                };
                break;
              }
            }
            if (!granaryMatch) {
              rejections.NO_GRANARY_SLOT = (rejections.NO_GRANARY_SLOT ?? 0) + 1;
              continue;
            }

            const centerPoint = new Vec3(
              Math.round((farmPlan.outerBounds.min.x + farmPlan.outerBounds.max.x) / 2),
              farmEval.originY,
              Math.round((farmPlan.outerBounds.min.z + farmPlan.outerBounds.max.z) / 2),
            );
            const waterDist = nearestWaterDistance(bot, centerPoint, 36);
            // 黄金水距 12~25 格加分；紧贴水域 (<6 格) 扣分；有背水扩展跑道大幅加分
            const waterPenalty = waterDist == null ? 8 : (waterDist >= 12 && waterDist <= 25 ? 0 : waterDist < 6 ? 18 : 6);
            const runwayBonus = extraRunwayBays * 15;
            const earthCost = farmEval.dig + farmEval.fill + granaryMatch.eval.dig + granaryMatch.eval.fill;
            const score = dist * 1.5 + earthCost + waterPenalty - runwayBonus;

            candidates.push({
              score,
              degraded: tryBays < bays,
              requestedBays: bays,
              selectedBays: tryBays,
              maxExpandableBays: tryBays + extraRunwayBays,
              waterDistance: waterDist,
              farmPlan,
              farmEarthwork: farmEval,
              granaryPlan: granaryMatch.plan,
              granaryEarthwork: granaryMatch.eval,
            });
          }
        }
      }
      if (candidates.length > 0 && candidates.some((c) => c.maxExpandableBays > tryBays)) break;
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => a.score - b.score);
      const winner = candidates[0];
      if (winner.degraded && strictBays) {
        return {
          ok: false,
          reason: 'NEED_DEGRADE_CONFIRM',
          message: `周围地形暂放不下 ${bays} 水源（${bays * 80} 格）麦田，但可先建 1 水源（80 格）并配齐石顶粮仓，是否同意降级开工？`,
          fallbackCandidate: winner,
        };
      }
      const yardBounds = computeYardBounds([
        ...occupied,
        { name: '小麦农场', type: 'farm', min: winner.farmPlan.outerBounds.min, max: winner.farmPlan.outerBounds.max },
        { name: '庄园粮仓', type: 'granary', min: winner.granaryPlan.outerBounds.min, max: winner.granaryPlan.outerBounds.max },
      ], { margin: yardMargin });

      return {
        ok: true,
        target,
        degraded: winner.degraded,
        selectedBays: winner.selectedBays,
        capacity: winner.selectedBays * 80,
        maxExpandableBays: winner.maxExpandableBays,
        waterDistance: winner.waterDistance,
        farmPlan: winner.farmPlan,
        granaryPlan: winner.granaryPlan,
        earthwork: {
          dig: winner.farmEarthwork.dig + winner.granaryEarthwork.dig,
          fill: winner.farmEarthwork.fill + winner.granaryEarthwork.fill,
        },
        yardBounds,
      };
    }
  }

  return { ok: false, reason: 'NO_FARM_SITE', rejections };
}

/** 计算庄园外围栏的一圈坐标（含南门、指示牌、防刷怪火把、以及坡地高差防跳双层栅栏） */
export function planYardPerimeter(bot, yardBounds, { fenceBlock = 'oak_fence', gateBlock = 'oak_fence_gate', refY = 64 } = {}) {
  const { min, max } = yardBounds;
  const gateX = Math.floor((min.x + max.x) / 2);
  const gateZ = max.z;

  const ring = [];
  for (let x = min.x; x <= max.x; x++) ring.push({ x, z: min.z });
  for (let z = min.z + 1; z <= max.z; z++) ring.push({ x: max.x, z });
  for (let x = max.x - 1; x >= min.x; x--) ring.push({ x, z: max.z });
  for (let z = max.z - 1; z >= min.z + 1; z--) ring.push({ x: min.x, z });

  const posts = [];
  for (let i = 0; i < ring.length; i++) {
    const { x, z } = ring[i];
    const col = findGroundColumn(bot, x, z, refY);
    const groundY = col ? col.y : min.y - 1;
    const postY = groundY + 1;
    const isGate = x === gateX && z === gateZ;
    const isSign = x === gateX + 1 && z === gateZ;
    const placeTorch = !isGate && (i % 5 === 0);
    posts.push({ x, z, groundY, postY, isGate, isSign, placeTorch });
  }

  // 坡地接缝防跳检查：若相邻一格地面更高，低处必须补第 2 层栅栏防止怪物借坡跳进院子
  for (let i = 0; i < posts.length; i++) {
    const prev = posts[(i - 1 + posts.length) % posts.length];
    const next = posts[(i + 1) % posts.length];
    const maxNeighborY = Math.max(prev.postY, next.postY);
    posts[i].extraHeight = !posts[i].isGate && maxNeighborY > posts[i].postY ? (maxNeighborY - posts[i].postY) : 0;
  }

  return {
    bounds: yardBounds,
    fenceBlock,
    gateBlock,
    gatePos: new Vec3(gateX, posts.find((p) => p.isGate)?.postY ?? min.y, gateZ),
    posts,
  };
}

/** 核查一圈庄园新外围栏是否已经 100% 闭合（无缺口才允许拆旧内墙） */
export function verifyYardClosure(bot, yardPerimeter) {
  const missing = [];
  for (const p of yardPerimeter.posts) {
    const pos = new Vec3(p.x, p.postY, p.z);
    const b = bot.blockAt(pos);
    if (!b) return { closed: false, unloaded: true, missing: [pos] };
    const ok = p.isGate
      ? b.name.endsWith('_fence_gate')
      : (b.name.endsWith('_fence') || b.name.endsWith('_wall'));
    if (!ok) missing.push(pos);
  }
  return { closed: missing.length === 0, unloaded: false, missing };
}

/**
 * 建造或增量外扩安全大院子围栏：
 * 严格遵循“先围新外框并核验 100% 闭合 → 再拆夹在院子中间的旧内边围栏回收复用”，全程院子绝不敞口！
 */
export async function buildOrExpandYard(ctx, {
  home = loadHome(ctx.bot),
  yardBounds = null,
  fenceBlock = 'oak_fence',
  gateBlock = 'oak_fence_gate',
  dryRun = false,
} = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const v2 = getActiveV2();
  const conn = v2?.db ?? null;
  const worldId = v2?.worldId ?? computeWorldId({ dimension: bot.game?.dimension });

  const occupied = collectOccupiedBuildingBoxes(bot, { db: conn, worldId, home, excludeTypes: ['yard'] });
  const targetBounds = yardBounds ?? computeYardBounds(occupied, { margin: 3 });
  if (!targetBounds) fail('NO_HOME', '尚未登记任何基地建筑，无法规划庄园围栏');

  const existingYards = conn ? listBuildings(conn, worldId, { type: 'yard' }) : [];
  const oldYard = existingYards[0] ?? null;
  const perimeter = planYardPerimeter(bot, targetBounds, { fenceBlock, gateBlock, refY: home?.origin?.y ?? 64 });

  if (dryRun) {
    const check = verifyYardClosure(bot, perimeter);
    return {
      dryRun: true,
      yardBounds: targetBounds,
      totalPosts: perimeter.posts.length,
      missingPosts: check.missing.length,
      hasOldYardToExpand: Boolean(oldYard),
    };
  }

  // 第一步：先把新外框全部围合封死（绝不先拆旧墙！）
  let placed = 0;
  const newOuterKeys = new Set();
  for (const p of perimeter.posts) {
    throwIfAborted(signal);
    const pos = new Vec3(p.x, p.postY, p.z);
    newOuterKeys.add(key(pos));

    // 确保围栏脚下有实心支撑
    const floorPos = new Vec3(p.x, p.groundY, p.z);
    if (air(bot.blockAt(floorPos))) {
      await placeBlockWithState(ctx, floorPos, { block: 'dirt' });
    }

    const curAtPos = bot.blockAt(pos);
    const isOldYardPiece = Boolean(
      curAtPos && (curAtPos.name.endsWith('_fence') || curAtPos.name.endsWith('_fence_gate') || curAtPos.name.includes('sign')),
    );

    if (p.isGate) {
      const r = await placeBlockWithState(ctx, pos, { block: gateBlock, state: { facing: 'south', open: false } }, { allowConflictBreak: isOldYardPiece });
      if (r.ok && !r.alreadyPlaced) placed++;
    } else {
      const r = await placeBlockWithState(ctx, pos, { block: fenceBlock }, { allowConflictBreak: isOldYardPiece });
      if (r.ok && !r.alreadyPlaced) placed++;
      for (let h = 1; h <= p.extraHeight; h++) {
        const upPos = pos.offset(0, h, 0);
        newOuterKeys.add(key(upPos));
        await placeBlockWithState(ctx, upPos, { block: fenceBlock });
      }
      if (p.placeTorch) {
        const torchPos = pos.offset(0, p.extraHeight + 1, 0);
        newOuterKeys.add(key(torchPos));
        await placeBlockWithState(ctx, torchPos, { block: 'torch' });
      }
      if (p.isSign) {
        const signPos = pos.offset(0, 0, 1);
        newOuterKeys.add(key(signPos));
        await placeBlockWithState(ctx, signPos, { block: 'oak_sign' }, { signText: `安全庄园\n${targetBounds.width}x${targetBounds.depth}` });
      }
    }
  }

  // 第二步：强制核实新外围栏 100% 闭合，未闭合前严禁拆旧内墙！
  const closure = verifyYardClosure(bot, perimeter);
  if (!closure.closed) {
    fail('YARD_NOT_CLOSED', `庄园新外围栏尚有 ${closure.missing.length} 处未闭合，已中止拆旧内墙以确保安全`);
  }

  // 第三步：新外围栏已闭合！安全拆除夹在院内且不属于任何建筑本体的旧院墙并回收
  let removedInner = 0;
  const oldPosts = oldYard?.meta?.postPositions ?? [];
  const protectedInner = collectOccupiedBuildingBoxes(bot, { db: conn, worldId, home, excludeTypes: ['yard'] });
  const inProtectedBuilding = (pos) => protectedInner.some((b) =>
    pos.x >= b.min.x && pos.x <= b.max.x && pos.z >= b.min.z && pos.z <= b.max.z,
  );

  for (const raw of oldPosts) {
    throwIfAborted(signal);
    const oldPos = new Vec3(raw.x, raw.y, raw.z);
    if (newOuterKeys.has(key(oldPos))) continue;
    const strictlyInsideNew =
      oldPos.x > targetBounds.min.x && oldPos.x < targetBounds.max.x &&
      oldPos.z > targetBounds.min.z && oldPos.z < targetBounds.max.z;
    if (!strictlyInsideNew || inProtectedBuilding(oldPos)) continue;

    // 先拆顶上火把再拆栅栏
    const above = bot.blockAt(oldPos.offset(0, 1, 0));
    if (above?.name === 'torch') {
      await digWithTimeout(bot, above, 6000).catch(() => {});
    }
    const cur = bot.blockAt(oldPos);
    if (cur && (cur.name.endsWith('_fence') || cur.name.endsWith('_fence_gate') || cur.name.includes('sign'))) {
      await digWithTimeout(bot, cur, 8000).catch(() => {});
      removedInner++;
    }
    await (ctx.wait ?? sleep)(20);
  }

  if (conn) {
    upsertBuildingRecord(conn, worldId, {
      buildingKey: oldYard?.buildingKey ?? `yard:${worldId}`,
      type: 'yard',
      name: '安全庄园外围栏',
      roles: ['yard'],
      origin: targetBounds.min,
      rotation: 0,
      bounds: { min: targetBounds.min, max: targetBounds.max },
      entrances: [{ type: 'main', pos: perimeter.gatePos }],
      phase: 'completed',
      status: 'completed',
      verified: true,
      confidence: 'verified',
      meta: {
        width: targetBounds.width,
        depth: targetBounds.depth,
        postPositions: perimeter.posts.map((p) => ({ x: p.x, y: p.postY, z: p.z })),
      },
    });
  }

  return {
    yardBounds: targetBounds,
    placed,
    removedInner,
    closed: true,
    gatePos: perimeter.gatePos,
  };
}
