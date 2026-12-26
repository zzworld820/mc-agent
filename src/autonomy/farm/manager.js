// FarmManager：农场长期状态持久化、现场核验（成熟率 mature/planted、缺水、夜间低光照、损毁）、
// 600s 周期巡检防重派工、区块卸载延后保护、以及对接 hunt.js foodSource 的庄园自给供餐器。
import { Vec3 } from 'vec3';
import { countItem, craftVerified } from '../../actions/helpers.js';
import { getDefaultDb } from '../../v2/db.js';
import {
  getFarmById,
  getPrimaryFarm,
  listDueFarms,
  markFarmInspectionState,
  upsertFarmRecord,
} from '../../v2/estateState.js';
import { computeWorldId } from '../../v2/worldState.js';
import { getActiveV2 } from '../../v2/scheduler.js';
import { loadHome } from '../homeStore.js';
import { StorageManager } from '../storage/manager.js';
import { planFarmGeometry, planGranaryGeometry } from './blueprint.js';

export const DEFAULT_INSPECT_INTERVAL_MS = 600 * 1000; // 10 分钟首次/常规巡检间隔
export const UNLOADED_RETRY_MS = 120 * 1000;           // 区块未加载延后 2 分钟复查

/**
 * 现场只读复核指定农场的作物、耕地、水源、照明与围栏/粮仓结构完整度：
 * - 若区块未加载，绝不误报损毁或虚报成熟，标记 confidence='unknown'。
 */
