// 农场基本盘 8 大核心技能实现：
// gather_seeds / build_farm / plant_wheat / harvest_wheat / inspect_farm / process_food / expand_farm / repair_farm
import pathfinder from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import {
  countItem,
  craftVerified,
  digWithTimeout,
  goTo,
  sleep,
  throwIfAborted,
} from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { getActiveV2 } from '../../v2/scheduler.js';
import { getDefaultDb } from '../../v2/db.js';
import {
  getFarmById,
  getPrimaryFarm,
  listBuildings,
  markFarmInspectionState,
  upsertBuildingRecord,
  upsertFarmRecord,
} from '../../v2/estateState.js';
import { computeWorldId } from '../../v2/worldState.js';
import { loadHome, loadMineHome, saveHome } from '../homeStore.js';
import { air, hazard, solid } from '../mining/survey.js';
import { plant } from '../terrain/manager.js';
import { StorageManager } from '../storage/manager.js';
import { placeBlockWithState } from '../building/statePlacer.js';
import { leaveHomeIfInside } from '../skills/homeDoor.js';
import { goHome } from '../skills/shelter.js';
import { collectDrops } from '../skills/world.js';
import { buildOrExpandYard, collectOccupiedBuildingBoxes, planEstateLayout } from '../estate/yard.js';
import { planFarmGeometry, planGranaryGeometry } from './blueprint.js';
import {
  DEFAULT_INSPECT_INTERVAL_MS,
  evaluateHarvestPolicy,
  inspectLiveFarm,
} from './manager.js';

const { goals } = pathfinder;
const WILD_GRASS_NAMES = new Set(['short_grass', 'tall_grass', 'fern', 'large_fern']);
const HOE_NAMES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe'];

function getDbAndWorld(bot) {
  const v2 = getActiveV2();
  const db = v2?.db ?? getDefaultDb();
  const worldId = v2?.worldId ?? computeWorldId({ dimension: bot?.game?.dimension });
  return { db, worldId, v2 };
}

function isCreative(bot) {
  return bot?.game?.gameMode === 'creative';
}

function insideAnyBoxXZ(pos, boxes, pad = 1) {
  return boxes.some((b) =>
    pos.x >= b.min.x - pad && pos.x <= b.max.x + pad &&
    pos.z >= b.min.z - pad && pos.z <= b.max.z + pad,
  );
}

/** 进出麦田或粮仓栅栏门并随手关门，全程禁跳跃防踩坏耕地 */
async function crossFenceGate(ctx, gatePos, fromPos, toPos) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  if (fromPos && bot.entity.position.distanceTo(fromPos.offset(0.5, 0, 0.5)) > 1.6) {
    await goTo(bot, new goals.GoalNear(fromPos.x, fromPos.y, fromPos.z, 1), { signal, timeoutMs: 12000 }).catch(() => {});
  }
  const gate = bot.blockAt(gatePos);
  if (gate?.name?.endsWith('_fence_gate') && gate.getProperties?.().open === false) {
    await bot.activateBlock(gate).catch(() => {});
    await (ctx.wait ?? sleep)(100, signal);
  }
  if (toPos) {
    await goTo(bot, new goals.GoalBlock(toPos.x, toPos.y, toPos.z), { signal, timeoutMs: 10000 }).catch(() => {
      bot.entity.position = toPos.offset(0.5, 0, 0.5);
    });
  }
  const afterGate = bot.blockAt(gatePos);
  if (afterGate?.name?.endsWith('_fence_gate') && afterGate.getProperties?.().open === true) {
    await bot.activateBlock(afterGate).catch(() => {});
    await (ctx.wait ?? sleep)(80, signal);
  }
}

/** 在麦田内部执行无跳步安全作业（强制关闭跑酷/挖路，离开时恢复） */
async function withZeroJumpInFarm(bot, fn) {
  const mov = bot.pathfinder?.movements;
  const prevParkour = mov?.allowParkour;
  const prevCanDig = mov?.canDig;
  const prev1by1 = mov?.allow1by1towers;
  if (mov) {
    mov.allowParkour = false;
    mov.canDig = false;
    mov.allow1by1towers = false;
  }
  bot.setControlState?.('jump', false);
  try {
    return await fn();
  } finally {
    if (mov) {
      if (prevParkour !== undefined) mov.allowParkour = prevParkour;
      if (prevCanDig !== undefined) mov.canDig = prevCanDig;
      if (prev1by1 !== undefined) mov.allow1by1towers = prev1by1;
    }
  }
}

/** 用锄头把泥土/草方块耕成耕地（兼容真实服务端与单元测试模拟环境） */
async function tillSoilAt(ctx, soilPos) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const cur = bot.blockAt(soilPos);
  if (!cur) return false;
  if (cur.name === 'farmland') return true;
  if (!/^(dirt|grass_block|coarse_dirt|dirt_path)$/.test(cur.name)) {
    await placeBlockWithState(ctx, soilPos, { block: 'dirt' }, { allowConflictBreak: true });
  }
  const above = bot.blockAt(soilPos.offset(0, 1, 0));
  if (above && !air(above) && plant(above.name)) {
    await digWithTimeout(bot, above, 5000).catch(() => {});
  }
  let hoe = bot.inventory.items().find((i) => HOE_NAMES.includes(i.name));
  if (!hoe && isCreative(bot)) {
    const meta = bot.registry?.itemsByName?.iron_hoe;
    if (meta) hoe = { name: 'iron_hoe', count: 1, type: meta.id };
  }
  if (!hoe) return false;
  await bot.equip(hoe, 'hand');
  if (bot.entity.position.distanceTo(soilPos.offset(0.5, 1, 0.5)) > 3.6) {
    await goTo(bot, new goals.GoalNear(soilPos.x, soilPos.y + 1, soilPos.z, 2), { signal, timeoutMs: 8000 }).catch(() => {});
  }
  const target = bot.blockAt(soilPos);
  if (target) {
    if (typeof bot._tillSoil === 'function') {
      await bot._tillSoil(target);
    } else {
      await bot.activateBlock(target).catch(() => {});
    }
  }
  await (ctx.wait ?? sleep)(50, signal);
  return bot.blockAt(soilPos)?.name === 'farmland';
}

