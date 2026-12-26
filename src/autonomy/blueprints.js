// 通用蓝图加载与坐标/方块状态解析器（兼容 v1 单字符蓝图、mcagent.design/1 大宅蓝图、v2 多字符网格与稀疏体素）：
// - 支持 blueprints/*.json 与 blueprints/planned/*.json；
// - 支持 4 个水平朝向旋转（0/1/2/3 = 0°/90°/180°/270°），旋转时同步转换坐标、方块 facing/axis、出入口、楼梯与保留区；
// - 自动划分施工阶段（phase）与“安全可入住必需项（required）” vs “可延期装修项”。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BLUEPRINTS_DIR = path.resolve(__dirname, '../../blueprints');
const PLANNED_DIR = path.join(BLUEPRINTS_DIR, 'planned');

const FACINGS = ['north', 'east', 'south', 'west'];
const DIR_VEC = {
  north: [0, -1],
  east: [1, 0],
  south: [0, 1],
  west: [-1, 0],
};

// 角色到默认施工阶段与是否影响“安全可入住”的映射
const ROLE_DEFAULT_PHASE = {
  foundation: 'foundation',
  floor: 'foundation',
  structure: 'floor1',
  wall: 'floor1',
  partition: 'floor1',
  porch: 'floor1',
  window: 'floor1',
  door: 'habitable',
  stairs: 'stairs',
  railing: 'floor2',
  gable: 'roof',
  roof: 'roof',
  chimney: 'roof',
  lighting: 'habitable',
  furniture: 'habitable',
  storage: 'habitable',
  planter: 'decorate',
  decor: 'decorate',
};

const DECOR_BLOCKS = new Set([
  'poppy', 'dandelion', 'oak_leaves', 'spruce_leaves', 'birch_leaves',
  'red_carpet', 'white_carpet', 'oak_pressure_plate', 'spruce_trapdoor',
  'flower_pot', 'painting', 'item_frame',
]);

function readBlueprintSummary(filePath, fallbackId, planned = false) {
  try {
    const bp = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      id: bp.id ?? fallbackId,
      name: bp.name ?? bp.id ?? fallbackId,
      description: bp.description ?? '',
      format: bp.format ?? 'v1',
      planned,
      size: getBlueprintSize(bp),
    };
  } catch {
    return null;
  }
}

/**
 * 列出可用蓝图：
 * - 默认只列 blueprints/*.json（保持 build_shelter 简易安全屋行为稳定）；
 * - includePlanned=true 时包含 blueprints/planned/*.json（如麦风庄舍 homestead_wheatwind）。
 */
export function listBlueprints({ includePlanned = false } = {}) {
  const list = [];
  if (fs.existsSync(BLUEPRINTS_DIR)) {
    for (const file of fs.readdirSync(BLUEPRINTS_DIR).filter((f) => f.endsWith('.json'))) {
      const item = readBlueprintSummary(path.join(BLUEPRINTS_DIR, file), file.replace(/\.json$/, ''), false);
      if (item) list.push(item);
    }
  }
  if (includePlanned && fs.existsSync(PLANNED_DIR)) {
    for (const file of fs.readdirSync(PLANNED_DIR).filter((f) => f.endsWith('.json'))) {
      const item = readBlueprintSummary(path.join(PLANNED_DIR, file), file.replace(/\.json$/, ''), true);
      if (item && !list.some((x) => x.id === item.id)) list.push(item);
    }
  }
  return list;
}

/** 按 id 读取完整蓝图 JSON（自动查找 blueprints/ 与 blueprints/planned/） */
export function loadBlueprint(id = 'shelter_basic') {
  const safeId = String(id || 'shelter_basic').replace(/[^a-zA-Z0-9_-]/g, '');
  const primary = path.join(BLUEPRINTS_DIR, `${safeId}.json`);
  if (fs.existsSync(primary)) {
    return JSON.parse(fs.readFileSync(primary, 'utf8'));
  }
  const planned = path.join(PLANNED_DIR, `${safeId}.json`);
  if (fs.existsSync(planned)) {
    return JSON.parse(fs.readFileSync(planned, 'utf8'));
  }
  throw new Error(`找不到蓝图「${id}」`);
}

