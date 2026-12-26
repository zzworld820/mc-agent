// 通用建筑管理模块 BuildingManager（支撑「麦风庄舍」homestead_wheatwind 等多阶段复杂双层木石建筑）：
// - 10 阶段生存/创造双模式施工：勘察 -> 备料 -> 地基 -> 一楼 -> 楼梯与二层楼板 -> 二楼 -> 屋顶 -> 撤台 -> 入住验收 -> 装修；
// - 材料按部位硬约束（结构柱/墙/楼梯缺料暂停保存断点，严禁拿泥土糊；缺玻璃可选临时封窗；花草地毯百叶窗可延期装修）；
// - 高处自动外墙搭台与自顶向下安全撤台，天黑/低血/遇怪先安全落地再返回旧安全屋（新屋未通过入住验收前绝不半夜睡工地）；
// - 跨日/重启断点续建（现场已放方块自动核认计入进度，严格遵守 V2 急停锁）；
// - 原址查损修复与三方比对改建（旧蓝图 vs 新蓝图 vs 现场，绝不擅拆玩家改动或有物资箱子）；
// - 双屋共存：验收后可切换默认住宅（primary_residence），同时完整保留旧 5×6 安全屋作为矿井入口（mine_head）与仓储归属。
import pathfinder from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { countItem, digWithTimeout, goTo, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { getDefaultDb } from '../../v2/db.js';
import {
  getBuildingById,
  getBuildingByKey,
  listBuildings,
  makeBuildingKey,
  switchPrimaryResidenceBuilding,
  upsertBuildingRecord,
} from '../../v2/estateState.js';
import { computeWorldId } from '../../v2/worldState.js';
import { getActiveV2 } from '../../v2/scheduler.js';
import {
  blockToItemName,
  instantiateBlueprint,
  listBlueprints,
  loadBlueprint,
} from '../blueprints.js';
import { loadHome, loadMineHome, saveHome } from '../homeStore.js';
import { air, hazard, key, solid } from '../mining/survey.js';
import { StorageManager } from '../storage/manager.js';
import { plant } from '../terrain/manager.js';
import { collectOccupiedBuildingBoxes, planEstateLayout } from '../estate/yard.js';
import { leaveHomeIfInside } from '../skills/homeDoor.js';
import { goHome } from '../skills/shelter.js';
import { blockMatchesSpec, isAirOrReplaceablePlant, placeBlockWithState } from './statePlacer.js';
import { buildScaffoldForTarget, descendSafelyFromHeight, removeBuildingScaffolds } from './scaffold.js';

const { goals } = pathfinder;

export const CONSTRUCTION_PHASES = [
  'foundation',
  'floor1',
  'stairs',
  'floor2_deck',
  'floor2',
  'roof',
  'remove_scaffold',
  'habitable',
  'basement_workshop',
  'decorate',
];

const FOUNDATION_APPROVED = ['cobblestone', 'stone_bricks'];

function getDbWorld(bot) {
  const v2 = getActiveV2();
  const db = v2?.db ?? getDefaultDb();
  const worldId = v2?.worldId ?? computeWorldId({ dimension: bot?.game?.dimension });
  return { db, worldId, v2 };
}

function isCreative(bot) {
  return bot?.game?.gameMode === 'creative';
}

function shouldEmergencyRetreat(bot) {
  if (isCreative(bot)) return null;
  if ((bot.health ?? 20) < 12) return 'LOW_HEALTH';
  const tod = bot.time?.timeOfDay;
  if (typeof tod === 'number' && tod >= 12300) return 'DUSK';
  const hostile = Object.values(bot.entities ?? {}).find((e) =>
    e.position &&
    (e.kind === 'Hostile mobs' || e.type === 'hostile' || e.name === 'creeper') &&
    e.position.distanceTo(bot.entity.position) < (e.name === 'creeper' ? 10 : 7),
  );
  if (hostile) return `HOSTILE_NEARBY:${hostile.name}`;
  return null;
}

/** 为体素附加部位级合法替代规则（如地基圆石/石砖互替；墙体/立柱/楼梯严禁泥土替代！） */
function enrichVoxelSpec(voxel, { allowTempWindowSeal = false } = {}) {
  if (voxel.role === 'foundation' && FOUNDATION_APPROVED.includes(voxel.block)) {
    return { ...voxel, alternatives: FOUNDATION_APPROVED };
  }
  if (voxel.role === 'window' && voxel.block === 'glass_pane' && allowTempWindowSeal) {
    return { ...voxel, alternatives: ['glass_pane', 'birch_planks', 'spruce_trapdoor'] };
  }
  // 简易安全屋（无显式 block 名）保留木板/圆石传统规则
  if (!voxel.block && (voxel.role === 'wall' || voxel.role === 'roof')) {
    return { ...voxel, block: 'spruce_planks', itemName: 'spruce_planks', alternatives: ['oak_planks', 'birch_planks', 'cobblestone'] };
  }
  return voxel;
}

/** 按施工力学顺序对阶段内的体素排序：由低到高（Y 升序），同层优先支柱/实心结构、再楼梯/屋顶、最后附着火把/挂灯/门床 */
function sortVoxelsForConstruction(voxels) {
  const priorityOf = (v) => {
    if (v.block === 'lantern' && v.state?.hanging) return 6; // 挂灯必须等上层梁放完
    if (v.block === 'wall_torch' || v.block === 'torch' || v.block?.endsWith('_carpet') || v.block?.endsWith('_pressure_plate')) return 5;
    if (v.block === 'poppy' || v.block === 'dandelion') return 5;
    if (v.block?.endsWith('_trapdoor')) return 4;
    if (v.block?.endsWith('_door') || v.block?.endsWith('_bed')) return 3;
    if (v.block?.endsWith('_stairs') || v.block?.endsWith('_slab') || v.block === 'glass_pane') return 2;
    return 1;
  };
  return [...voxels].sort((a, b) => {
    // 挂灯需要头顶参考面：若同一阶段内有梁，按优先级靠后；跨层按 Y 升序（挂灯所在阶段 habitable 在梁之后，天然已具备顶梁）
    if (a.pos.y !== b.pos.y) return a.pos.y - b.pos.y;
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    if (a.pos.z !== b.pos.z) return a.pos.z - b.pos.z;
    return a.pos.x - b.pos.x;
  });
}

/** 1. 只读选址与占地冲突预览 */
export function previewBuilding(bot, {
  blueprintId = 'homestead_wheatwind',
  origin = null,
  rotation = 0,
  scaffoldMargin = 2,
} = {}) {
  const bp = loadBlueprint(blueprintId);
  const home = loadHome(bot);
  let resolvedOrigin = origin;
  let resolvedRotation = rotation;
  let estateLayout = null;

  if (!resolvedOrigin) {
    estateLayout = planEstateLayout(bot, {
      home,
      target: 'building',
      blueprintId,
      preferRotation: rotation != null ? rotation : null,
    });
    if (!estateLayout.ok) {
      return {
        ok: false,
        reason: estateLayout.reason,
        blueprintId,
        rejections: estateLayout.rejections,
      };
    }
    resolvedOrigin = estateLayout.buildingPlan.origin;
    resolvedRotation = estateLayout.buildingPlan.rotation;
  }

  const plan = instantiateBlueprint(bp, new Vec3(resolvedOrigin.x, resolvedOrigin.y, resolvedOrigin.z), resolvedRotation);
  const workBounds = {
    min: {
      x: plan.outerBounds.min.x - scaffoldMargin,
      y: plan.outerBounds.min.y,
      z: plan.outerBounds.min.z - scaffoldMargin,
    },
    max: {
      x: plan.outerBounds.max.x + scaffoldMargin,
      y: plan.outerBounds.max.y + 2,
      z: plan.outerBounds.max.z + scaffoldMargin,
    },
  };

  // 检查是否与已有登记建筑冲突，以及现场是否有不明非自然方块
  const occupied = collectOccupiedBuildingBoxes(bot, { home }).filter((b) =>
    !(b.min.x === plan.outerBounds.min.x && b.min.z === plan.outerBounds.min.z),
  );
  const buildingConflicts = occupied.filter((b) => !(
    plan.outerBounds.max.x + 2 < b.min.x ||
    plan.outerBounds.min.x - 2 > b.max.x ||
    plan.outerBounds.max.z + 2 < b.min.z ||
    plan.outerBounds.min.z - 2 > b.max.z
  ));

  const fieldConflicts = [];
  for (const v of plan.voxels) {
    const cur = bot.blockAt(v.pos);
    if (!cur) continue;
    // Y<=0 地基与地下层原本就是天然泥土/草方块/石层，属于正常整地与地下室开挖对象，不算异物冲突
    if (v.layer <= 0 && /^(grass_block|dirt|coarse_dirt|stone|cobblestone|andesite|diorite|granite|deepslate|tuff)$/.test(cur.name)) {
      continue;
    }
    if (!isAirOrReplaceablePlant(cur) && !blockMatchesSpec(cur, enrichVoxelSpec(v))) {
      fieldConflicts.push({ pos: v.pos, existing: cur.name, expected: v.block });
    }
  }

  return {
    ok: buildingConflicts.length === 0 && fieldConflicts.length === 0,
    blueprintId: bp.id,
    name: bp.name,
    version: plan.version,
    origin: plan.origin,
    rotation: plan.rotation,
    rotationDeg: plan.rotation * 90,
    footprint: plan.footprint,
    outerBounds: plan.outerBounds,
    workBounds,
    entrances: plan.entrances,
    stairs: plan.stairs,
    reserve: plan.reserve,
    materials: plan.materials,
    buildingConflicts,
    fieldConflicts: fieldConflicts.slice(0, 20),
    fieldConflictCount: fieldConflicts.length,
    yardBounds: estateLayout?.yardBounds ?? null,
  };
}

/** 2. 精确物料核算（统计总量、现场已就位、待放、背包+仓库可用、挂起任务预留底线与净缺口） */
export function estimateBuildingMaterials(bot, {
  buildingId = null,
  blueprintId = 'homestead_wheatwind',
  origin = null,
  rotation = 0,
  onlyPhase = null,
  includeDecor = false,
} = {}) {
  const { db, worldId, v2 } = getDbWorld(bot);
  const rec = buildingId ? getBuildingById(db, worldId, buildingId) : null;
  const bp = loadBlueprint(rec?.blueprintId ?? blueprintId);
  const resolvedOrigin = rec?.origin ?? origin ?? bot.entity.position.floored();
  const resolvedRot = rec?.rotation ?? rotation;
  const plan = instantiateBlueprint(bp, new Vec3(resolvedOrigin.x, resolvedOrigin.y, resolvedOrigin.z), resolvedRot);

  const total = {};
  const placedOk = {};
  const toPlace = {};
  const deferrableDecor = {};

  for (const rawV of plan.voxels) {
    if (onlyPhase && rawV.phase !== onlyPhase) continue;
    if (rawV.block?.endsWith('_door') && rawV.state?.half === 'upper') continue;
    if (rawV.block?.endsWith('_bed') && rawV.state?.part === 'head') continue;

    const v = enrichVoxelSpec(rawV);
    const item = v.itemName ?? blockToItemName(v.block);
    if (!item) continue;

    total[item] = (total[item] ?? 0) + 1;
    const cur = bot?.blockAt?.(v.pos);
    if (cur && blockMatchesSpec(cur, v)) {
      placedOk[item] = (placedOk[item] ?? 0) + 1;
    } else if (!v.required && !includeDecor && onlyPhase !== 'decorate') {
      deferrableDecor[item] = (deferrableDecor[item] ?? 0) + 1;
    } else {
      toPlace[item] = (toPlace[item] ?? 0) + 1;
    }
  }

  const home = loadHome(bot);
  let sm = null;
  if (home) {
    try { sm = new StorageManager({ bot, signal: null, details: {}, log() {} }, home); } catch {}
  }
  const reservedTotals = v2?.tree ? v2.tree.getReservedItemTotals(worldId) : {};

  const availableBag = {};
  const availableStorage = {};
  const reserved = {};
  const shortfall = {};

  for (const [item, need] of Object.entries(toPlace)) {
    const inBag = countItem(bot, item);
    const inStore = sm ? sm.query(item).storage : 0;
    const resFloor = reservedTotals[item] ?? 0;
    const spendable = Math.max(0, inBag + inStore - resFloor);
    availableBag[item] = inBag;
    availableStorage[item] = inStore;
    if (resFloor > 0) reserved[item] = resFloor;
    if (spendable < need && !isCreative(bot)) {
      shortfall[item] = need - spendable;
    }
  }

  return {
    blueprintId: bp.id,
    name: bp.name,
    origin: plan.origin,
    rotation: plan.rotation,
    onlyPhase,
    total,
    placedOk,
    toPlace,
    deferrableDecor,
    availableBag,
    availableStorage,
    reserved,
    shortfall,
    readyToBuild: Object.keys(shortfall).length === 0,
  };
}

/** 3. 全屋现场巡检与入住验收（区分“安全可入住 habitable”与“全部装修完成 completed”） */
export function inspectBuilding(bot, { buildingId = null, buildingRecord = null } = {}) {
  const { db, worldId } = getDbWorld(bot);
  const rec = buildingRecord ?? (buildingId ? getBuildingById(db, worldId, buildingId) : listBuildings(db, worldId, { type: 'house' }).at(-1));
  if (!rec) fail('NO_BUILDING', '未找到已登记的目标建筑档案');

  const bp = loadBlueprint(rec.blueprintId ?? 'homestead_wheatwind');
  const plan = instantiateBlueprint(bp, new Vec3(rec.origin.x, rec.origin.y, rec.origin.z), rec.rotation);
  const probe = bot?.blockAt?.(new Vec3(rec.origin.x, rec.origin.y, rec.origin.z));

  if (!probe) {
    return {
      buildingId: rec.id,
      name: rec.name,
      chunkLoaded: false,
      confidence: 'unknown',
      status: rec.status,
      phase: rec.phase,
    };
  }

  const missingRequired = [];
  const wrongState = [];
  const missingDecor = [];
  const unexpectedConflicts = [];
  let requiredTotal = 0;
  let requiredOk = 0;
  let decorTotal = 0;
  let decorOk = 0;

  for (const rawV of plan.voxels) {
    const v = enrichVoxelSpec(rawV, { allowTempWindowSeal: Boolean(rec.meta?.allowTempWindowSeal) });
    const actual = bot.blockAt(v.pos);
    if (v.required) requiredTotal++;
    else decorTotal++;

    if (blockMatchesSpec(actual, v, { allowUnpairedChest: false })) {
      if (v.required) requiredOk++;
      else decorOk++;
      continue;
    }

    if (!actual || isAirOrReplaceablePlant(actual)) {
      if (v.required) missingRequired.push({ pos: v.pos, block: v.block, phase: v.phase });
      else missingDecor.push({ pos: v.pos, block: v.block, phase: v.phase });
    } else if (actual.name === v.block || (v.alternatives ?? []).includes(actual.name)) {
      wrongState.push({
        pos: v.pos,
        block: v.block,
        expectedState: v.state,
        actualState: actual.getProperties?.(),
        required: v.required,
      });
    } else {
      unexpectedConflicts.push({
        pos: v.pos,
        expected: v.block,
        actual: actual.name,
        required: v.required,
      });
    }
  }

  // 检查保留净空区（如二楼附魔预留区与楼梯通道）是否被堵死
  const blockedPassages = [];
  if (plan.stairs?.landing) {
    const lFeet = bot.blockAt(plan.stairs.landing);
    const lHead = bot.blockAt(plan.stairs.landing.offset(0, 1, 0));
    if ((lFeet && !air(lFeet)) || (lHead && !air(lHead))) {
      blockedPassages.push({ pos: plan.stairs.landing, reason: 'STAIRS_LANDING_BLOCKED' });
    }
  }
  const mainDoor = plan.doorPos ? bot.blockAt(plan.doorPos) : null;
  const hasDoor = Boolean(mainDoor?.name?.endsWith('_door'));
  const hasBed = (plan.slots.bed ?? []).some((b) => bot.blockAt(new Vec3(b.foot.x, b.foot.y, b.foot.z))?.name?.endsWith('_bed'));
  const hasWorkbench = (plan.slots.crafting_table ?? []).some((p) => bot.blockAt(new Vec3(p.x, p.y, p.z))?.name === 'crafting_table');
  const openableChests = (plan.slots.chest ?? []).filter((p) => {
    const pos = new Vec3(p.x, p.y, p.z);
    return bot.blockAt(pos)?.name === 'chest' && !solid(bot.blockAt(pos.offset(0, 1, 0)));
  }).length;

  const activeScaffolds = (rec.scaffolds ?? []).filter((s) => {
    const b = bot.blockAt(new Vec3(s.x, s.y, s.z));
    return b && b.name === s.material;
  });

  const requiredMistakes = wrongState.filter((w) => w.required).length + unexpectedConflicts.filter((c) => c.required).length;
  const habitableReady =
    missingRequired.length === 0 &&
    requiredMistakes === 0 &&
    blockedPassages.length === 0 &&
    activeScaffolds.length === 0 &&
    hasDoor &&
    hasBed &&
    hasWorkbench;

  const fullyDecorated =
    habitableReady &&
    missingDecor.length === 0 &&
    wrongState.length === 0 &&
    unexpectedConflicts.length === 0;

  const totalVoxels = requiredTotal + decorTotal;
  const totalOk = requiredOk + decorOk;
  const percent = totalVoxels > 0 ? Math.round((totalOk / totalVoxels) * 100) : 100;

  return {
    buildingId: rec.id,
    name: rec.name,
    blueprintId: bp.id,
    chunkLoaded: true,
    confidence: 'verified',
    origin: plan.origin,
    rotation: plan.rotation,
    percent,
    requiredTotal,
    requiredOk,
    decorTotal,
    decorOk,
    habitableReady,
    fullyDecorated,
    facilities: {
      door: hasDoor,
      bed: hasBed,
      crafting_table: hasWorkbench,
      openableChests,
      totalChestSlots: (plan.slots.chest ?? []).length,
    },
    missingRequired,
    wrongState,
    missingDecor,
    unexpectedConflicts,
    blockedPassages,
    activeScaffolds,
    plan,
  };
}

/** 从基地/施工箱分批提取当前阶段缺少的物料（留出至少 4 个空格装工具与回收脚手架） */
async function withdrawBatchMaterials(ctx, neededMap) {
  const { bot } = ctx;
  if (isCreative(bot)) return;
  const home = loadHome(bot);
  if (!home) return;

  const toWithdraw = {};
  for (const [item, count] of Object.entries(neededMap)) {
    const inBag = countItem(bot, item);
    if (inBag < count) {
      toWithdraw[item] = Math.min(count - inBag, 128);
    }
  }
  if (Object.keys(toWithdraw).length === 0) return;

  try {
    const sm = new StorageManager(ctx, home);
    const filtered = {};
    for (const [item, want] of Object.entries(toWithdraw)) {
      const avail = sm.query(item).storage;
      if (avail > 0) filtered[item] = Math.min(want, avail);
    }
    if (Object.keys(filtered).length > 0 && bot.inventory.emptySlotCount() > 3) {
      await sm.withdraw({ items: filtered, allow_partial: true }).catch(() => {});
    }
  } catch {}
}

/** 整平建筑地基 Y=origin.y 平面（Y=0 地基层嵌在地面层，仅清理草木自然土石，遇受保护人工方块立即报告冲突） */
async function prepareBuildingFootprint(ctx, plan) {
  const { bot, signal } = ctx;
  const gb = plan.groundOuterBounds ?? plan.outerBounds;
  const groundY = plan.origin.y;
  for (let z = gb.min.z; z <= gb.max.z; z++) {
    for (let x = gb.min.x; x <= gb.max.x; x++) {
      throwIfAborted(signal);
      const subFloor = new Vec3(x, groundY - 1, z);
      const sb = bot.blockAt(subFloor);
      if (sb && !solid(sb) && !hazard(sb)) {
        await placeBlockWithState(ctx, subFloor, { block: 'cobblestone', alternatives: ['dirt'] });
      }
      for (let y = gb.max.y; y >= groundY; y--) {
        const p = new Vec3(x, y, z);
        const cur = bot.blockAt(p);
        if (!cur || air(cur) || cur.name === 'void_air') continue;
        if (plant(cur.name) || cur.name.endsWith('_leaves') || (y === groundY && /^(grass_block|dirt|coarse_dirt|stone)$/.test(cur.name))) {
          const hasVoxel = plan.voxels.some((v) => v.pos.equals(p));
          if (hasVoxel || y > groundY) {
            await digWithTimeout(bot, cur, 6000).catch(() => {});
          }
        }
      }
    }
  }
}

/** 开挖蓝图内建地下工坊（Stage 3，localY < 0）所需的地下天然土石空间与墙槽 */
async function prepareUndergroundWorkshop(ctx, plan, phaseVoxels) {
  const { bot, signal } = ctx;
  const naturalRe = /^(grass_block|dirt|coarse_dirt|rooted_dirt|stone|cobblestone|andesite|diorite|granite|deepslate|tuff|gravel|clay)$/;
  // 自上而下先挖出地下室内部空气格，再挖出待砌方块格中的异种天然土石
  const airTargets = [...(plan.undergroundAirCells ?? [])].sort((a, b) => b.y - a.y);
  for (const p of airTargets) {
    throwIfAborted(signal);
    const cur = bot.blockAt(p);
    if (cur && !air(cur) && naturalRe.test(cur.name)) {
      await digWithTimeout(bot, cur, 6000).catch(() => {});
    }
  }
  for (const v of phaseVoxels) {
    throwIfAborted(signal);
    const cur = bot.blockAt(v.pos);
    if (cur && !air(cur) && !blockMatchesSpec(cur, enrichVoxelSpec(v)) && naturalRe.test(cur.name)) {
      await digWithTimeout(bot, cur, 6000).catch(() => {});
    }
  }
}

/**
 * 4. 建造、断点续建或装修目标建筑（核心状态机）：
 * - mode = 'start' | 'resume' | 'decorate'
 * - 严格遵守 V2 emergencyPaused 急停锁（急停期间拒绝绕过执行）；
 * - 新屋未达 habitable 前，遇天黑/低血/敌对怪先从高处安全落地，再返回旧 5×6 安全屋！
 */
export async function buildOrResumeBuilding(ctx, {
  buildingId = null,
  blueprintId = 'homestead_wheatwind',
  origin = null,
  rotation = 0,
  mode = 'start',
  onlyPhase = null,
  maxBlocksPerRun = 2500,
  allowTempWindowSeal = false,
  autoSwitchPrimary = false,
  mockApplyState = null,
} = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId, v2 } = getDbWorld(bot);

  if (v2?.emergencyPaused) {
    fail('EMERGENCY_PAUSED', '当前处于玩家急停暂停状态，请先解除急停或明确恢复后再继续建筑施工');
  }

  const oldHome = loadHome(bot);
  const mineHome = loadMineHome(bot) ?? oldHome;

  let rec = buildingId ? getBuildingById(db, worldId, buildingId) : null;
  if (!rec && mode === 'resume') {
    rec = listBuildings(db, worldId, { type: 'house' }).find((b) => b.status === 'in_progress' || b.status === 'planned')
      ?? listBuildings(db, worldId, { type: 'house' }).at(-1)
      ?? null;
  }

  let bp;
  let plan;
  if (rec) {
    bp = loadBlueprint(rec.blueprintId ?? blueprintId);
    plan = instantiateBlueprint(bp, new Vec3(rec.origin.x, rec.origin.y, rec.origin.z), rec.rotation);
  } else {
    const preview = previewBuilding(bot, { blueprintId, origin, rotation });
    if (!preview.ok && preview.buildingConflicts?.length > 0) {
      fail('BUILDING_COLLISION', `选址与既有建筑「${preview.buildingConflicts[0].name}」冲突，请换址或先用 plan_building 预览`);
    }
    if (!preview.ok && preview.fieldConflictCount > 0) {
      const c = preview.fieldConflicts[0];
      fail('CONFLICT_DETECTED', `施工区 (${c.pos.x},${c.pos.y},${c.pos.z}) 存在非自然方块 ${c.existing}，未经确认不自动拆除`);
    }
    if (!preview.origin) {
      fail(preview.reason ?? 'NO_ESTATE_SITE', '附近未找到足够平坦宽敞的住宅施工地块');
    }
    bp = loadBlueprint(blueprintId);
    plan = instantiateBlueprint(bp, new Vec3(preview.origin.x, preview.origin.y, preview.origin.z), preview.rotation);

    rec = upsertBuildingRecord(db, worldId, {
      type: bp.id === 'shelter_basic' ? 'shelter' : 'house',
      name: bp.name ?? bp.id,
      roles: ['storage'],
      blueprintId: bp.id,
      blueprintVersion: plan.version,
      origin: plan.origin,
      rotation: plan.rotation,
      bounds: plan.outerBounds,
      entrances: plan.entrances,
      phase: 'foundation',
      status: 'in_progress',
      meta: { allowTempWindowSeal },
    });
  }

  if (oldHome) await leaveHomeIfInside(ctx, oldHome).catch(() => {});

  const phasesToRun = onlyPhase
    ? [onlyPhase]
    : mode === 'decorate'
      ? ['decorate']
      : CONSTRUCTION_PHASES;

  let scaffolds = [...(rec.scaffolds ?? [])];
  const pendingWindowSwaps = [...(rec.meta?.pendingWindowSwaps ?? [])];
  let placedThisRun = 0;

  if (phasesToRun.includes('foundation')) {
    await prepareBuildingFootprint(ctx, plan);
  }

  for (const phase of phasesToRun) {
    throwIfAborted(signal);
    if (v2?.emergencyPaused) {
      fail('EMERGENCY_PAUSED', '施工途中收到急停指令，已保存进度并暂停');
    }

    if (phase === 'remove_scaffold') {
      const rem = await removeBuildingScaffolds(ctx, plan, scaffolds);
      scaffolds = rem.remaining;
      rec = upsertBuildingRecord(db, worldId, {
        ...rec,
        phase,
        scaffolds,
      });
      continue;
    }

    // 非 decorate 模式下，先跳过非必需的地下三期工坊与四期装饰（优先达成“安全可入住 habitable”）
    if ((phase === 'decorate' || phase === 'basement_workshop') && mode !== 'decorate' && !isCreative(bot)) {
      const extEst = estimateBuildingMaterials(bot, { buildingId: rec.id, onlyPhase: phase, includeDecor: true });
      if (!extEst.readyToBuild) {
        ctx.log(`一期入住核心结构已就绪，扩展阶段 ${phase} 缺 ${Object.keys(extEst.shortfall).slice(0, 4).join('、')}，按计划延期`);
        continue;
      }
    }

    const phaseVoxels = sortVoxelsForConstruction(
      plan.voxels.filter((v) => v.phase === phase),
    );
    if (phaseVoxels.length === 0) continue;

    if (phase === 'basement_workshop') {
      await prepareUndergroundWorkshop(ctx, plan, phaseVoxels);
    }

    // 分批计算本阶段缺口并尝试从基地/施工箱取料
    const phaseNeed = {};
    for (const rawV of phaseVoxels) {
      if (rawV.block?.endsWith('_door') && rawV.state?.half === 'upper') continue;
      if (rawV.block?.endsWith('_bed') && rawV.state?.part === 'head') continue;
      const v = enrichVoxelSpec(rawV, { allowTempWindowSeal });
      if (blockMatchesSpec(bot.blockAt(v.pos), v)) continue;
      const item = v.itemName ?? blockToItemName(v.block);
      phaseNeed[item] = (phaseNeed[item] ?? 0) + 1;
    }
    await withdrawBatchMaterials(ctx, phaseNeed);

    ctx.log(`[${rec.name}] 推进阶段 ${phase}（待核验/放置 ${phaseVoxels.length} 格）`);

    // 多波次递进放置：横梁/挑檐/挂灯可能依赖同阶段内相邻立柱或梁先就位才能获得参考面，最多循环 5 波自动收敛
    let pendingWave = [...phaseVoxels];
    for (let wave = 0; wave < 5 && pendingWave.length > 0; wave++) {
      const deferredNextWave = [];
      let waveProgress = 0;

      for (const rawV of pendingWave) {
        throwIfAborted(signal);
        if (placedThisRun >= maxBlocksPerRun) {
          await descendSafelyFromHeight(ctx, plan, scaffolds);
          const snap = inspectBuilding(bot, { buildingRecord: { ...rec, scaffolds } });
          upsertBuildingRecord(db, worldId, {
            ...rec,
            phase,
            status: 'in_progress',
            scaffolds,
            progress: { percent: snap.percent, requiredOk: snap.requiredOk, requiredTotal: snap.requiredTotal },
          });
          return `本轮分段施工已完成 ${placedThisRun} 块（总进度 ${snap.percent}%），已安全落地保存断点，可随时调用 build_building(mode="resume") 继续`;
        }

        const danger = shouldEmergencyRetreat(bot);
        if (danger) {
          ctx.log(`检测到 ${danger}，保存建筑断点，先从高处安全落地并返回旧安全屋避险`);
          await descendSafelyFromHeight(ctx, plan, scaffolds);
          const snap = inspectBuilding(bot, { buildingRecord: { ...rec, scaffolds } });
          upsertBuildingRecord(db, worldId, {
            ...rec,
            phase,
            status: 'in_progress',
            scaffolds,
            progress: { percent: snap.percent, requiredOk: snap.requiredOk, requiredTotal: snap.requiredTotal },
          });
          if (oldHome) await goHome(ctx, { home: oldHome }).catch(() => {});
          fail(danger.split(':')[0], `施工途中遇到 ${danger}，已保存阶段 ${phase} 进度（${snap.percent}%）并安全撤回旧屋，天亮/补给后可续建`, {
            partial: placedThisRun > 0,
            can_resume: true,
          });
        }

        const v = enrichVoxelSpec(rawV, { allowTempWindowSeal });
        if (blockMatchesSpec(bot.blockAt(v.pos), v)) continue;

        let effectiveSpec = v;
        if (!isCreative(bot) && countItem(bot, v.itemName) === 0) {
          const alt = (v.alternatives ?? []).find((a) => countItem(bot, blockToItemName(a)) > 0);
          if (alt) {
            effectiveSpec = { ...v, block: alt, itemName: blockToItemName(alt) };
            if (v.role === 'window' && alt !== 'glass_pane') {
              pendingWindowSwaps.push({ x: v.pos.x, y: v.pos.y, z: v.pos.z, temp: alt, target: 'glass_pane' });
            }
          } else if (!v.required) {
            continue;
          } else {
            await descendSafelyFromHeight(ctx, plan, scaffolds);
            const est = estimateBuildingMaterials(bot, { buildingId: rec.id, onlyPhase: phase });
            const snap = inspectBuilding(bot, { buildingRecord: { ...rec, scaffolds } });
            upsertBuildingRecord(db, worldId, {
              ...rec,
              phase,
              status: 'in_progress',
              scaffolds,
              progress: { percent: snap.percent, requiredOk: snap.requiredOk, requiredTotal: snap.requiredTotal },
              meta: { ...rec.meta, pendingWindowSwaps },
            });
            const missStr = Object.entries(est.shortfall).slice(0, 6).map(([k, n]) => `${k} ×${n}`).join('、') || `${v.itemName} ×1`;
            fail('INSUFFICIENT_BUILDING_MATERIAL', `阶段 ${phase} 缺少指定建材（${missStr}），严禁用泥土替代结构件；已保存进度（${snap.percent}%），备齐后可 resume 续建`, {
              partial: placedThisRun > 0,
              can_resume: true,
              required: est.toPlace,
              shortfall: est.shortfall,
            });
          }
        }

        let res = await placeBlockWithState(ctx, effectiveSpec.pos, effectiveSpec, {
          sneakAtEdge: effectiveSpec.pos.y >= plan.origin.y + 4,
          mockApplyState,
        });

        // 若因横向邻居尚未放置导致暂时无参考面，或双格门/床等待主格，先留到下一波次
        if (!res.ok && ['NO_REFERENCE_FACE', 'WAIT_LOWER_DOOR', 'WAIT_BED_FOOT'].includes(res.reason) && wave < 4) {
          deferredNextWave.push(rawV);
          continue;
        }

        // 高处够不着或最后波次仍缺参考站位时，自动在外墙搭设临时脚手架再试一次
        if (!res.ok && ['OUT_OF_REACH', 'NO_REFERENCE_FACE'].includes(res.reason) && effectiveSpec.pos.y >= plan.origin.y + 3) {
          const sc = await buildScaffoldForTarget(ctx, plan, effectiveSpec.pos, scaffolds);
          scaffolds = sc.scaffolds;
          if (sc.ok) {
            res = await placeBlockWithState(ctx, effectiveSpec.pos, effectiveSpec, {
              sneakAtEdge: true,
              mockApplyState,
            });
          }
        }

        if (!res.ok) {
          if (res.reason === 'CONFLICT_BLOCK') {
            await descendSafelyFromHeight(ctx, plan, scaffolds);
            upsertBuildingRecord(db, worldId, { ...rec, phase, scaffolds });
            fail('CONFLICT_DETECTED', `坐标 (${effectiveSpec.pos.x},${effectiveSpec.pos.y},${effectiveSpec.pos.z}) 存在未知方块 ${res.block}，已暂停保护现场`, {
              partial: placedThisRun > 0,
              can_resume: true,
              obstacle: effectiveSpec.pos,
            });
          }
          if (!v.required) continue;
          await descendSafelyFromHeight(ctx, plan, scaffolds);
          upsertBuildingRecord(db, worldId, { ...rec, phase, scaffolds });
          fail('PLACEMENT_BLOCKED', `阶段 ${phase} 在 (${effectiveSpec.pos.x},${effectiveSpec.pos.y},${effectiveSpec.pos.z}) 放置 ${effectiveSpec.block} 失败（${res.reason}）`, {
            partial: placedThisRun > 0,
            can_resume: true,
            obstacle: effectiveSpec.pos,
          });
        }

        waveProgress++;
        if (!res.alreadyPlaced && !res.skippedSecondary) {
          placedThisRun++;
        }
      }

      if (deferredNextWave.length > 0 && waveProgress === 0 && wave < 3) {
        // 本波未能通过邻居推进，提前进入最后一波触发脚手架尝试
        wave = 3;
      }
      pendingWave = deferredNextWave;
    }

    rec = upsertBuildingRecord(db, worldId, {
      ...rec,
      phase,
      scaffolds,
      meta: { ...rec.meta, pendingWindowSwaps },
    });
  }

  // 收尾若还有残留脚手架且已完成屋顶，执行撤台
  if (scaffolds.length > 0 && (!onlyPhase || onlyPhase === 'roof' || onlyPhase === 'habitable' || onlyPhase === 'decorate')) {
    const rem = await removeBuildingScaffolds(ctx, plan, scaffolds);
    scaffolds = rem.remaining;
  }

  // 终检与状态定级：区分 habitable（安全可入住）与 completed（全部装修完成）
  const finalReport = inspectBuilding(bot, { buildingRecord: { ...rec, scaffolds } });
  const nextStatus = finalReport.fullyDecorated
    ? 'completed'
    : finalReport.habitableReady
      ? 'habitable'
      : 'in_progress';
  const nextPhase = finalReport.fullyDecorated
    ? 'completed'
    : finalReport.habitableReady
      ? 'habitable'
      : rec.phase;

  rec = upsertBuildingRecord(db, worldId, {
    ...rec,
    phase: nextPhase,
    status: nextStatus,
    scaffolds,
    verified: true,
    confidence: 'verified',
    progress: {
      percent: finalReport.percent,
      requiredOk: finalReport.requiredOk,
      requiredTotal: finalReport.requiredTotal,
      decorOk: finalReport.decorOk,
      decorTotal: finalReport.decorTotal,
    },
    meta: { ...rec.meta, pendingWindowSwaps },
  });

  let switchNote = '';
  if (autoSwitchPrimary && finalReport.habitableReady) {
    await activatePrimaryResidence(ctx, { buildingId: rec.id });
    switchNote = `；已切换为默认起居住宅（原安全屋 ${mineHome?.name ?? ''} 仍保留为矿井入口）`;
  }

  const stateLabel = finalReport.fullyDecorated
    ? '✅全部结构与装修完工'
    : finalReport.habitableReady
      ? `✅已达安全可入住标准（待装修 ${finalReport.missingDecor.length} 项可随时 decorate 补齐）`
      : `施工进行中（尚缺必需项 ${finalReport.missingRequired.length} 处）`;

  return `建筑「${rec.name}」(#${rec.id}) 本轮放置 ${placedThisRun} 块，总进度 ${finalReport.percent}%：${stateLabel}${switchNote}`;
}