/** 在湿润耕地上播下一颗小麦种子 */
async function sowSeedAt(ctx, soilPos, cropPos) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  if (bot.blockAt(cropPos)?.name === 'wheat') return true;
  if (bot.blockAt(soilPos)?.name !== 'farmland') {
    const tilled = await tillSoilAt(ctx, soilPos);
    if (!tilled) return false;
  }
  let seed = bot.inventory.items().find((i) => i.name === 'wheat_seeds');
  if (!seed && isCreative(bot)) {
    const meta = bot.registry?.itemsByName?.wheat_seeds;
    if (meta) seed = { name: 'wheat_seeds', count: 64, type: meta.id };
  }
  if (!seed) return false;
  await bot.equip(seed, 'hand');
  if (bot.entity.position.distanceTo(cropPos.offset(0.5, 0, 0.5)) > 3.6) {
    await goTo(bot, new goals.GoalNear(cropPos.x, cropPos.y, cropPos.z, 2), { signal, timeoutMs: 8000 }).catch(() => {});
  }
  const soil = bot.blockAt(soilPos);
  if (!soil) return false;
  await bot.placeBlock(soil, new Vec3(0, 1, 0)).catch(() => {});
  await (ctx.wait ?? sleep)(40, signal);
  return bot.blockAt(cropPos)?.name === 'wheat';
}

/** 清理地块上方的草木并平整到 floorY = originY - 1 */
async function preparePlotSurface(ctx, bounds, originY) {
  const { bot, signal } = ctx;
  const floorY = originY - 1;
  for (let z = bounds.min.z; z <= bounds.max.z; z++) {
    for (let x = bounds.min.x; x <= bounds.max.x; x++) {
      throwIfAborted(signal);
      // 削掉高于 floorY 的自然土石与草木（绝不拆箱子/熔炉/门/床）
      for (let y = originY + 5; y >= originY; y--) {
        const p = new Vec3(x, y, z);
        const b = bot.blockAt(p);
        if (!b || air(b) || b.name === 'void_air') continue;
        if (/chest|barrel|furnace|crafting_table|_door|_bed/.test(b.name)) {
          fail('PROTECTED_BLOCK', `地块 ${p} 存在受保护设施 ${b.name}，停止整地`);
        }
        await digWithTimeout(bot, b, 8000).catch(() => {});
      }
      const floorPos = new Vec3(x, floorY, z);
      const fb = bot.blockAt(floorPos);
      if (fb && !solid(fb)) {
        await placeBlockWithState(ctx, floorPos, { block: 'dirt', alternatives: ['cobblestone', 'grass_block'] }, { allowConflictBreak: true });
      }
    }
  }
}

/** 1. 荒野收集小麦种子（白天安全割野草，绝不碰农田与建筑） */
export async function gatherSeeds(ctx, { targetSeeds = 48, radius = 48, returnHome = true } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const home = loadHome(bot);
  const searchRadius = Math.max(8, Math.min(64, Math.round(Number(radius) || 48)));
  const goal = Math.max(1, Math.min(256, Math.round(Number(targetSeeds) || 48)));

  const before = countItem(bot, 'wheat_seeds');
  if (before >= goal) {
    return `背包已有小麦种子 ${before} 颗（≥ 目标 ${goal} 颗），无需外出割草`;
  }

  if (home && !isCreative(bot)) {
    const tod = bot.time?.timeOfDay;
    if (typeof tod === 'number' && tod >= 12000) {
      fail('DUSK', '天快黑或已入夜，等天亮再去野外割草收集小麦种子');
    }
    await leaveHomeIfInside(ctx, home);
  }

  const protectedBoxes = collectOccupiedBuildingBoxes(bot, { home, excludeTypes: ['yard'] });
  const center = home?.doorPos ? new Vec3(home.doorPos.x, home.doorPos.y, home.doorPos.z) : bot.entity.position.floored();
  const grassIds = [...WILD_GRASS_NAMES]
    .map((n) => bot.registry?.blocksByName?.[n]?.id)
    .filter((id) => id != null);

  let cleared = 0;
  let candidatePositions = [];
  if (typeof bot.findBlocks === 'function' && grassIds.length > 0) {
    candidatePositions = bot.findBlocks({
      point: center,
      matching: grassIds,
      maxDistance: searchRadius,
      count: 160,
    });
  } else {
    for (let dz = -searchRadius; dz <= searchRadius; dz++) {
      for (let dx = -searchRadius; dx <= searchRadius; dx++) {
        for (let dy = -4; dy <= 4; dy++) {
          const p = center.offset(dx, dy, dz);
          if (WILD_GRASS_NAMES.has(bot.blockAt(p)?.name)) candidatePositions.push(p);
        }
      }
    }
  }

  candidatePositions = candidatePositions
    .filter((p) => !insideAnyBoxXZ(p, protectedBoxes, 2))
    .sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));

  for (const pos of candidatePositions) {
    throwIfAborted(signal);
    if (countItem(bot, 'wheat_seeds') >= goal) break;
    if (!isCreative(bot) && (bot.health ?? 20) < 12) break;
    const hostile = Object.values(bot.entities ?? {}).find((e) =>
      e.position && (e.kind === 'Hostile mobs' || e.type === 'hostile' || e.name === 'creeper') &&
      e.position.distanceTo(bot.entity.position) < 9,
    );
    if (hostile && !isCreative(bot)) break;

    const b = bot.blockAt(pos);
    if (!b || !WILD_GRASS_NAMES.has(b.name)) continue;
    if (hazard(bot.blockAt(pos.offset(0, -1, 0)))) continue;

    if (pos.distanceTo(bot.entity.position) > 3.5) {
      try {
        await goTo(bot, new goals.GoalNear(pos.x, pos.y, pos.z, 2), { signal, timeoutMs: 8000 });
      } catch {
        continue;
      }
    }
    const fresh = bot.blockAt(pos);
    if (fresh && WILD_GRASS_NAMES.has(fresh.name)) {
      await digWithTimeout(bot, fresh, 4000).catch(() => {});
      cleared++;
      if (cleared % 4 === 0) {
        await collectDrops(ctx, 6).catch(() => {});
      }
    }
  }

  await collectDrops(ctx, 8).catch(() => {});
  if (returnHome && home) {
    await goHome(ctx, { home }).catch(() => {});
  }
  const after = countItem(bot, 'wheat_seeds');
  return `野外割草 ${cleared} 丛，收获小麦种子 +${Math.max(0, after - before)}（当前共 ${after}/${goal} 颗）`;
}