export function getBlueprintSize(bp) {
  if (bp.size?.width && bp.size?.depth && bp.size?.height) {
    return { width: bp.size.width, depth: bp.size.depth, height: bp.size.height };
  }
  if (Array.isArray(bp.tokenLayers) && bp.tokenLayers.length > 0) {
    return {
      height: bp.tokenLayers.length,
      depth: bp.tokenLayers[0].length,
      width: bp.tokenLayers[0][0].length,
    };
  }
  const height = bp.layers.length;
  const depth = bp.layers[0].length;
  const width = bp.layers[0][0].length;
  return { width, depth, height };
}

/** 顺时针旋转方块状态 rot*90°（同步旋转 facing 与原木横梁 axis） */
export function rotateBlockState(state, rot = 0) {
  if (!state || typeof state !== 'object') return null;
  const r = ((rot % 4) + 4) % 4;
  if (r === 0) return { ...state };
  const next = { ...state };
  if (typeof next.facing === 'string') {
    const idx = FACINGS.indexOf(next.facing);
    if (idx !== -1) next.facing = FACINGS[(idx + r) % 4];
  }
  if (r % 2 === 1 && (next.axis === 'x' || next.axis === 'z')) {
    next.axis = next.axis === 'x' ? 'z' : 'x';
  }
  return next;
}

export function rotateDirectionName(dirName, rot = 0) {
  const idx = FACINGS.indexOf(dirName);
  if (idx === -1) return dirName;
  const r = ((rot % 4) + 4) % 4;
  return FACINGS[(idx + r) % 4];
}

/** 将方块名折算为背包消耗的物品名（例如 wall_torch -> torch） */
export function blockToItemName(blockName) {
  if (!blockName) return null;
  if (blockName === 'wall_torch') return 'torch';
  if (blockName === 'water_cauldron') return 'cauldron';
  if (blockName.endsWith('_wall_sign')) return blockName.replace('_wall_sign', '_sign');
  return blockName;
}

/** 统计蓝图所需物料（自动折算双格门、双格床与墙上火把） */
export function estimateBlueprintMaterials(voxels) {
  const totals = {};
  const habitable = {};
  const decorate = {};
  for (const v of voxels) {
    if (!v.block || v.role === 'air') continue;
    if (v.block.endsWith('_door') && v.state?.half === 'upper') continue;
    if (v.block.endsWith('_bed') && v.state?.part === 'head') continue;
    const item = blockToItemName(v.block);
    totals[item] = (totals[item] ?? 0) + 1;
    if (v.required) habitable[item] = (habitable[item] ?? 0) + 1;
    else decorate[item] = (decorate[item] ?? 0) + 1;
  }
  return { totals, habitable, decorate };
}

function iterateRawCells(bp) {
  const palette = bp.palette ?? bp.legend ?? {};
  const minY = Number.isInteger(bp.minY) ? bp.minY : 0;
  const cells = [];
  if (Array.isArray(bp.voxels)) {
    for (const entry of bp.voxels) {
      const [lx, ly, lz, key] = Array.isArray(entry) ? entry : [entry.x, entry.y, entry.z, entry.key];
      const def = typeof key === 'object' ? key : palette[key];
      if (def) cells.push({ lx, ly, lz, def });
    }
    return cells;
  }
  if (Array.isArray(bp.tokenLayers)) {
    for (let idx = 0; idx < bp.tokenLayers.length; idx++) {
      const ly = idx + minY;
      const rows = bp.tokenLayers[idx];
      for (let lz = 0; lz < rows.length; lz++) {
        const row = rows[lz];
        for (let lx = 0; lx < row.length; lx++) {
          const def = palette[row[lx]];
          if (def) cells.push({ lx, ly, lz, def });
        }
      }
    }
    return cells;
  }
  const H = bp.layers.length;
  for (let idx = 0; idx < H; idx++) {
    const ly = idx + minY;
    const rows = bp.layers[idx];
    for (let lz = 0; lz < rows.length; lz++) {
      const row = rows[lz];
      for (let lx = 0; lx < row.length; lx++) {
        const def = palette[row[lx]];
        if (def) cells.push({ lx, ly, lz, def });
      }
    }
  }
  return cells;
}