export function inspectLiveFarm(bot, farmRecord, { db = null, worldId = null, persist = true } = {}) {
  const conn = db ?? getActiveV2()?.db ?? getDefaultDb();
  const wId = worldId ?? farmRecord?.worldId ?? getActiveV2()?.worldId ?? computeWorldId({ dimension: bot?.game?.dimension });
  const farm = typeof farmRecord === 'number' ? getFarmById(conn, wId, farmRecord) : (farmRecord ?? getPrimaryFarm(conn, wId));
  if (!farm) return { exists: false, reason: 'NO_FARM' };

  const farmPlan = planFarmGeometry(farm.origin, {
    bays: farm.bays,
    rotation: farm.rotation,
    fenceBlock: farm.data?.fenceBlock ?? 'oak_fence',
    gateBlock: farm.data?.gateBlock ?? 'oak_fence_gate',
    centerLightBlock: farm.data?.centerLightBlock ?? 'lantern',
  });

  const probe = bot?.blockAt?.(new Vec3(farm.origin.x, farm.origin.y, farm.origin.z));
  if (!probe) {
    if (persist && conn) {
      markFarmInspectionState(conn, farm.id, {
        inspectPending: false,
        nextInspectAt: Date.now() + UNLOADED_RETRY_MS,
        confidence: 'unknown',
      });
    }
    return {
      exists: true,
      farmId: farm.id,
      chunkLoaded: false,
      confidence: 'unknown',
      bays: farm.bays,
      capacity: farm.capacity,
      plantedCount: farm.plantedCount,
      matureCount: farm.matureCount,
      maturityRatio: farm.plantedCount > 0 ? farm.matureCount / farm.plantedCount : 0,
      coverageRatio: farm.capacity > 0 ? farm.plantedCount / farm.capacity : 0,
    };
  }

  let plantedCount = 0;
  let matureCount = 0;
  let emptyFarmland = 0;
  let untitledDirt = 0;
  let dryFarmland = 0;
  const matureCells = [];
  const plantableCells = [];
  const needTillCells = [];
  const lowLightCells = [];

  // 统计现场真实存活的光源方块（灯笼/南瓜灯/萤石=15级，火把=14级；若光源被毁立刻反映到光照暗格检测中）
  const activeWorldLights = [];
  for (const cl of farmPlan.centerLightPositions) {
    const b = bot.blockAt(cl.pos);
    if (b && ['lantern', 'jack_o_lantern', 'glowstone', 'sea_lantern', 'shroomlight'].includes(b.name)) {
      activeWorldLights.push({ pos: cl.pos, level: 15 });
    } else if (b && (b.name === 'torch' || b.name === 'wall_torch')) {
      activeWorldLights.push({ pos: cl.pos, level: 14 });
    }
  }
  for (const tl of farmPlan.torchPositions) {
    const b = bot.blockAt(tl.pos);
    if (b && (b.name === 'torch' || b.name === 'wall_torch' || b.name === 'lantern')) {
      activeWorldLights.push({ pos: tl.pos, level: b.name === 'lantern' ? 15 : 14 });
    }
  }

  for (const c of farmPlan.cropPositions) {
    const soil = bot.blockAt(c.soilPos);
    const crop = bot.blockAt(c.cropPos);
    if (crop?.name === 'wheat') {
      plantedCount++;
      const age = Number(crop.getProperties?.().age ?? 0);
      if (age >= 7) {
        matureCount++;
        matureCells.push(c);
      }
    } else if (soil?.name === 'farmland') {
      emptyFarmland++;
      plantableCells.push(c);
    } else {
      untitledDirt++;
      needTillCells.push(c);
    }

    if (soil?.name === 'farmland' && soil.getProperties?.().moisture !== undefined && Number(soil.getProperties().moisture) === 0) {
      dryFarmland++;
    }

    // 优先使用服务端区块光照（注意 prismarine-block 的 block.light 是方块自身发光度而非环境光照，不能误读！）
    let actualLight = typeof bot.world?.getBlockLight === 'function' ? bot.world.getBlockLight(c.cropPos) : null;
    if (typeof actualLight !== 'number') {
      actualLight = 0;
      for (const s of activeWorldLights) {
        const dist = Math.abs(c.cropPos.x - s.pos.x) + Math.abs(c.cropPos.y - s.pos.y) + Math.abs(c.cropPos.z - s.pos.z);
        const val = s.level - dist;
        if (val > actualLight) actualLight = val;
      }
    }
    if (actualLight < 9) {
      lowLightCells.push({ pos: c.cropPos, light: actualLight });
    }
  }

  const missingWater = [];
  for (const w of farmPlan.waterPositions) {
    const b = bot.blockAt(w.soilPos);
    const hasWater = b?.name === 'water' || b?.getProperties?.().waterlogged === true;
    if (!hasWater) missingWater.push(w.soilPos);
  }

  const damagedFarmBlocks = [];
  for (const f of farmPlan.fencePositions) {
    const b = bot.blockAt(f.pos);
    if (!b?.name?.endsWith('_fence')) damagedFarmBlocks.push({ pos: f.pos, expected: farmPlan.fenceBlock, actual: b?.name });
  }
  const gateB = bot.blockAt(farmPlan.gatePos);
  if (!gateB?.name?.endsWith('_fence_gate')) {
    damagedFarmBlocks.push({ pos: farmPlan.gatePos, expected: farmPlan.gateBlock, actual: gateB?.name });
  }
  for (const cl of farmPlan.centerLightPositions) {
    const b = bot.blockAt(cl.pos);
    if (!b || !['lantern', 'jack_o_lantern', 'glowstone', 'torch'].includes(b.name)) {
      damagedFarmBlocks.push({ pos: cl.pos, expected: cl.block, actual: b?.name });
    }
  }

  const damagedGranaryBlocks = [];
  let granaryPlan = null;
  if (farm.data?.granaryOrigin) {
    granaryPlan = planGranaryGeometry(farm.data.granaryOrigin, {
      doubleChests: farm.granaryDoubleChests,
      rotation: farm.data.granaryRotation ?? farm.rotation,
      includeLightningRod: Boolean(farm.data.hasLightningRod ?? true),
    });
    for (const v of granaryPlan.voxels) {
      if (v.optional && !farm.data?.hasLightningRod) continue;
      const b = bot.blockAt(v.pos);
      const ok =
        v.role === 'gate' ? b?.name?.endsWith('_fence_gate') :
        v.role === 'fence' ? (b?.name?.endsWith('_wall') || b?.name?.endsWith('_fence')) :
        b?.name === v.block;
      if (!ok) damagedGranaryBlocks.push({ pos: v.pos, expected: v.block, role: v.role, actual: b?.name });
    }
  }

  // 成熟率严格按 matureCount / plantedCount 计算（绝不把未播种空地算成未熟）
  const maturityRatio = plantedCount > 0 ? matureCount / plantedCount : 0;
  const coverageRatio = farmPlan.capacity > 0 ? plantedCount / farmPlan.capacity : 0;

  if (persist && conn) {
    upsertFarmRecord(conn, wId, {
      ...farm,
      plantedCount,
      matureCount,
      verified: true,
      confidence: 'verified',
    });
  }

  return {
    exists: true,
    farmId: farm.id,
    name: farm.name,
    chunkLoaded: true,
    confidence: 'verified',
    bays: farm.bays,
    capacity: farmPlan.capacity,
    plantedCount,
    matureCount,
    emptyFarmland,
    untitledDirt,
    dryFarmland,
    maturityRatio,
    maturityPercent: Math.round(maturityRatio * 100),
    coverageRatio,
    coveragePercent: Math.round(coverageRatio * 100),
    missingWater,
    lowLightCells,
    damagedFarmBlocks,
    damagedGranaryBlocks,
    granaryDoubleChests: farm.granaryDoubleChests,
    matureCells,
    plantableCells,
    needTillCells,
    farmPlan,
    granaryPlan,
    stats: farm.stats ?? {},
  };
}

/**
 * 根据当前口粮储备动态计算收割成熟率门槛（落实 Codex 评审第七.3 节）：
 * - 紧急饥饿（饱食度 <= 8 且无现成口粮）：有 1 株熟麦即可应急收割；
 * - 食物储备不足（总面包折算 < 10）：成熟率 >= 40% 即可收割；
 * - 常规生产：成熟率 >= 80% 收割；
 * - 粮仓已满（且非紧急自用）：暂停常规收割，提示先做面包或扩建粮仓。
 */