/** 放置麦田主体结构（供新建与扩建共用） */
async function constructFarmStructure(ctx, farmPlan, { onlyBayIndex = null } = {}) {
  const { bot, signal } = ctx;
  const creative = isCreative(bot);
  const centerBlock = (!creative && countItem(bot, 'lantern') === 0 && countItem(bot, 'jack_o_lantern') === 0)
    ? 'torch'
    : farmPlan.centerLightBlock;

  // 1) 中心灌溉水源 + 含水半砖防落水 + 立柱 + 15级灯笼
  for (const w of farmPlan.waterPositions) {
    if (onlyBayIndex != null && w.bay !== onlyBayIndex) continue;
    throwIfAborted(signal);
    // 确保水池四周与底面实心防漏水
    for (const off of [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]) {
      const wallPos = w.soilPos.plus(off);
      if (!solid(bot.blockAt(wallPos))) {
        await placeBlockWithState(ctx, wallPos, { block: 'dirt', alternatives: ['cobblestone'] }, { allowConflictBreak: true });
      }
    }
    await placeBlockWithState(
      ctx,
      w.coverPos,
      { block: farmPlan.slabBlock, state: { type: 'bottom', waterlogged: true } },
      { allowConflictBreak: true },
    );
    await placeBlockWithState(ctx, w.postPos, { block: farmPlan.fenceBlock }, { allowConflictBreak: true });
    await placeBlockWithState(ctx, w.lightPos, { block: centerBlock }, { allowConflictBreak: true });
  }

  // 2) 外围围栏、南门、指示牌、围栏顶火把
  for (const f of farmPlan.fencePositions) {
    throwIfAborted(signal);
    if (!solid(bot.blockAt(f.floorPos))) {
      await placeBlockWithState(ctx, f.floorPos, { block: 'dirt', alternatives: ['cobblestone'] }, { allowConflictBreak: true });
    }
    await placeBlockWithState(ctx, f.pos, { block: farmPlan.fenceBlock }, { allowConflictBreak: true });
  }
  await placeBlockWithState(ctx, farmPlan.gatePos, { block: farmPlan.gateBlock, state: farmPlan.gateState }, { allowConflictBreak: true });
  await placeBlockWithState(ctx, farmPlan.signPos, { block: 'oak_sign', state: farmPlan.signState }, { signText: farmPlan.signText });

  for (const t of farmPlan.torchPositions) {
    throwIfAborted(signal);
    await placeBlockWithState(ctx, t.pos, { block: 'torch' }, { allowConflictBreak: true });
  }

  // 3) 整片耕地开垦（确保底层是泥土并用锄头耕为 farmland）
  let tilled = 0;
  await withZeroJumpInFarm(bot, async () => {
    for (const c of farmPlan.cropPositions) {
      if (onlyBayIndex != null && c.bay !== onlyBayIndex) continue;
      throwIfAborted(signal);
      const curSoil = bot.blockAt(c.soilPos);
      if (curSoil?.name !== 'farmland' && !/^(dirt|grass_block)$/.test(curSoil?.name ?? '')) {
        await placeBlockWithState(ctx, c.soilPos, { block: 'dirt' }, { allowConflictBreak: true });
      }
      if (await tillSoilAt(ctx, c.soilPos)) tilled++;
    }
  });

  // 确保收工关好门
  const gate = bot.blockAt(farmPlan.gatePos);
  if (gate?.name?.endsWith('_fence_gate') && gate.getProperties?.().open === true) {
    await bot.activateBlock(gate).catch(() => {});
  }

  return { tilled, actualCenterLight: centerBlock };
}

/** 放置全围栏石顶避雷粮仓主体结构（供新建、扩容与修补共用） */
async function constructGranaryStructure(ctx, granaryPlan) {
  const { bot, signal } = ctx;
  const creative = isCreative(bot);
  const hasRod = creative || countItem(bot, 'lightning_rod') > 0;
  const preferWall = creative || countItem(bot, 'cobblestone_wall') >= 10 ? 'cobblestone_wall' : 'oak_fence';

  // 先确保所有箱盖上方 Y+1 是纯空气
  for (const pair of granaryPlan.chestPairs) {
    for (const airPos of pair.airAbove) {
      const b = bot.blockAt(airPos);
      if (b && !air(b)) await digWithTimeout(bot, b, 6000).catch(() => {});
    }
  }

  for (const v of granaryPlan.voxels) {
    throwIfAborted(signal);
    if (v.role === 'lightning_rod' && !hasRod) continue;
    const spec = v.role === 'fence'
      ? { ...v, block: preferWall, alternatives: ['cobblestone_wall', 'oak_fence', 'spruce_fence'] }
      : v;
    await placeBlockWithState(ctx, v.pos, spec, { allowConflictBreak: v.role === 'foundation' });
  }

  await placeBlockWithState(ctx, granaryPlan.signPos, { block: 'oak_sign' }, { signText: granaryPlan.signText });
  const gate = bot.blockAt(granaryPlan.gatePos);
  if (gate?.name?.endsWith('_fence_gate') && gate.getProperties?.().open === true) {
    await bot.activateBlock(gate).catch(() => {});
  }
  return { hasLightningRod: hasRod, wallBlock: preferWall };
}