function classifyPhase(def, ly) {
  if (def.phase) return def.phase;
  if (ly < 0 || def.role === 'basement' || def.role === 'mine_entry' || def.stage === 3) return 'basement_workshop';
  if (def.role === 'decorate' || def.role === 'decor' || def.role === 'planter' || def.stage === 4) return 'decorate';
  if (def.block && DECOR_BLOCKS.has(def.block) && def.role !== 'door') return 'decorate';
  if (ly === 0 && (def.role === 'foundation' || def.role === 'floor' || def.role === 'porch' || def.role === 'structure')) return 'foundation';
  if (def.role === 'foundation') return ly >= 4 ? 'floor2_deck' : 'foundation';
  if (def.role === 'stairs') return 'stairs';
  if (ly === 4 && (def.role === 'floor' || def.role === 'structure' || def.role === 'porch')) return 'floor2_deck';
  if (def.role === 'roof' || def.role === 'gable' || def.role === 'chimney' || ly >= 7) {
    return 'roof';
  }
  if (def.role === 'furniture' || def.role === 'lighting' || def.role === 'door' || def.role === 'storage' || def.slot) return 'habitable';
  if (ly >= 5) return 'floor2';
  return ROLE_DEFAULT_PHASE[def.role] ?? 'floor1';
}

function isRequiredForHabitable(def, phase, hasStages = false) {
  if (typeof def.required === 'boolean') return def.required;
  if (hasStages && Number.isInteger(def.stage)) return def.stage === 1;
  if (phase === 'decorate' || phase === 'basement_workshop') return false;
  if (def.block === 'dirt' && def.role === 'planter') return false;
  if (def.block && DECOR_BLOCKS.has(def.block)) return false;
  return true;
}

/**
 * 将蓝图按指定朝向（rotation: 0|1|2|3 或 0|90|180|270）映射到世界绝对坐标：
 * 完全向下兼容 shelter_basic 旧字段，同时返回 BuildingManager 所需的全量带状态体素 voxels、entrances、stairs、reserve。
 */