export function evaluateHarvestPolicy(bot, home, report) {
  const bagBread = countItem(bot, 'bread');
  const bagWheat = countItem(bot, 'wheat');
  let storedBread = 0;
  let storedWheat = 0;
  let granaryFull = false;

  if (home) {
    try {
      const sm = new StorageManager({ bot, signal: null, details: {}, log() {} }, home);
      storedBread = sm.query('bread').storage;
      storedWheat = sm.query('wheat').storage;
      const gBoxes = sm.book.boxes.filter((b) => b.location === 'granary' && b.status === 'ok');
      if (gBoxes.length > 0 && gBoxes.every((b) => b.used >= b.capacity)) {
        granaryFull = true;
      }
    } catch {}
  }

  const totalBreadEquiv = bagBread + storedBread + Math.floor((bagWheat + storedWheat) / 3);
  const emergencyHunger = (bot.food ?? 20) <= 8 && (bagBread + storedBread) === 0;

  if (report.plantedCount === 0) {
    return { shouldHarvest: false, mode: 'empty_field', threshold: 0.8, totalBreadEquiv, granaryFull };
  }
  if (emergencyHunger && report.matureCount >= 1 && bot.inventory.emptySlotCount() > 0) {
    return { shouldHarvest: true, mode: 'emergency_hunger', threshold: 0, totalBreadEquiv, granaryFull };
  }
  if (granaryFull) {
    return { shouldHarvest: false, mode: 'granary_full', threshold: 0.8, totalBreadEquiv, granaryFull };
  }
  const threshold = totalBreadEquiv < 10 ? 0.4 : 0.8;
  const mode = totalBreadEquiv < 10 ? 'low_reserve' : 'normal';
  return {
    shouldHarvest: report.matureCount > 0 && report.maturityRatio >= threshold,
    mode,
    threshold,
    totalBreadEquiv,
    granaryFull,
  };
}

/** 供 V2 scheduler 1 秒定时器调用：检查到期需巡检的农场（防重派工、尊重急停） */
export function checkDueFarmInspections(db, worldId, { now = Date.now(), hasActiveFarmTask = false } = {}) {
  if (hasActiveFarmTask) return [];
  return listDueFarms(db, worldId, now);
}

/**
 * 构造对接 hunt.js foodSource(home, farmProvider) 的农场供餐提供器：
 * 优先分清：1) 粮仓/基地现成面包 → 2) 可加工小麦搓面包 → 3) 紧急成熟小麦；均不满足时返回 available=false 回退野外狩猎。
 */
export function createFarmFoodProvider({ processFoodFn, harvestWheatFn } = {}) {
  return {
    name: 'farm',
    available(home, bot = null) {
      if (!home?.granary) return false;
      const v2 = getActiveV2();
      const b = bot ?? home?._bot ?? null;
      try {
        const sm = b
          ? new StorageManager({ bot: b, signal: null, details: {}, log() {} }, home)
          : new StorageManager({ bot: { registry: { itemsByName: {}, foodsByName: {} }, inventory: { items: () => [] } }, signal: null, details: {}, log() {} }, home);
        const bread = sm.query('bread').total;
        const wheat = sm.query('wheat').total;
        if (bread >= 2 || wheat >= 3) return true;
        if (v2?.db) {
          const farm = getPrimaryFarm(v2.db, v2.worldId);
          if (farm && (farm.matureCount >= 3 || (farm.stats?.totalWheatHarvested ?? 0) >= 3 || (farm.stats?.selfMadeBread ?? 0) >= 1)) {
            return true;
          }
        }
      } catch {}
      return false;
    },
    async run(ctx, opts = {}) {
      if (opts.dry_run) {
        return { allowed: true, source: 'farm', message: '庄园粮仓储备充足，可直接取粮或制作面包无需外出打猎' };
      }
      const beforeBread = countItem(ctx.bot, 'bread');
      const targetBread = Math.max(4, beforeBread + Number(opts.count ?? 6));
      let msg = '已从庄园粮仓补充口粮';
      if (processFoodFn) {
        try {
          msg = await processFoodFn(ctx, { targetBread, reserveWheat: 0, pocketBread: targetBread });
        } catch (err) {
          if (err.reason !== 'INSUFFICIENT_WHEAT') throw err;
          if (harvestWheatFn) {
            await harvestWheatFn(ctx, { forceIfLowReserve: true });
            msg = await processFoodFn(ctx, { targetBread, reserveWheat: 0, pocketBread: targetBread });
          }
        }
      }
      const received = Math.max(0, countItem(ctx.bot, 'bread') - beforeBread);
      return { source: 'farm', received, returned: true, message: msg };
    },
  };
}