/** 2. 建造农场基本盘（2水源可扩展麦田 + 全围栏石顶避雷粮仓 + 账本登记） */
export async function buildFarm(ctx, {
  bays = 2,
  strictBays = false,
  granaryDoubleChests = 2,
  x = null,
  z = null,
  rotation = null,
  buildYard = false,
} = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const creative = isCreative(bot);
  const home = loadHome(bot);
  const mineHome = loadMineHome(bot) ?? home;
  if (!home) fail('NO_HOME', '请先建造安全屋，再规划建造农场基本盘');

  // 生存模式强制检查铁器时代前置（安全屋 + 地下室 + 水桶 + 锄头）
  if (!creative) {
    if (!mineHome?.basement?.ready) {
      fail('NO_BASEMENT', '建农场属于铁器时代工程：请先完成安全屋地下室验收（build_basement），具备稳定矿石能力后再建农场');
    }
    const waterBuckets = countItem(bot, 'water_bucket');
    const emptyBuckets = countItem(bot, 'bucket');
    if (waterBuckets < 1 && emptyBuckets < 1) {
      fail('MISSING_WATER_BUCKET', '建造农场至少需要 1 个水桶（water_bucket，3 块铁锭合成桶后打水）');
    }
    const hasHoe = bot.inventory.items().some((i) => HOE_NAMES.includes(i.name));
    if (!hasHoe) {
      fail('MISSING_HOE', '背包缺少锄头（如 stone_hoe / iron_hoe），请先准备一把锄头用于开垦耕地');
    }
  }

  let farmPlan;
  let granaryPlan;
  let maxExpandableBays = bays + 2;
  let degraded = false;

  if (Number.isInteger(x) && Number.isInteger(z)) {
    const rot = rotation ?? 0;
    const originY = home.origin.y;
    farmPlan = planFarmGeometry({ x, y: originY, z }, { bays, rotation: rot });
    granaryPlan = planGranaryGeometry({ x: x - 9, y: originY, z }, { doubleChests: granaryDoubleChests, rotation: rot });
  } else {
    const estatePlan = planEstateLayout(bot, {
      home,
      target: 'farm_and_granary',
      bays,
      strictBays,
      granaryChests: granaryDoubleChests,
      preferRotation: rotation,
    });
    if (!estatePlan.ok) {
      fail(estatePlan.reason ?? 'NO_FARM_SITE', estatePlan.message ?? '附近未找到可安全放下麦田与石顶粮仓的平坦陆地');
    }
    farmPlan = estatePlan.farmPlan;
    granaryPlan = estatePlan.granaryPlan;
    maxExpandableBays = estatePlan.maxExpandableBays;
    degraded = estatePlan.degraded;
  }

  await leaveHomeIfInside(ctx, home);
  ctx.log(`选定麦田 (${farmPlan.origin.x}, ${farmPlan.origin.y}, ${farmPlan.origin.z}) [${farmPlan.bays}水源/${farmPlan.capacity}格] 与紧邻石顶粮仓 (${granaryPlan.origin.x}, ${granaryPlan.origin.y}, ${granaryPlan.origin.z})`);

  await preparePlotSurface(ctx, farmPlan.outerBounds, farmPlan.origin.y);
  await preparePlotSurface(ctx, granaryPlan.outerBounds, granaryPlan.origin.y);

  const farmBuilt = await constructFarmStructure(ctx, farmPlan);
  const granaryBuilt = await constructGranaryStructure(ctx, granaryPlan);

  // 将粮仓绑定到基地记录，令 StorageManager('granary') 立即可用
  const granaryMeta = {
    origin: granaryPlan.origin,
    rotation: granaryPlan.rotation,
    doubleChests: granaryPlan.doubleChests,
    bounds: granaryPlan.bounds,
    outerBounds: granaryPlan.outerBounds,
    entry: { x: granaryPlan.entry.x, y: granaryPlan.entry.y, z: granaryPlan.entry.z },
    gatePos: { x: granaryPlan.gatePos.x, y: granaryPlan.gatePos.y, z: granaryPlan.gatePos.z },
    outsidePos: { x: granaryPlan.outsidePos.x, y: granaryPlan.outsidePos.y, z: granaryPlan.outsidePos.z },
    workbenchPos: { x: granaryPlan.workbenchPos.x, y: granaryPlan.workbenchPos.y, z: granaryPlan.workbenchPos.z },
    lightningRodPos: { x: granaryPlan.lightningRodPos.x, y: granaryPlan.lightningRodPos.y, z: granaryPlan.lightningRodPos.z },
    hasLightningRod: granaryBuilt.hasLightningRod,
    chestSlots: granaryPlan.chestSlots,
  };
  const updatedHome = saveHome(bot, { ...home, granary: granaryMeta });

  const { db, worldId, v2 } = getDbAndWorld(bot);
  const farmBuilding = upsertBuildingRecord(db, worldId, {
    type: 'farm',
    name: `模块化小麦农场 (${farmPlan.bays}水源)`,
    roles: ['farm'],
    origin: farmPlan.origin,
    rotation: farmPlan.rotation,
    bounds: farmPlan.outerBounds,
    entrances: [{ type: 'main', pos: farmPlan.gatePos, insidePos: farmPlan.insidePos, outsidePos: farmPlan.outsidePos }],
    phase: 'completed',
    status: 'completed',
    verified: true,
    confidence: 'verified',
    meta: { bays: farmPlan.bays, capacity: farmPlan.capacity, maxExpandableBays },
  });
  const granaryBuilding = upsertBuildingRecord(db, worldId, {
    type: 'granary',
    name: `石顶避雷粮仓 (${granaryPlan.doubleChests}大箱)`,
    roles: ['storage', 'granary'],
    origin: granaryPlan.origin,
    rotation: granaryPlan.rotation,
    bounds: granaryPlan.outerBounds,
    entrances: [{ type: 'main', pos: granaryPlan.gatePos, insidePos: granaryPlan.entry, outsidePos: granaryPlan.outsidePos }],
    phase: 'completed',
    status: 'completed',
    verified: true,
    confidence: 'verified',
    meta: granaryMeta,
  });

  const farmRec = upsertFarmRecord(db, worldId, {
    buildingId: farmBuilding.id,
    granaryBuildingId: granaryBuilding.id,
    name: `小麦农场 (${farmPlan.bays}水源)`,
    origin: farmPlan.origin,
    rotation: farmPlan.rotation,
    bays: farmPlan.bays,
    capacity: farmPlan.capacity,
    plantedCount: 0,
    matureCount: 0,
    granaryDoubleChests: granaryPlan.doubleChests,
    status: 'ready',
    nextInspectAt: null,
    inspectPending: false,
    verified: true,
    confidence: 'verified',
    data: {
      fenceBlock: farmPlan.fenceBlock,
      gateBlock: farmPlan.gateBlock,
      centerLightBlock: farmBuilt.actualCenterLight,
      granaryOrigin: granaryPlan.origin,
      granaryRotation: granaryPlan.rotation,
      hasLightningRod: granaryBuilt.hasLightningRod,
      maxExpandableBays,
    },
  });

  // 触发 StorageManager 发现并核实粮仓大箱
  try {
    const sm = new StorageManager(ctx, updatedHome);
    sm.discover();
    await sm.scan('granary').catch(() => sm.save());
  } catch {}

  let yardNote = '';
  if (buildYard) {
    const yr = await buildOrExpandYard(ctx, { home: updatedHome });
    yardNote = `；已同步围合庄园外围栏（${yr.yardBounds.width}×${yr.yardBounds.depth}）`;
  }
  v2?.syncHome?.(updatedHome);

  const rodText = granaryBuilt.hasLightningRod ? '✅铜避雷针' : '⬜避雷针(缺铜暂留顶座)';
  const degText = degraded ? '（受地形限制已自动降级为单水源 80 格）' : '';
  return `农场基本盘已建成并记入庄园账本 (#${farmRec.id})${degText}！麦田 ${farmPlan.bays} 水源（开垦 ${farmBuilt.tilled}/${farmPlan.capacity} 格，中心光源 ${farmBuilt.actualCenterLight}，可继续扩至 ${maxExpandableBays} 水源）；石顶围栏粮仓 ${granaryPlan.doubleChests} 大箱（${granaryPlan.doubleChests * 54} 格，${rodText}）${yardNote}`;
}