export function instantiateBlueprint(bp, origin, rotation = 0) {
  const { width: W, depth: D, height: H } = getBlueprintSize(bp);
  const minY = Number.isInteger(bp.minY) ? bp.minY : 0;
  const maxY = Number.isInteger(bp.maxY) ? bp.maxY : (minY + H - 1);
  const hasStages = Array.isArray(bp.stages) && bp.stages.length > 0;
  const normalizedRot = Math.abs(rotation) >= 90 ? Math.round(rotation / 90) : rotation;
  const rot = ((normalizedRot % 4) + 4) % 4;

  const mapXZ = (lx, lz) => {
    if (rot === 0) return [lx, lz];
    if (rot === 1) return [D - 1 - lz, lx];
    if (rot === 2) return [W - 1 - lx, D - 1 - lz];
    return [lz, W - 1 - lx];
  };
  const footprintW = rot % 2 === 0 ? W : D;
  const footprintD = rot % 2 === 0 ? D : W;

  const blocks = [];
  const voxels = [];
  const undergroundAirCells = [];
  const slots = { crafting_table: [], furnace: [], chest: [], bed: [], torch: [], barrel: [] };
  const bedCells = [];
  const bedParts = [];
  const interiorCells = [];
  let doorPos = null;
  let doorLocal = null;

  const rawCells = iterateRawCells(bp);
  let ugMinX = Infinity, ugMaxX = -Infinity, ugMinZ = Infinity, ugMaxZ = -Infinity;
  for (const c of rawCells) {
    if (c.ly < 0 && c.def.role !== 'air') {
      ugMinX = Math.min(ugMinX, c.lx);
      ugMaxX = Math.max(ugMaxX, c.lx);
      ugMinZ = Math.min(ugMinZ, c.lz);
      ugMaxZ = Math.max(ugMaxZ, c.lz);
    }
  }

  for (const { lx, ly, lz, def } of rawCells) {
    const [rx, rz] = mapXZ(lx, lz);
    const worldPos = new Vec3(origin.x + rx, origin.y + ly, origin.z + rz);
    const rotatedState = rotateBlockState(def.state, rot);

    if (def.role === 'air') {
      if (ly >= 0 && lx > 0 && lx < W - 1 && lz > 0 && lz < D - 1 && ly < maxY) {
        interiorCells.push(worldPos);
      } else if (ly < 0 && lx >= ugMinX && lx <= ugMaxX && lz >= ugMinZ && lz <= ugMaxZ) {
        undergroundAirCells.push(worldPos);
      }
      continue;
    }

    const phase = classifyPhase(def, ly);
    const required = isRequiredForHabitable(def, phase, hasStages);

    if (def.block || def.role === 'wall' || def.role === 'roof' || def.role === 'floor' || def.role === 'window' || def.role === 'door') {
      const voxel = {
        pos: worldPos,
        local: { x: lx, y: ly, z: lz },
        role: def.role ?? 'structure',
        block: def.block ?? null,
        itemName: blockToItemName(def.block ?? null),
        state: rotatedState,
        alternatives: def.alternatives ?? null,
        stage: def.stage ?? 1,
        phase,
        required,
        layer: ly,
      };
      if (def.block || ['wall', 'roof', 'floor', 'window'].includes(def.role)) {
        voxels.push(voxel);
      }
    }

    // 兼容旧版 shelter.js / homeStore.js 的结构方块与家具槽位提取
    if (['wall', 'roof', 'floor', 'window', 'foundation', 'structure', 'gable', 'chimney', 'porch', 'stairs', 'railing'].includes(def.role)) {
      blocks.push({
        pos: worldPos,
        role: def.role,
        block: def.block ?? null,
        state: rotatedState,
        phase,
        required,
        layer: ly,
      });
    } else if (def.role === 'door') {
      const isUpper = rotatedState?.half === 'upper';
      if (!isUpper && !doorPos) {
        doorPos = worldPos;
        doorLocal = { lx, lz };
      }
    } else if (def.slot) {
      if (def.slot === 'bed') {
        bedCells.push(worldPos);
      } else {
        if (!slots[def.slot]) slots[def.slot] = [];
        slots[def.slot].push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      }
      if (ly < H - 1) interiorCells.push(worldPos);
    } else if (def.block) {
      // 从新版具名方块提取家具槽位（如麦风庄舍的 chest / furnace / crafting_table / white_bed / torch / lantern）
      if (def.block === 'crafting_table') slots.crafting_table.push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      else if (def.block === 'furnace') slots.furnace.push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      else if (def.block === 'chest') slots.chest.push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      else if (def.block === 'barrel') slots.barrel.push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      else if (def.block === 'torch' || def.block === 'wall_torch' || def.block === 'lantern') {
        slots.torch.push({ x: worldPos.x, y: worldPos.y, z: worldPos.z });
      } else if (def.block.endsWith('_bed')) {
        bedParts.push({ pos: worldPos, state: rotatedState });
      }
    }
  }

  // 配对床槽位
  if (bedCells.length >= 2) {
    slots.bed.push({
      foot: { x: bedCells[0].x, y: bedCells[0].y, z: bedCells[0].z },
      head: { x: bedCells[1].x, y: bedCells[1].y, z: bedCells[1].z },
    });
  } else if (bedParts.length >= 2) {
    const foots = bedParts.filter((b) => b.state?.part === 'foot');
    const heads = bedParts.filter((b) => b.state?.part === 'head');
    for (const f of foots) {
      const dir = DIR_VEC[f.state?.facing] ?? [0, 1];
      const expected = f.pos.offset(dir[0], 0, dir[1]);
      const match = heads.find((h) => h.pos.equals(expected)) ?? heads[0];
      if (match) {
        slots.bed.push({
          foot: { x: f.pos.x, y: f.pos.y, z: f.pos.z },
          head: { x: match.pos.x, y: match.pos.y, z: match.pos.z },
        });
      }
    }
  }

  // 旋转显式 entrances（如麦风庄舍的一层正门与二层露台门）
  const entrances = (bp.entrances ?? []).map((e) => {
    const [ex, ey, ez] = e.pos;
    const [rx, rz] = mapXZ(ex, ez);
    const pos = new Vec3(origin.x + rx, origin.y + ey, origin.z + rz);
    const outName = rotateDirectionName(e.out ?? 'south', rot);
    const [odx, odz] = DIR_VEC[outName] ?? [0, 1];
    const outVec = new Vec3(odx, 0, odz);
    return {
      type: e.type ?? 'main',
      pos,
      out: outName,
      outDir: outVec,
      outsidePos: pos.plus(outVec),
      insidePos: pos.minus(outVec),
    };
  });

  const mainEntrance = entrances.find((e) => e.type === 'main') ?? entrances[0] ?? null;
  let outDir;
  let outsidePos;
  let insidePos;

  if (mainEntrance) {
    doorPos = mainEntrance.pos;
    outDir = mainEntrance.outDir;
    outsidePos = mainEntrance.outsidePos;
    insidePos = mainEntrance.insidePos;
  } else {
    let outLocal = [0, 1];
    if (doorLocal) {
      if (doorLocal.lz === D - 1) outLocal = [0, 1];
      else if (doorLocal.lz === 0) outLocal = [0, -1];
      else if (doorLocal.lx === W - 1) outLocal = [1, 0];
      else if (doorLocal.lx === 0) outLocal = [-1, 0];
    }
    const [o0x, o0z] = mapXZ(0, 0);
    const [o1x, o1z] = mapXZ(outLocal[0], outLocal[1]);
    outDir = new Vec3(o1x - o0x, 0, o1z - o0z);
    outsidePos = doorPos ? doorPos.plus(outDir) : origin.offset(Math.floor(footprintW / 2), 0, footprintD);
    insidePos = doorPos ? doorPos.minus(outDir) : origin.offset(Math.floor(footprintW / 2), 0, Math.floor(footprintD / 2));
  }

  // 旋转楼梯与预留保护区
  let stairs = null;
  if (bp.stairs?.start && bp.stairs?.end) {
    const map3 = ([x, y, z]) => {
      const [rx, rz] = mapXZ(x, z);
      return new Vec3(origin.x + rx, origin.y + y, origin.z + rz);
    };
    stairs = {
      start: map3(bp.stairs.start),
      end: map3(bp.stairs.end),
      landing: bp.stairs.landing ? map3(bp.stairs.landing) : null,
    };
  }

  const reserve = (bp.reserve ?? []).map((r) => {
    const [x1, y1, z1] = r.from;
    const [x2, y2, z2] = r.to;
    const [rx1, rz1] = mapXZ(x1, z1);
    const [rx2, rz2] = mapXZ(x2, z2);
    return {
      min: { x: origin.x + Math.min(rx1, rx2), y: origin.y + Math.min(y1, y2), z: origin.z + Math.min(rz1, rz2) },
      max: { x: origin.x + Math.max(rx1, rx2), y: origin.y + Math.max(y1, y2), z: origin.z + Math.max(rz1, rz2) },
      purpose: r.purpose ?? '',
    };
  });

  const xs = interiorCells.map((p) => p.x);
  const ys = interiorCells.map((p) => p.y);
  const zs = interiorCells.map((p) => p.z);
  const bounds =
    interiorCells.length > 0
      ? {
          min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
          max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) },
        }
      : {
          min: { x: origin.x + 1, y: origin.y, z: origin.z + 1 },
          max: { x: origin.x + footprintW - 2, y: origin.y + H - 2, z: origin.z + footprintD - 2 },
        };

  const outerBounds = {
    min: { x: origin.x, y: origin.y + minY, z: origin.z },
    max: { x: origin.x + footprintW - 1, y: origin.y + maxY, z: origin.z + footprintD - 1 },
  };
  const groundOuterBounds = {
    min: { x: origin.x, y: origin.y, z: origin.z },
    max: { x: origin.x + footprintW - 1, y: origin.y + maxY, z: origin.z + footprintD - 1 },
  };

  return {
    id: bp.id,
    name: bp.name,
    version: bp.version ?? 1,
    format: bp.format ?? 'v1',
    minY,
    maxY,
    stages: bp.stages ?? null,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    rotation: rot,
    footprint: { width: footprintW, depth: footprintD, height: H },
    blocks,
    voxels,
    undergroundAirCells,
    doorPos,
    outsidePos,
    insidePos,
    outDir,
    entrances: entrances.length > 0 ? entrances : (doorPos ? [{ type: 'main', pos: doorPos, outDir, outsidePos, insidePos }] : []),
    stairs,
    reserve,
    slots,
    bounds,
    outerBounds,
    groundOuterBounds,
    materials: estimateBlueprintMaterials(voxels),
  };
}