/** 5. 切换第二套住宅为默认起居主宅（严格保留旧 5×6 安全屋的矿井入口 mine_head 与庄园粮仓归属） */
export async function activatePrimaryResidence(ctx, { buildingId }) {
  const { bot } = ctx;
  const { db, worldId, v2 } = getDbWorld(bot);
  const report = inspectBuilding(bot, { buildingId });
  if (report.chunkLoaded && !report.habitableReady) {
    fail('NOT_HABITABLE', `建筑「${report.name}」尚未通过安全可入住验收（缺必需方块 ${report.missingRequired.length} 处），晚上仍需返回旧安全屋`);
  }

  const switched = switchPrimaryResidenceBuilding(db, worldId, buildingId);
  const bp = loadBlueprint(switched.blueprintId ?? 'homestead_wheatwind');
  const plan = instantiateBlueprint(bp, new Vec3(switched.origin.x, switched.origin.y, switched.origin.z), switched.rotation);
  const prevHome = loadHome(bot);
  const mineHome = loadMineHome(bot);

  // 构造新住宅的兼容 home 对象，同时保留 granary 与 storageAnchor，且 loadMineHome 仍指向带地下室的旧屋！
  const newHomeRecord = {
    id: plan.id,
    blueprintId: plan.id,
    buildingId: switched.id,
    name: switched.name,
    origin: plan.origin,
    rotation: plan.rotation,
    footprint: plan.footprint,
    doorPos: plan.doorPos,
    outsidePos: plan.outsidePos,
    insidePos: plan.insidePos,
    outDir: plan.outDir,
    slots: plan.slots,
    bounds: plan.bounds,
    outerBounds: plan.outerBounds,
    granary: prevHome?.granary ?? mineHome?.granary ?? null,
  };
  saveHome(bot, newHomeRecord);
  v2?.syncHome?.(newHomeRecord);

  return `已将默认起居住宅切换为「${switched.name}」(#${switched.id})！今后回家休息将前往新宅，下矿仍保留旧安全屋「${mineHome?.name ?? '初级简易安全屋'}」梯井入口`;
}