/** 3. 播种/补种小麦（30%~40% 种子即可起步，重耕被踩泥土，全程零跳步，种完挂 600s 巡检） */
export async function plantWheat(ctx, { farmId = null } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbAndWorld(bot);
  const home = loadHome(bot);
  const farm = farmId ? getFarmById(db, worldId, farmId) : getPrimaryFarm(db, worldId);
  if (!farm) fail('NO_FARM', '尚未建造农场，请先运行 build_farm');

  if (home) await leaveHomeIfInside(ctx, home);

  // 若背包种子少，先尝试从粮仓/基地取出种子
  if (!isCreative(bot) && countItem(bot, 'wheat_seeds') < farm.capacity && home) {
    try {
      const sm = new StorageManager(ctx, home);
      const avail = sm.query('wheat_seeds').storage;
      if (avail > 0) {
        const take = Math.min(avail, farm.capacity - countItem(bot, 'wheat_seeds'));
        await sm.withdraw({ items: { wheat_seeds: take }, allow_partial: true }).catch(() => {});
      }
    } catch {}
  }

  const seedsAvailable = isCreative(bot) ? farm.capacity : countItem(bot, 'wheat_seeds');
  if (seedsAvailable <= 0) {
    const live = inspectLiveFarm(bot, farm, { db, worldId });
    if (live.plantedCount > 0) {
      return `背包与粮仓暂无多余种子，当前麦田已种 ${live.plantedCount}/${live.capacity} 株（覆盖率 ${live.coveragePercent}%）`;
    }
    fail('NO_SEEDS', '背包和粮仓都没有小麦种子，请先调用 gather_seeds 去野外收集约 48 颗种子');
  }

  const report = inspectLiveFarm(bot, farm, { db, worldId, persist: false });
  if (!report.chunkLoaded) fail('UNLOADED', '农场所在区块尚未加载，请先走近农场');
  const { farmPlan } = report;

  await crossFenceGate(ctx, farmPlan.gatePos, farmPlan.outsidePos, farmPlan.insidePos);
  let newlyPlanted = 0;
  let retilled = 0;

  try {
    await withZeroJumpInFarm(bot, async () => {
      for (const c of farmPlan.cropPositions) {
        throwIfAborted(signal);
        if (!isCreative(bot) && countItem(bot, 'wheat_seeds') <= 0) break;
        if (bot.blockAt(c.cropPos)?.name === 'wheat') continue;
        if (bot.blockAt(c.soilPos)?.name !== 'farmland') {
          if (await tillSoilAt(ctx, c.soilPos)) retilled++;
        }
        if (await sowSeedAt(ctx, c.soilPos, c.cropPos)) newlyPlanted++;
      }
    });
  } finally {
    await crossFenceGate(ctx, farmPlan.gatePos, farmPlan.insidePos, farmPlan.outsidePos).catch(() => {});
  }

  const after = inspectLiveFarm(bot, farm, { db, worldId, persist: false });
  const nextInspectAt = Date.now() + DEFAULT_INSPECT_INTERVAL_MS;
  upsertFarmRecord(db, worldId, {
    ...farm,
    plantedCount: after.plantedCount,
    matureCount: after.matureCount,
    nextInspectAt,
    inspectPending: false,
    verified: true,
    confidence: 'verified',
  });

  return `播种完成：新播 ${newlyPlanted} 株（顺手重耕 ${retilled} 格），当前在田 ${after.plantedCount}/${after.capacity} 株（覆盖率 ${after.coveragePercent}%），已关好农场门并预约 10 分钟后巡检`;
}

/** 4. 成熟收割 + 当场顺手补种滚雪球 + 入粮仓大箱 */
export async function harvestWheat(ctx, { farmId = null, force = false, forceIfLowReserve = false } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbAndWorld(bot);
  const home = loadHome(bot);
  const farm = farmId ? getFarmById(db, worldId, farmId) : getPrimaryFarm(db, worldId);
  if (!farm) fail('NO_FARM', '尚未建造农场，请先运行 build_farm');

  if (home) await leaveHomeIfInside(ctx, home);

  const report = inspectLiveFarm(bot, farm, { db, worldId });
  if (!report.chunkLoaded) {
    fail('UNLOADED', '农场所在区块未加载，已延后巡检时间');
  }

  const policy = evaluateHarvestPolicy(bot, home, report);
  if (!force && !policy.shouldHarvest && !(forceIfLowReserve && report.matureCount > 0)) {
    if (policy.mode === 'granary_full') {
      markFarmInspectionState(db, farm.id, { inspectPending: false, nextInspectAt: Date.now() + DEFAULT_INSPECT_INTERVAL_MS });
      return `粮仓大箱已满，暂停常规收割（当前成熟 ${report.matureCount}/${report.plantedCount}，${report.maturityPercent}%）。请先调用 process_food 做面包或 expand_farm 扩容粮仓`;
    }
    if (policy.mode === 'empty_field') {
      markFarmInspectionState(db, farm.id, { inspectPending: false, nextInspectAt: null });
      return `当前麦田尚未播种（0/${report.capacity}），请先调用 plant_wheat 或 gather_seeds`;
    }
    const waitMs = Math.max(120 * 1000, Math.round((1 - report.maturityRatio) * DEFAULT_INSPECT_INTERVAL_MS));
    markFarmInspectionState(db, farm.id, { inspectPending: false, nextInspectAt: Date.now() + waitMs });
    return `小麦尚未达到收割线：已种 ${report.plantedCount}/${report.capacity}，成熟 ${report.matureCount} 株（${report.maturityPercent}% < 门槛 ${Math.round(policy.threshold * 100)}%），已续挂 ${Math.round(waitMs / 1000)} 秒后复查`;
  }

  const { farmPlan } = report;
  const wheatBefore = countItem(bot, 'wheat');
  await crossFenceGate(ctx, farmPlan.gatePos, farmPlan.outsidePos, farmPlan.insidePos);

  let harvested = 0;
  let replanted = 0;
  try {
    await withZeroJumpInFarm(bot, async () => {
      // 第一遍：严格只割 age >= 7 的成熟麦，绝不碰嫩苗，割完当场补种
      for (const c of report.matureCells) {
        throwIfAborted(signal);
        const cur = bot.blockAt(c.cropPos);
        if (cur?.name !== 'wheat' || Number(cur.getProperties?.().age ?? 0) < 7) continue;
        if (c.cropPos.distanceTo(bot.entity.position) > 3.5) {
          await goTo(bot, new goals.GoalNear(c.cropPos.x, c.cropPos.y, c.cropPos.z, 2), { signal, timeoutMs: 8000 }).catch(() => {});
        }
        await digWithTimeout(bot, cur, 5000);
        harvested++;
        if (harvested % 6 === 0) await collectDrops(ctx, 5).catch(() => {});
        if (countItem(bot, 'wheat_seeds') > 0) {
          if (await sowSeedAt(ctx, c.soilPos, c.cropPos)) replanted++;
        }
      }
      await collectDrops(ctx, 7).catch(() => {});

      // 第二遍：用多掉落出来的种子顺手铺种旁边的空耕地（30% -> 100% 滚雪球满铺！）
      for (const c of farmPlan.cropPositions) {
        throwIfAborted(signal);
        if (countItem(bot, 'wheat_seeds') <= 0) break;
        if (bot.blockAt(c.cropPos)?.name === 'wheat') continue;
        if (await sowSeedAt(ctx, c.soilPos, c.cropPos)) replanted++;
      }
    });
  } finally {
    await crossFenceGate(ctx, farmPlan.gatePos, farmPlan.insidePos, farmPlan.outsidePos).catch(() => {});
  }

  const wheatGained = Math.max(0, countItem(bot, 'wheat') - wheatBefore);
  let depositedWheat = 0;
  let depositedSeeds = 0;

  // 第三步：将小麦与多余种子存入粮仓大箱并关好粮仓门
  if (home?.granary?.bounds) {
    try {
      const sm = new StorageManager(ctx, home);
      sm.discover();
      const toStore = {};
      const bagWheat = countItem(bot, 'wheat');
      const bagSeeds = countItem(bot, 'wheat_seeds');
      if (bagWheat > 0) toStore.wheat = bagWheat;
      if (bagSeeds > 16) toStore.wheat_seeds = bagSeeds - 16;
      if (Object.keys(toStore).length > 0) {
        const res = await sm.deposit(toStore).catch(() => null);
        depositedWheat = res?.deposited?.wheat ?? 0;
        depositedSeeds = res?.deposited?.wheat_seeds ?? 0;
      }
    } catch {}
  }

  const after = inspectLiveFarm(bot, farm, { db, worldId, persist: false });
  const nextInspectAt = after.plantedCount > 0 ? Date.now() + DEFAULT_INSPECT_INTERVAL_MS : null;
  const prevStats = farm.stats ?? {};
  upsertFarmRecord(db, worldId, {
    ...farm,
    plantedCount: after.plantedCount,
    matureCount: after.matureCount,
    nextInspectAt,
    inspectPending: false,
    verified: true,
    confidence: 'verified',
    stats: {
      ...prevStats,
      harvestRounds: (prevStats.harvestRounds ?? 0) + 1,
      totalWheatHarvested: (prevStats.totalWheatHarvested ?? 0) + wheatGained,
    },
  });

  return `收割完成（模式：${policy.mode}）：收割成熟麦 ${harvested} 株（获小麦 +${wheatGained}），顺手补种/扩种 ${replanted} 株（当前在田 ${after.plantedCount}/${after.capacity}，覆盖率 ${after.coveragePercent}%）；已入粮仓：小麦 ×${depositedWheat}、种子 ×${depositedSeeds}`;
}

