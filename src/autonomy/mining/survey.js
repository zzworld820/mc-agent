import { Vec3 } from 'vec3';
import { fail } from '../../actions/result.js';
import { throwIfAborted } from '../../actions/helpers.js';

export const horizontal = [new Vec3(1,0,0), new Vec3(-1,0,0), new Vec3(0,0,1), new Vec3(0,0,-1)];
export const directions = [...horizontal, new Vec3(0,1,0), new Vec3(0,-1,0)];
export const vec = p => new Vec3(p.x, p.y, p.z);
export const key = p => [p.x,p.y,p.z].join(',');
export const air = b => ['air','cave_air'].includes(b?.name);
export const solid = b => b?.boundingBox === 'block' && (!b.shapes || b.shapes.some(s => s.join() === '0,0,0,1,1,1'));
export const walkable = b => air(b) || ['ladder','torch','wall_torch'].includes(b?.name);
export const isWoodenDoor = b => Boolean(b?.name?.endsWith('_door') && !/iron|copper/.test(b.name));
export const ores = {
  cobblestone: ['stone'], coal: ['coal_ore','deepslate_coal_ore'],
  raw_iron: ['iron_ore','deepslate_iron_ore'], diamond: ['diamond_ore','deepslate_diamond_ore'],
};
export const natural = b => /^(stone|deepslate|andesite|diorite|granite|tuff|calcite|dirt|coarse_dirt|rooted_dirt|grass_block|clay|dripstone_block|(?:deepslate_)?(?:coal|iron|copper|gold|redstone|diamond|lapis|emerald)_ore)$/.test(b?.name);
export const tier = b => /diamond_ore|gold_ore|redstone_ore|emerald_ore/.test(b.name) ? 2 :
  /iron_ore|copper_ore|lapis_ore/.test(b.name) ? 1 : 0;

export function hazard(b) {
  if (!b) return 'UNLOADED';
  if (['lava','magma_block','fire','soul_fire'].includes(b.name)) return 'LAVA_DETECTED';
  if (/^(water|bubble_column|seagrass|tall_seagrass|kelp|kelp_plant)$/.test(b.name) || b.getProperties?.().waterlogged === true) return 'WATER_DETECTED';
  if (/^(sand|red_sand|gravel|suspicious_gravel|suspicious_sand|pointed_dripstone|powder_snow|.*_concrete_powder|.*anvil)$/.test(b.name)) return 'UNSTABLE_BLOCK';
  return null;
}

export function* cells({min, max}, margin = 0) {
  for (let y = max.y + margin; y >= min.y - margin; y--) {
    for (let z = min.z - margin; z <= max.z + margin; z++) {
      for (let x = min.x - margin; x <= max.x + margin; x++) yield new Vec3(x,y,z);
    }
  }
}

export function contains({min,max}, p) {
  return p.x >= min.x && p.x <= max.x && p.y >= min.y && p.y <= max.y && p.z >= min.z && p.z <= max.z;
}

// 入口 A 靠墙，B 在其内侧。附梯支柱不能被地下室或矿道掏空。
// 若基地已显式持久化 shaft 坐标，则直接返回持久化值，避免改门或切换主住宅导致算法认错井口。
export function shaftLayout(home) {
  if (home?.shaft?.a && home?.shaft?.b && home?.shaft?.support) {
    const a = vec(home.shaft.a);
    const b = vec(home.shaft.b);
    const support = vec(home.shaft.support);
    const back = home.shaft.back ? vec(home.shaft.back) : a.minus(b);
    return { a, b, back, support };
  }
  const out = vec(home.doorPos).minus(vec(home.insidePos));
  const back = new Vec3(-out.z,0,out.x);
  const b = vec(home.insidePos).minus(out.scaled(2));
  const a = b.plus(back);
  return { a, b, back, support: a.plus(back) };
}

export function scanGround(bot, home, {depth = 6, strict = false, cache} = {}) {
  const origin = vec(home.origin);
  const {width, depth: length} = home.footprint;
  const region = { min: origin.offset(-1,-depth,-1), max: origin.offset(width,-1,length) };
  const report = { checked: 0, stone: 0, empty: 0, risks: {}, first: null };
  for (const p of cells(region)) {
    const k = key(p);
    if (cache && !cache.has(k)) cache.set(k, bot.blockAt(p));
    const b = cache ? cache.get(k) : bot.blockAt(p);
    report.checked++;
    if (b?.name === 'stone') report.stone++;
    if (air(b)) report.empty++;
    // 外圈最上层允许自然地形的高度差；柱内地基由整地流程处理。
    const side = p.x === region.min.x || p.x === region.max.x || p.z === region.min.z || p.z === region.max.z;
    const risk = hazard(b) ?? (strict && !solid(b) && !(side && p.y === origin.y - 1) ? 'CAVITY' : null);
    if (!risk) continue;
    report.risks[risk] = (report.risks[risk] ?? 0) + 1;
    report.first ??= { reason: risk, position: p, block: b?.name };
    if (cache) break;
  }
  return report;
}