/** 6. 按账本原址查损与修复（只修缺损与错态方块，绝不误拆玩家新增设施） */
export async function repairBuilding(ctx, { buildingId = null, dryRun = false, mockApplyState = null } = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbWorld(bot);
  const report = inspectBuilding(bot, { buildingId });
  if (!report.chunkLoaded) fail('UNLOADED', '建筑所在区块未加载，请走近后再查损修复');

  const totalDamaged = report.missingRequired.length + report.wrongState.length + report.missingDecor.length;
  if (dryRun || totalDamaged === 0) {
    return totalDamaged === 0
      ? `建筑「${report.name}」(#${report.buildingId}) 结构与状态完好（进度 ${report.percent}%，0 缺损）`
      : `建筑「${report.name}」查损报告：缺必需结构/设施 ${report.missingRequired.length} 处、方块朝向/状态错误 ${report.wrongState.length} 处、缺装饰 ${report.missingDecor.length} 处、未知冲突方块 ${report.unexpectedConflicts.length} 处（不自动拆冲突方块）`;
  }

  // 先拆掉方块名相同但朝向/状态摆歪的方块，再交由 buildOrResumeBuilding 按正确状态补齐
  let fixedWrongState = 0;
  for (const w of report.wrongState) {
    throwIfAborted(signal);
    const cur = bot.blockAt(w.pos);
    if (cur && cur.name === w.block && !/chest|barrel|furnace/.test(cur.name)) {
      await digWithTimeout(bot, cur, 6000).catch(() => {});
      fixedWrongState++;
    }
  }

  await buildOrResumeBuilding(ctx, {
    buildingId: report.buildingId,
    mode: 'resume',
    mockApplyState,
  });

  const after = inspectBuilding(bot, { buildingId: report.buildingId });
  const afterDamaged = after.missingRequired.length + after.wrongState.length;
  return `建筑「${after.name}」原址修复完成：纠正错态 ${fixedWrongState} 处，当前入住必需项残余缺损 ${afterDamaged} 处（总完整度 ${after.percent}%）`;
}