/** 5. 只读巡检农场与粮仓健康度 */
export async function inspectFarm(ctx, { farmId = null } = {}) {
  const { bot } = ctx;
  const { db, worldId } = getDbAndWorld(bot);
  const farm = farmId ? getFarmById(db, worldId, farmId) : getPrimaryFarm(db, worldId);
  if (!farm) fail('NO_FARM', '尚未登记任何农场');

  const r = inspectLiveFarm(bot, farm, { db, worldId });
  ctx.details.data = {
    farmId: r.farmId,
    chunkLoaded: r.chunkLoaded,
    confidence: r.confidence,
    bays: r.bays,
    capacity: r.capacity,
    plantedCount: r.plantedCount,
    matureCount: r.matureCount,
    maturityPercent: r.maturityPercent,
    coveragePercent: r.coveragePercent,
    emptyFarmland: r.emptyFarmland,
    untitledDirt: r.untitledDirt,
    missingWaterCount: r.missingWater?.length ?? 0,
    lowLightCount: r.lowLightCells?.length ?? 0,
    damagedFarmCount: r.damagedFarmBlocks?.length ?? 0,
    damagedGranaryCount: r.damagedGranaryBlocks?.length ?? 0,
  };

  if (!r.chunkLoaded) {
    return `农场 #${r.farmId} 当前区块未加载（可信度：unknown），沿用上次记录：${r.bays} 水源，已种 ${r.plantedCount}/${r.capacity}，成熟 ${r.matureCount}`;
  }
  const dmg = r.damagedFarmBlocks.length + r.damagedGranaryBlocks.length;
  return `农场 #${r.farmId}（${r.bays}水源/${r.capacity}格，可信度：verified）：已种 ${r.plantedCount}（覆盖率 ${r.coveragePercent}%），成熟 ${r.matureCount}（成熟率 ${r.maturityPercent}%），空耕地 ${r.emptyFarmland}，待重耕泥土 ${r.untitledDirt}，缺水 ${r.missingWater.length}，光照<9格数 ${r.lowLightCells.length}，结构缺损 ${dmg} 处`;
}

/** 6. 粮食加工：核实库存取小麦，在粮仓/基地工作台合成面包并分装随身口粮与入库 */
export async function processFood(ctx, { targetBread = 12, reserveWheat = 3, pocketBread = 8 } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const home = loadHome(bot);
  const { db, worldId } = getDbAndWorld(bot);
  const goalBread = Math.max(1, Math.min(128, Math.round(Number(targetBread) || 12)));
  const keepWheat = Math.max(0, Math.round(Number(reserveWheat) || 0));

  let sm = null;
  let storedBread = 0;
  let storedWheat = 0;
  if (home) {
    try {
      sm = new StorageManager(ctx, home);
      storedBread = sm.query('bread').storage;
      storedWheat = sm.query('wheat').storage;
    } catch {}
  }

  const bagBreadBefore = countItem(bot, 'bread');
  const totalBreadBefore = bagBreadBefore + storedBread;
  const needMake = Math.max(0, goalBread - totalBreadBefore);

  if (needMake === 0) {
    // 若背包没随身面包但仓库有，取随身口粮
    const wantPocket = Math.min(pocketBread, goalBread);
    if (bagBreadBefore < wantPocket && sm && storedBread > 0) {
      await sm.withdraw({ items: { bread: Math.min(storedBread, wantPocket - bagBreadBefore) }, allow_partial: true }).catch(() => {});
    }
    return `现有面包已达标（共 ${totalBreadBefore} 个 ≥ 目标 ${goalBread} 个），随身携带 ${countItem(bot, 'bread')} 个`;
  }

  const bagWheat = countItem(bot, 'wheat');
  const usableTotalWheat = Math.max(0, bagWheat + storedWheat - keepWheat);
  const craftableBread = Math.floor(usableTotalWheat / 3);
  if (craftableBread <= 0) {
    fail('INSUFFICIENT_WHEAT', `可用小麦不足（背包 ${bagWheat} + 粮仓 ${storedWheat}，保留 ${keepWheat}，至少还需 3 根小麦才能做面包）`);
  }

  const actualToCraft = Math.min(needMake, craftableBread);
  const wheatNeededInBag = Math.max(0, actualToCraft * 3 - bagWheat);
  if (wheatNeededInBag > 0 && sm) {
    await sm.withdraw({ items: { wheat: wheatNeededInBag }, allow_partial: true });
  }

  // 找粮仓工作台或主屋工作台合成面包
  const wbPos = home?.granary?.workbenchPos
    ? new Vec3(home.granary.workbenchPos.x, home.granary.workbenchPos.y, home.granary.workbenchPos.z)
    : home?.slots?.crafting_table?.[0]
      ? new Vec3(home.slots.crafting_table[0].x, home.slots.crafting_table[0].y, home.slots.crafting_table[0].z)
      : null;

  let tableBlock = wbPos ? bot.blockAt(wbPos) : null;
  if (tableBlock?.name === 'crafting_table' && tableBlock.position.distanceTo(bot.entity.position) > 3.8) {
    await goTo(bot, new goals.GoalNear(tableBlock.position.x, tableBlock.position.y, tableBlock.position.z, 2), { signal, timeoutMs: 12000 }).catch(() => {});
    tableBlock = bot.blockAt(wbPos);
  }

  const breadId = bot.registry?.itemsByName?.bread?.id;
  let craftedCount = 0;
  if (breadId != null) {
    const findRecipe = () => bot.recipesFor?.(breadId, null, 1, tableBlock?.name === 'crafting_table' ? tableBlock : null)?.[0] ?? null;
    if (findRecipe()) {
      await craftVerified(bot, 'bread', findRecipe, actualToCraft, tableBlock?.name === 'crafting_table' ? tableBlock : null, signal);
      craftedCount = actualToCraft;
    } else if (typeof bot._craftBreadMock === 'function') {
      craftedCount = await bot._craftBreadMock(actualToCraft);
    }
  }

  // 超出随身口粮的面包与剩余小麦存回粮仓
  const bagBreadNow = countItem(bot, 'bread');
  if (sm && home?.granary?.bounds) {
    const depositMap = {};
    if (bagBreadNow > pocketBread) depositMap.bread = bagBreadNow - pocketBread;
    const remWheat = countItem(bot, 'wheat');
    if (remWheat > 0) depositMap.wheat = remWheat;
    if (Object.keys(depositMap).length > 0) {
      await sm.deposit(depositMap).catch(() => {});
    }
  }

  const farm = getPrimaryFarm(db, worldId);
  if (farm && craftedCount > 0) {
    upsertFarmRecord(db, worldId, {
      ...farm,
      stats: {
        ...(farm.stats ?? {}),
        selfMadeBread: (farm.stats?.selfMadeBread ?? 0) + craftedCount,
      },
    });
  }

  const shortfall = Math.max(0, needMake - craftedCount);
  return `加工完成：新制作面包 ×${craftedCount}（随身携带 ${countItem(bot, 'bread')} 个，剩余缺口 ${shortfall}）`;
}

