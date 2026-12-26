import { basementArea, exitCells } from './mining/geometry.js';
import { key, shaftLayout } from './mining/survey.js';
// 安全屋账本（Home Base 持久化）：
// 采用通用数据结构（bounds 包围盒 + doorPos + outsidePos + insidePos + slots 槽位数组），
// 无论是现在的 5×6 简易安全屋，还是以后扩建的大房子/多房间基地，go_home 和 furnish_home 都能零改动直接复用。
import { loadBlueprint, instantiateBlueprint } from './blueprints.js';
import { getActiveV2 } from '../v2/scheduler.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../data');
const HOME_FILE = path.join(DATA_DIR, 'home.json');

function serverKey(bot, hostHint = 'default') {
  const dim = String(bot?.game?.dimension ?? 'overworld').replace(/^minecraft:/, '');
  return `${hostHint}::${dim}`;
}

let customHomeFile = null;
export function setHomeFileForTest(filePath) {
  customHomeFile = filePath;
}
function activeHomeFile() {
  return customHomeFile || process.env.MC_HOME_FILE || HOME_FILE;
}

function readAllHomes() {
  try {
    const file = activeHomeFile();
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function writeAllHomes(map) {
  const file = activeHomeFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(map, null, 2), 'utf8');
  fs.renameSync(temp, file);
}

/** 读取当前服务器+维度的安全屋/默认起居住宅记录（没有返回 null） */
export function loadHome(bot, hostHint = 'default') {
  const all = readAllHomes();
  const dim = String(bot?.game?.dimension ?? 'overworld').replace(/^minecraft:/, '');
  return all[serverKey(bot, hostHint)] ?? all[`default::${dim}`] ?? null;
}

/** 读取当前服务器+维度的矿井入口基地（mine_head）：切换默认住宅后仍保留原 5×6 安全屋的地下室与梯井归属 */
export function loadMineHome(bot, hostHint = 'default') {
  const all = readAllHomes();
  const dim = String(bot?.game?.dimension ?? 'overworld').replace(/^minecraft:/, '');
  const sk = serverKey(bot, hostHint);
  const mineHome = all[`mine::${sk}`] ?? all[`mine::default::${dim}`] ?? null;
  const primary = loadHome(bot, hostHint);
  if (primary?.basement?.depth || primary?.basement?.ready) return primary;
  return mineHome ?? primary;
}

/** 显式持久化梯井四要素坐标，彻底解耦 doorPos 与梯井位置 */
export function ensurePersistedShaft(home) {
  if (!home || home.shaft?.a || !home.doorPos || !home.insidePos) return home;
  const s = shaftLayout(home);
  return {
    ...home,
    shaft: {
      a: { x: s.a.x, y: s.a.y, z: s.a.z },
      b: { x: s.b.x, y: s.b.y, z: s.b.z },
      back: { x: s.back.x, y: s.back.y, z: s.back.z },
      support: { x: s.support.x, y: s.support.y, z: s.support.z },
    },
  };
}

/** 保存当前服务器+维度的安全屋记录（自动固定梯井与仓储锚点） */
export function saveHome(bot, home, hostHint = 'default') {
  const all = readAllHomes();
  const dim = String(bot?.game?.dimension ?? home.dimension ?? 'overworld').replace(/^minecraft:/, '');
  const sk = serverKey(bot, hostHint);
  const prev = all[sk] ?? all[`default::${dim}`] ?? null;
  let record = { ...home, dimension: dim, updatedAt: Date.now() };
  if (record.basement || record.blueprintId === 'shelter_basic' || record.id === 'shelter_basic') {
    record = ensurePersistedShaft(record);
  }
  // 切换第二套主宅时，继承庄园既有的粮仓与主仓储账本锚点，不丢旧箱库存
  if (prev && (prev.origin?.x !== record.origin?.x || prev.origin?.z !== record.origin?.z)) {
    if (!record.granary && prev.granary) record.granary = prev.granary;
    if (!record.storageAnchor && prev.origin) {
      record.storageAnchor = prev.storageAnchor ?? {
        origin: prev.origin,
        rotation: prev.rotation ?? 0,
        dimension: prev.dimension ?? dim,
      };
    }
  }
  all[sk] = record;
  all[`default::${dim}`] = record;
  if (record.basement?.depth || record.basement?.ready || (!all[`mine::${sk}`] && record.shaft)) {
    all[`mine::${sk}`] = record;
    all[`mine::default::${dim}`] = record;
  } else if (all[`mine::${sk}`] && record.granary) {
    // 同步最新粮仓信息到矿井旧屋记录上
    all[`mine::${sk}`] = { ...all[`mine::${sk}`], granary: record.granary };
    all[`mine::default::${dim}`] = all[`mine::${sk}`];
  }
  writeAllHomes(all);
  try { getActiveV2()?.syncHome(record); } catch {}
  return record;
}

export function toVec3(p) {
  return new Vec3(p.x, p.y, p.z);
}

/** 精确判断机器人是否站在安全屋内部 3D 包围盒内（不会把贴着外墙站误判为在家） */
export function isInsideHome(bot, home) {
  if (!bot?.entity || !home?.bounds) return false;
  const dim = String(bot.game?.dimension ?? '').replace(/^minecraft:/, '');
  if (home.dimension && dim && dim !== home.dimension) return false;
  const p = bot.entity.position;
  const { min, max } = home.bounds;
  return p.x >= min.x && p.x <= max.x + 1 && p.y >= min.y - 0.2 && p.y <= max.y + 1 && p.z >= min.z && p.z <= max.z + 1;
}

// 缓存蓝图定义，每次巡检仍从世界读取实际方块。
const blueprints = new Map();
function inspectStructure(bot, home) {
  const id = home.blueprintId ?? home.id ?? 'shelter_basic';
  const unknown = { roofIntact: null, wallsIntact: null, foundationIntact: null, basementIntact: null };
  if (!bot?.entity || !home.origin) return unknown;
  if (!blueprints.has(id)) {
    try { blueprints.set(id, loadBlueprint(id)); } catch { return unknown; }
  }
  const plan = instantiateBlueprint(blueprints.get(id), toVec3(home.origin), home.rotation);
  const result = { roofIntact: true, wallsIntact: true, foundationIntact: true, basementIntact: home.basement?.depth ? true : null };
  function check(key, pos, expected) {
    const b = bot.blockAt(pos);
    if (!b) result[key] = result[key] === false ? false : null;
    else if (b.boundingBox !== 'block' || (expected && b.name !== expected) ||
      (b.shapes && !b.shapes.some(shape => shape.join(',') === '0,0,0,1,1,1'))) result[key] = false;
  }
  for (const {role, pos, block} of plan.blocks) {
    // 已登记的旧版四层小屋仍按原高度验收。
    const oldRoof = id === 'shelter_basic' && home.footprint?.height === 4 && role === 'roof';
    check(role === 'roof' ? 'roofIntact' : 'wallsIntact', oldRoof ? pos.offset(0, 1, 0) : pos, block);
  }
  const origin = toVec3(plan.origin);
  const shaft = home.basement ? shaftLayout(home) : null;
  for (let x = 0; x < plan.footprint.width; x++) {
    for (let z = 0; z < plan.footprint.depth; z++) {
      const p = origin.offset(x,-1,z);
      if (shaft && p.equals(shaft.a.offset(0,-1,0)) && bot.blockAt(p)?.name === 'ladder') {
        // 地下室木井盖不参与地基或安全决策：梯子在即合规，发现井盖开着日常顺手关上即可
        continue;
      }
      check('foundationIntact',p);
    }
  }
  // 地下室结构巡检：检查四面外壁、地板、梯背支柱与梯子，及时发现裸漏
  if (home.basement?.depth > 0 && shaft) {
    const d = home.basement.depth;
    const bottom = origin.y - d;
    const {min,top,width:w,depth:len}=basementArea(home);
    const exits=exitCells(home);
    for (let i = 1; i <= d; i++) {
      const lad = bot.blockAt(shaft.a.offset(0, -i, 0));
      if (!lad) result.basementIntact = result.basementIntact === false ? false : null;
      else if (lad.name !== 'ladder') result.basementIntact = false;
      check('basementIntact', shaft.support.offset(0, -i, 0));
    }
    for (let dx = 0; dx < w; dx++) {
      for (let dz = 0; dz < len; dz++) {
        check('basementIntact', new Vec3(min.x + dx, bottom - 1, min.z + dz));
      }
    }
    for (let y = bottom; y <= top; y++) {
      for (let dx = -1; dx <= w; dx++) {
        for (let dz = -1; dz <= len; dz++) {
          if (dx >= 0 && dx < w && dz >= 0 && dz < len) continue;
          const pos=new Vec3(min.x + dx,y,min.z + dz);
          if(!exits.has(key(pos))) check('basementIntact',pos);
        }
      }
    }
  }
  return result;
}

export function inspectHomeStatus(bot, home) {
  if (!home) {
    return { exists: false };
  }
  const inside = isInsideHome(bot, home);
  const insidePos = toVec3(home.insidePos);
  const distance = bot?.entity ? Math.round(bot.entity.position.distanceTo(insidePos)) : null;

  // 若离得太远（区块未加载），只返回距离和基本信息，不误判“被拆毁”
  const chunkLoaded = Boolean(bot?.entity && bot.blockAt(toVec3(home.doorPos)));
  let workbench = null;
  let doorExists = null;
  let doorClosed = null;
  const structure = inspectStructure(bot, home);
  const facilities = {
    door: false,
    crafting_table: false,
    furnace: false,
    chestCount: 0,
    chestCapacity: (home.slots?.chest ?? []).length,
    bed: false,
    torchCount: 0,
    torchCapacity: (home.slots?.torch ?? []).length,
  };

  if (chunkLoaded) {
    const doorBlock = bot.blockAt(toVec3(home.doorPos));
    const upper = bot.blockAt(toVec3(home.doorPos).offset(0, 1, 0));
    doorExists = Boolean(doorBlock?.name.endsWith('_door') && upper?.name === doorBlock.name &&
      doorBlock.getProperties().half === 'lower' && upper.getProperties().half === 'upper');
    doorClosed = doorExists && doorBlock.getProperties().open === false && upper.getProperties().open === false;
    facilities.door = doorExists;

    // 扫描安全屋内部包围盒（5×6 小屋仅 36 格，耗时 <0.1ms），连玩家手动摆的家具也能识别！
    const { min, max } = home.bounds;
    const volume = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
    if (volume <= 6000) {
      for (let y = min.y; y <= max.y; y++) {
        for (let x = min.x; x <= max.x; x++) {
          for (let z = min.z; z <= max.z; z++) {
            const name = bot.blockAt(new Vec3(x, y, z))?.name;
            if (!name) continue;
            if (name === 'crafting_table') { facilities.crafting_table = true; workbench = { x, y, z }; }
            else if (name === 'furnace' || name === 'blast_furnace' || name === 'smoker') facilities.furnace = true;
            else if (name === 'chest' || name === 'barrel') facilities.chestCount += 1;
            else if (name.endsWith('_bed')) facilities.bed = true;
            else if (name === 'torch' || name === 'wall_torch' || name === 'lantern') facilities.torchCount += 1;
          }
        }
      }
    }
  }

  return {
    exists: true,
    id: home.blueprintId ?? 'shelter_basic',
    name: home.name ?? '初级简易安全屋',
    dimension: home.dimension,
    inside,
    distance,
    basement: home.basement ?? null,
    chunkLoaded,
    doorPos: home.doorPos,
    insidePos: home.insidePos,
    outsidePos: home.outsidePos,
    workbench,
    doorExists,
    doorClosed,
    ...structure,
    facilities,
  };
}