/**
 * 7. 三方比对原址改建（旧版蓝图 vs 新版蓝图 vs 现场实际方块）：
 * - 严格输出 keep / add / replace / remove / conflicts 清单；
 * - 外部或新版图纸中的空气（.）绝不自动拆除不属于旧蓝图的玩家方块；
 * - 有物资的箱子或玩家手动改建块一律列入 conflicts，未显式确认绝不动手拆改。
 */
export async function upgradeBuilding(ctx, {
  buildingId,
  newBlueprintId = null,
  newBlueprintObj = null,
  dryRun = true,
  confirmed = false,
  mockApplyState = null,
} = {}) {
  const { bot, signal } = ctx;
  throwIfAborted(signal);
  const { db, worldId } = getDbWorld(bot);
  const rec = getBuildingById(db, worldId, buildingId);
  if (!rec) fail('NO_BUILDING', `未找到建筑 #${buildingId}`);

  const oldBp = loadBlueprint(rec.blueprintId ?? 'shelter_basic');
  const newBp = newBlueprintObj ?? loadBlueprint(newBlueprintId);
  const originVec = new Vec3(rec.origin.x, rec.origin.y, rec.origin.z);
  const oldPlan = instantiateBlueprint(oldBp, originVec, rec.rotation);
  const newPlan = instantiateBlueprint(newBp, originVec, rec.rotation);

  const oldMap = new Map(oldPlan.voxels.map((v) => [key(v.pos), enrichVoxelSpec(v)]));
  const newMap = new Map(newPlan.voxels.map((v) => [key(v.pos), enrichVoxelSpec(v)]));
  const keyToPos = new Map();
  for (const v of oldPlan.voxels) keyToPos.set(key(v.pos), v.pos);
  for (const v of newPlan.voxels) keyToPos.set(key(v.pos), v.pos);

  // 同时扫描旧/新建筑联合 3D 包围盒内的空气格，确保玩家在室内额外摆放的方块也能被三方比对识别保护
  const unionMinX = Math.min(oldPlan.outerBounds.min.x, newPlan.outerBounds.min.x);
  const unionMaxX = Math.max(oldPlan.outerBounds.max.x, newPlan.outerBounds.max.x);
  const unionMinY = Math.max(originVec.y, Math.min(oldPlan.outerBounds.min.y, newPlan.outerBounds.min.y));
  const unionMaxY = Math.max(oldPlan.outerBounds.max.y, newPlan.outerBounds.max.y);
  const unionMinZ = Math.min(oldPlan.outerBounds.min.z, newPlan.outerBounds.min.z);
  const unionMaxZ = Math.max(oldPlan.outerBounds.max.z, newPlan.outerBounds.max.z);
  for (let y = unionMinY; y <= unionMaxY; y++) {
    for (let z = unionMinZ; z <= unionMaxZ; z++) {
      for (let x = unionMinX; x <= unionMaxX; x++) {
        const p = new Vec3(x, y, z);
        const k = key(p);
        if (!keyToPos.has(k)) keyToPos.set(k, p);
      }
    }
  }
  const allKeys = new Set(keyToPos.keys());

  const keep = [];
  const add = [];
  const replace = [];
  const remove = [];
  const conflicts = [];

  const home = loadHome(bot);
  let sm = null;
  if (home) {
    try { sm = new StorageManager({ bot, signal: null, details: {}, log() {} }, home); } catch {}
  }
  const hasStoredItemsAt = (pos) => {
    if (!sm) return false;
    return sm.book.boxes.some((box) =>
      (box.positions ?? [box.position]).some((p) => p.x === pos.x && p.y === pos.y && p.z === pos.z) &&
      Object.values(box.items ?? {}).some((n) => n > 0),
    );
  };

  for (const k of allKeys) {
    const oldV = oldMap.get(k) ?? null;
    const newV = newMap.get(k) ?? null;
    const pos = (newV ?? oldV)?.pos ?? keyToPos.get(k);
    const live = bot.blockAt(pos);
    if (!live) continue;

    const liveIsAir = isAirOrReplaceablePlant(live);
    const matchesOld = oldV ? blockMatchesSpec(live, oldV) : liveIsAir;
    const matchesNew = newV ? blockMatchesSpec(live, newV) : liveIsAir;

    // 现场既不符合旧蓝图也不符合新蓝图 → 玩家手改方块，必须作为冲突保护！
    if (!matchesOld && !matchesNew && !liveIsAir) {
      conflicts.push({ pos, reason: 'PLAYER_MODIFIED_BLOCK', live: live.name, oldExpected: oldV?.block ?? 'air', newExpected: newV?.block ?? 'air' });
      continue;
    }

    // 旧容器里有物资且新蓝图要拆或换 → 必须冲突保护，禁止直接砸箱爆一地物品！
    if (oldV && /chest|barrel/.test(live.name) && (!newV || newV.block !== live.name) && hasStoredItemsAt(pos)) {
      conflicts.push({ pos, reason: 'NON_EMPTY_CONTAINER', live: live.name });
      continue;
    }

    if (oldV && newV) {
      if (oldV.block === newV.block && JSON.stringify(oldV.state ?? {}) === JSON.stringify(newV.state ?? {})) {
        keep.push({ pos, block: newV.block });
      } else {
        replace.push({ pos, from: oldV.block, to: newV.block, newSpec: newV });
      }
    } else if (!oldV && newV) {
      add.push({ pos, to: newV.block, newSpec: newV });
    } else if (oldV && !newV) {
      // 新蓝图是空气，且现场确实是旧蓝图方块（非玩家乱放）→ 列入待拆清单
      if (!liveIsAir && matchesOld) {
        remove.push({ pos, from: live.name });
      }
    }
  }

  const diffReport = {
    buildingId: rec.id,
    fromBlueprint: oldBp.id,
    toBlueprint: newBp.id,
    keepCount: keep.length,
    addCount: add.length,
    replaceCount: replace.length,
    removeCount: remove.length,
    conflictCount: conflicts.length,
    conflicts,
  };
  ctx.details.data = diffReport;

  if (conflicts.length > 0 && !confirmed) {
    if (dryRun) return diffReport;
    fail('UPGRADE_CONFLICT', `原址改建检测到 ${conflicts.length} 处冲突（如 ${conflicts[0].reason} 在 ${conflicts[0].pos}），未经玩家确认禁止拆除改动`, {
      conflicts,
    });
  }

  if (dryRun) return diffReport;

  // 先围合/新增与替换，再拆旧墙（遵循“先围新区域，再打开旧墙”防敞口）
  for (const item of add) {
    throwIfAborted(signal);
    await placeBlockWithState(ctx, item.pos, item.newSpec, { mockApplyState });
  }
  for (const item of replace) {
    throwIfAborted(signal);
    const cur = bot.blockAt(item.pos);
    if (cur && !air(cur)) await digWithTimeout(bot, cur, 6000).catch(() => {});
    await placeBlockWithState(ctx, item.pos, item.newSpec, { mockApplyState });
  }
  for (const item of remove) {
    throwIfAborted(signal);
    const cur = bot.blockAt(item.pos);
    if (cur && !air(cur)) await digWithTimeout(bot, cur, 6000).catch(() => {});
  }

  upsertBuildingRecord(db, worldId, {
    ...rec,
    blueprintId: newBp.id,
    blueprintVersion: newBp.version ?? (rec.blueprintVersion + 1),
    name: newBp.name ?? rec.name,
    bounds: newPlan.outerBounds,
    entrances: newPlan.entrances,
  });

  return diffReport;
}

export function listSupportedBuildingBlueprints() {
  return listBlueprints({ includePlanned: true });
}