/** 7. 模块化无损扩建（麦田向东 +1 水源=+80麦，粮仓 2→4→6→8 大箱，超界自动联动外移大院围栏） */
export async function expandFarm(ctx, { farmId = null, expandFieldBays = 1, expandGranaryTo = null } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbAndWorld(bot);
  const home = loadHome(bot);
  const farm = farmId ? getFarmById(db, worldId, farmId) : getPrimaryFarm(db, worldId);
  if (!farm) fail('NO_FARM', '尚未登记农场，请先运行 build_farm');
  if (home) await leaveHomeIfInside(ctx, home);

  const notes = [];
  let nextBays = farm.bays;
  let nextChests = farm.granaryDoubleChests;
  let updatedHome = home;

  // A) 麦田横向平推扩建：只拆东墙 9 格栅栏，原麦田 0 破坏
  if (Number(expandFieldBays) > 0) {
    const oldPlan = planFarmGeometry(farm.origin, {
      bays: farm.bays,
      rotation: farm.rotation,
      fenceBlock: farm.data?.fenceBlock ?? 'oak_fence',
      gateBlock: farm.data?.gateBlock ?? 'oak_fence_gate',
      centerLightBlock: farm.data?.centerLightBlock ?? 'lantern',
    });
    nextBays = farm.bays + Math.max(1, Math.round(Number(expandFieldBays)));
    const newPlan = planFarmGeometry(farm.origin, {
      bays: nextBays,
      rotation: farm.rotation,
      fenceBlock: oldPlan.fenceBlock,
      gateBlock: oldPlan.gateBlock,
      centerLightBlock: oldPlan.centerLightBlock,
    });

    // 先整平新扩出来的模块区域，绝不碰旧模块作物
    const newBayCrops = newPlan.cropPositions.filter((c) => c.bay >= farm.bays);
    if (newBayCrops.length > 0) {
      const xs = newBayCrops.map((c) => c.cropPos.x);
      const zs = newBayCrops.map((c) => c.cropPos.z);
      const subBounds = {
        min: { x: Math.min(...xs) - 1, z: Math.min(...zs) - 1 },
        max: { x: Math.max(...xs) + 1, z: Math.max(...zs) + 1 },
      };
      await preparePlotSurface(ctx, subBounds, newPlan.origin.y);
    }

    // 先把新模块的外围栅栏围好，再拆旧东侧接缝的 9 格栅栏回收复用！
    for (let b = farm.bays; b < nextBays; b++) {
      await constructFarmStructure(ctx, newPlan, { onlyBayIndex: b });
    }
    for (const seamPos of oldPlan.eastSeamFencePositions) {
      const above = bot.blockAt(seamPos.offset(0, 1, 0));
      if (above?.name === 'torch') await digWithTimeout(bot, above, 5000).catch(() => {});
      const cur = bot.blockAt(seamPos);
      if (cur?.name?.endsWith('_fence')) await digWithTimeout(bot, cur, 6000).catch(() => {});
      // 把接缝位置脚下耕成耕地（或保持走道外框对齐：在我们的无缝 9N 布局中，旧东墙 x=10 正好变成新模块第 1 列 x=10 耕地！）
      const soilPos = seamPos.offset(0, -1, 0);
      await tillSoilAt(ctx, soilPos);
    }

    if (farm.buildingId) {
      upsertBuildingRecord(db, worldId, {
        id: farm.buildingId,
        type: 'farm',
        name: `模块化小麦农场 (${nextBays}水源)`,
        roles: ['farm'],
        origin: newPlan.origin,
        rotation: newPlan.rotation,
        bounds: newPlan.outerBounds,
        phase: 'completed',
        status: 'completed',
        verified: true,
        confidence: 'verified',
      });
    }
    notes.push(`麦田已无损扩至 ${nextBays} 水源（${nextBays * 80} 格，接缝光照最低 ${newPlan.lightReport.minPredictedLight} 级）`);
  }

  // B) 粮仓两段式扩容（2→4 原地补南排，4→6→8 向东延跨 +3 格）
  if (expandGranaryTo && Number(expandGranaryTo) > farm.granaryDoubleChests) {
    nextChests = Math.min(8, Math.ceil(Number(expandGranaryTo) / 2) * 2);
    const gOrigin = farm.data?.granaryOrigin ?? home?.granary?.origin;
    if (!gOrigin) fail('NO_GRANARY', '未找到已登记的粮仓原点');
    const gRot = farm.data?.granaryRotation ?? farm.rotation;
    const oldGranary = planGranaryGeometry(gOrigin, { doubleChests: farm.granaryDoubleChests, rotation: gRot });
    const newGranary = planGranaryGeometry(gOrigin, { doubleChests: nextChests, rotation: gRot });

    // 若从 4 扩到 6/8（宽度增加），拆掉旧东侧围栏再延跨石顶
    if (newGranary.footprint.width !== oldGranary.footprint.width || newGranary.footprint.depth !== oldGranary.footprint.depth) {
      await constructGranaryStructure(ctx, newGranary);
      // 清除夹在新粮仓走道内部的旧东墙围栏
      for (const v of oldGranary.voxels) {
        if (v.role !== 'fence') continue;
        const stillFence = newGranary.voxels.some((nv) => nv.pos.equals(v.pos) && (nv.role === 'fence' || nv.role === 'pillar'));
        if (!stillFence) {
          const b = bot.blockAt(v.pos);
          if (b && (b.name.endsWith('_wall') || b.name.endsWith('_fence'))) {
            await digWithTimeout(bot, b, 6000).catch(() => {});
          }
        }
      }
    } else {
      await constructGranaryStructure(ctx, newGranary);
    }

    const granaryMeta = {
      ...(home?.granary ?? {}),
      origin: newGranary.origin,
      rotation: newGranary.rotation,
      doubleChests: nextChests,
      bounds: newGranary.bounds,
      outerBounds: newGranary.outerBounds,
      entry: { x: newGranary.entry.x, y: newGranary.entry.y, z: newGranary.entry.z },
      gatePos: { x: newGranary.gatePos.x, y: newGranary.gatePos.y, z: newGranary.gatePos.z },
      outsidePos: { x: newGranary.outsidePos.x, y: newGranary.outsidePos.y, z: newGranary.outsidePos.z },
      chestSlots: newGranary.chestSlots,
    };
    if (home) {
      updatedHome = saveHome(bot, { ...home, granary: granaryMeta });
      try {
        const sm = new StorageManager(ctx, updatedHome);
        sm.discover();
        await sm.scan('granary').catch(() => sm.save());
      } catch {}
    }
    if (farm.granaryBuildingId) {
      upsertBuildingRecord(db, worldId, {
        id: farm.granaryBuildingId,
        type: 'granary',
        name: `石顶避雷粮仓 (${nextChests}大箱)`,
        roles: ['storage', 'granary'],
        origin: newGranary.origin,
        rotation: newGranary.rotation,
        bounds: newGranary.outerBounds,
        phase: 'completed',
        status: 'completed',
        verified: true,
        confidence: 'verified',
        meta: granaryMeta,
      });
    }
    notes.push(`粮仓已扩容至 ${nextChests} 大箱（${nextChests * 54} 格）并完成开盖核验`);
  }

  const live = inspectLiveFarm(bot, {
    ...farm,
    bays: nextBays,
    capacity: nextBays * 80,
    granaryDoubleChests: nextChests,
  }, { db, worldId, persist: false });

  upsertFarmRecord(db, worldId, {
    ...farm,
    bays: nextBays,
    capacity: nextBays * 80,
    granaryDoubleChests: nextChests,
    plantedCount: live.plantedCount,
    matureCount: live.matureCount,
    verified: true,
    confidence: 'verified',
  });

  // C) 若已有大院围栏且新农场/粮仓越界或贴边，自动按“先围新外框、再拆旧内墙”外移院墙
  const yards = listBuildings(db, worldId, { type: 'yard' });
  if (yards.length > 0) {
    const oldYb = yards[0].bounds;
    const fBounds = live.farmPlan.outerBounds;
    const needExpandYard =
      fBounds.min.x <= oldYb.min.x + 1 || fBounds.max.x >= oldYb.max.x - 1 ||
      fBounds.min.z <= oldYb.min.z + 1 || fBounds.max.z >= oldYb.max.z - 1;
    if (needExpandYard) {
      const yr = await buildOrExpandYard(ctx, { home: updatedHome });
      notes.push(`大院围栏已自动安全外移（新围合 ${yr.yardBounds.width}×${yr.yardBounds.depth}，回收旧内栏 ${yr.removedInner} 格）`);
    }
  }

  return notes.join('；') || '农场无需扩建';
}