function bounds(points) {
  const min = vec(points[0]), max = vec(points[0]);
  for (const p of points) for (const axis of ['x','y','z']) {
    min[axis] = Math.min(min[axis], p[axis]);
    max[axis] = Math.max(max[axis], p[axis]);
  }
  return {min, max};
}

// 六邻域连通分量。先按统一的空间网格切片（长宽高最大 16），各片再缩到实际矿物边界，空片自然略过。
export function splitVeins(points, size = 16) {
  if (!Number.isInteger(size) || size < 1 || size > 16) fail('INVALID_ARGUMENT','矿区边长必须为 1 至 16');
  const rest = new Map(points.map(p => [key(p), vec(p)]));
  const boxes = [];
  while (rest.size) {
    const queue = [rest.values().next().value];
    rest.delete(key(queue[0]));
    for (const p of queue) for (const d of directions) {
      const q = p.plus(d);
      if (rest.delete(key(q))) queue.push(q);
    }
    const {min} = bounds(queue);
    const buckets = new Map();
    for (const p of queue) {
      const k = key(p.minus(min).scaled(1/size).floored());
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(p);
    }
    for (const bucket of buckets.values()) {
      const range = bounds(bucket);
      const {x,y,z} = range.max.minus(range.min).offset(1,1,1);
      boxes.push({ ...range, size: [x,y,z], volume: x*y*z, count: bucket.length, id: key(range.min) + ':' + key(range.max) });
    }
  }
  return boxes;
}

// 分区段让出事件循环，避免大半径 findBlocks 长时间阻塞游戏物理帧。
export async function scanOre(ctx, resource, radius, center) {
  const { bot, signal } = ctx;
  if (!Object.hasOwn(ores,resource)) fail('INVALID_ARGUMENT','不支持的矿种');
  const ids = ores[resource].map(name => bot.registry.blocksByName[name].id);
  const points = [];
  const start = center ?? bot.entity.position.floored();
  const chunks = [];
  const minY = bot.game.minY ?? -64;
  for (let x = (start.x-radius)>>4; x <= (start.x+radius)>>4; x++)
    for (let z = (start.z-radius)>>4; z <= (start.z+radius)>>4; z++)
      for (let y = Math.max(minY,start.y-radius)>>4; y <= (start.y+radius)>>4; y++) {
        const mid = new Vec3(x*16+8,y*16+8,z*16+8);
        const distance = start.distanceTo(mid);
        if (distance <= radius + 14) chunks.push({x,y,z,distance});
      }
  chunks.sort((a,b) => a.distance-b.distance);
  // 石头通常贯穿整个世界，只取附近一批候选，避免把整张地图当成一条矿脉。
  const limit = resource === 'cobblestone' ? 1024 : 12000;
  let truncated = false;
  let last = Date.now();
  for (const {x,y,z} of chunks) {
    throwIfAborted(signal);
    const column = bot.world.getColumn(x,z);
    const section = column?.sections?.[y-(minY>>4)];
    if (!section) continue;
    if (section.palette && !section.palette.some(state => ids.includes(bot.registry.blocksByStateId[state]?.id))) continue;
    for (let i=0; i<4096; i++) {
      const pos = new Vec3(x*16+(i&15), y*16+(i>>8), z*16+((i>>4)&15));
      if (pos.distanceTo(start)>radius || !ids.includes(bot.world.getBlockType(pos))) continue;
      points.push(pos);
      if (points.length >= limit) { truncated = true; break; }
    }
    if (truncated) break;
    if (Date.now()-last > 8) {
      await new Promise(resolve => setImmediate(resolve));
      last = Date.now();
    }
  }
  const maxSide = resource === 'cobblestone' ? 5 : 16;
  const boxes = splitVeins(points, maxSide).sort((a,b) => a.min.distanceTo(start)-b.min.distanceTo(start));
  if (!boxes.length) fail('ORE_NOT_FOUND', `已加载的 ${radius} 格内没有找到 ${resource}`, {resource, radius});
  return { resource, radius, origin: start, truncated, boxes };
}