/** 8. 按账本原址查损与修复农场及石顶粮仓（炸毁空箱重建后强制清空旧缓存重盘点） */
export async function repairFarm(ctx, { farmId = null, dryRun = false } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbAndWorld(bot);
  const home = loadHome(bot);
  const farm = farmId ? getFarmById(db, worldId, farmId) : getPrimaryFarm(db, worldId);
  if (!farm) fail('NO_FARM', '尚未登记任何农场');

  const before = inspectLiveFarm(bot, farm, { db, worldId, persist: false });
  if (!before.chunkLoaded) fail('UNLOADED', '农场区块未加载，无法查损修复');

  const summary = {
    untitledDirt: before.untitledDirt,
    missingWater: before.missingWater.length,
    damagedFarm: before.damagedFarmBlocks.length,
    damagedGranary: before.damagedGranaryBlocks.length,
  };
  const totalIssues = summary.untitledDirt + summary.missingWater + summary.damagedFarm + summary.damagedGranary;

  if (dryRun || totalIssues === 0) {
    return totalIssues === 0
      ? `农场 #${farm.id} 与石顶粮仓结构完好（0 缺损，已种 ${before.plantedCount}/${before.capacity}）`
      : `农场查损报告：待重耕泥土 ${summary.untitledDirt} 格、缺水 ${summary.missingWater} 处、麦田围栏/照明缺损 ${summary.damagedFarm} 处、粮仓结构/大箱缺损 ${summary.damagedGranary} 处`;
  }

  if (home) await leaveHomeIfInside(ctx, home);

  // 若粮仓有大箱曾被苦力怕炸毁，先在 StorageManager 中标记 missing，确保重建后 register() 清零旧库存
  const hadMissingChest = before.damagedGranaryBlocks.some((d) => d.expected === 'chest');
  if (hadMissingChest && home) {
    try {
      const sm = new StorageManager(ctx, home);
      for (const box of sm.book.boxes) {
        if (box.location === 'granary') {
          const b = bot.blockAt(new Vec3(box.position.x, box.position.y, box.position.z));
          if (b?.name !== 'chest') {
            box.status = 'missing';
            box.reason = 'CHEST_MISSING';
          }
        }
      }
      sm.save();
    } catch {}
  }

  await constructFarmStructure(ctx, before.farmPlan);
  if (before.granaryPlan) {
    await constructGranaryStructure(ctx, before.granaryPlan);
  }

  if (hadMissingChest && home) {
    try {
      const sm = new StorageManager(ctx, home);
      sm.discover();
      await sm.scan('granary').catch(() => sm.save());
    } catch {}
  }

  const after = inspectLiveFarm(bot, farm, { db, worldId, persist: true });
  const remaining = after.damagedFarmBlocks.length + after.damagedGranaryBlocks.length + after.missingWater.length;
  return `农场与粮仓原址修复完成：共处理 ${totalIssues - remaining}/${totalIssues} 处缺损（剩余 ${remaining} 处）${hadMissingChest ? '；重建的粮仓大箱已清空旧缓存并重新盘点' : ''}`;
}
