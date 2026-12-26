// A category index is only used for table lookup. All three layers share a learned embedding.
export const BLOCKS = [
  'unknown','air','void','solid','stone','dirt','grass','wood','sand','gravel','snow','carpet',
  'slab','stairs','fence','wall','leaves','plant','climb','water','lava','ice','blue_ice','slime',
  'honey','soul_sand','web','powder_snow','fire','magma','cactus','berry','bed','barrier',
  'trapdoor','door','glass','spike','mud','farmland','hay','path','other',
];
const id = new Map(BLOCKS.map((name, i) => [name, i]));
export const code = name => (id.get(name) ?? id.get('other')) / 64;
export const cells = [
  ...Array.from({length:25}, (_, i) => [Math.floor(i / 5) - 2, i % 5 - 2]),
  [3,0], [4,0], [5,0], [6,0],
];
export const terrainFields = cells.flatMap(([f,r]) =>
  ['ground','feet','head','dy','clearance','liquid','friction','danger'].map(k => 'tile.' + f + '.' + r + '.' + k));

export function category(block) {
  if (!block) return 'unknown';
  const n = block.name;
  if (id.has(n)) return n;
  if (/air$/.test(n)) return 'air';
  if (/slab$/.test(n)) return 'slab';
  if (/stairs$/.test(n)) return 'stairs';
  if (/fence|iron_bars/.test(n)) return 'fence';
  if (/wall$/.test(n)) return 'wall';
  if (/trapdoor/.test(n)) return 'trapdoor';
  if (/door$/.test(n)) return 'door';
  if (/bed$/.test(n)) return 'bed';
  if (/ice$/.test(n)) return 'ice';
  if (/sand$/.test(n)) return 'sand';
  if (/magma|campfire/.test(n)) return 'magma';
  if (/web/.test(n)) return 'web';
  if (/berry/.test(n)) return 'berry';
  if (/fire$/.test(n)) return 'fire';
  if (/ladder|vine/.test(n)) return 'climb';
  if (/glass/.test(n)) return 'glass';
  if (/slime/.test(n)) return 'slime';
  if (/honey/.test(n)) return 'honey';
  if (/carpet/.test(n)) return 'carpet';
  if (/pointed_dripstone/.test(n)) return 'spike';
  if (/hay_block/.test(n)) return 'hay';
  if (/grass_block/.test(n)) return 'grass';
  if (/dirt_path/.test(n)) return 'path';
  if (/dirt/.test(n)) return 'dirt';
  if (/leaves/.test(n)) return 'leaves';
  if (/planks|log$|wood$/.test(n)) return 'wood';
  if (/stone|deepslate/.test(n)) return 'stone';
  return block.boundingBox === 'block' ? 'solid' : 'plant';
}

const dangerous = new Set(['unknown','void','fire','magma','lava','spike','berry','cactus','powder_snow']);
export function tile(ground, feet, head, dy, clearance, depth = 0) {
  const friction = ground === 'blue_ice' ? 0.989 : ground === 'ice' ? 0.98 : ground === 'slime' ? 0.8 : 0.6;
  return [code(ground), code(feet), code(head), dy / 12, Math.min(clearance / 4, 1), depth / 8,
    friction, +([ground,feet,head].some(n => dangerous.has(n)) || dy < -3 || clearance < 1.8)];
}

function boxes(b) {
  return b?.shapes ?? (b?.boundingBox === 'block' ? [[0,0,0,1,1,1]] : []);
}

// Choose the surface below the feet first. A low ceiling must not turn into the ground.
export function column(get, y, fx = 0.5, fz = 0.5) {
  const at = Math.floor(y + 0.001);
  const shape = b => boxes(b).filter(([x,,z,X,,Z]) => x <= fx && fx < X && z <= fz && fz < Z);
  const touches = (b, h) => shape(b).some(s => s[1] < h + 1.8 && s[4] > h + 0.001);
  const obstructed = touches(get(at), y-at) || touches(get(at+1), y-at-1);
  const unknown = () => tile('unknown','unknown','unknown',0,0);
  for (let i = at + (obstructed ? 2 : 0); i >= at-12; i--) {
    const b = get(i);
    if (!b) return unknown();
    const top = Math.max(-Infinity, ...shape(b).map(s => s[4]));
    if (!Number.isFinite(top)) continue;
    const surface = i + top;
    const start = Math.floor(surface + 0.001);
    let clear = 4, depth = 0;
    for (let j = start; j <= start+4; j++) {
      const q = get(j);
      if (!q) return unknown();
      if (q.name === 'water' || q.name === 'lava') depth++;
      for (const s of shape(q)) if (j+s[1] >= surface) clear = Math.min(clear, j+s[1]-surface);
      if (clear < 4) break;
    }
    const layer = h => {
      const q = get(Math.floor(surface+h));
      return q && shape(q).length && q.boundingBox === 'block' &&
        !shape(q).some(s => Math.floor(surface+h)+s[4] > surface+h) ? 'air' : category(q);
    };
    return tile(category(b), layer(0.05), layer(1.62), surface-y, clear, depth);
  }
  return tile('void',category(get(at)),category(get(at+1)),-12,4);
}

export function scanTerrain(bot, x, z) {
  const p = bot.entity.position;
  const result = [];
  // Snap the inner grid to the nearest cardinal axis so diagonal aim never duplicates cells.
  const a = Math.abs(x) >= Math.abs(z) ? Math.sign(x) : 0;
  const b = a ? 0 : Math.sign(z) || 1;
  for (const [f,r] of cells) {
    const dx = f > 2 ? f*x : a*f-b*r, dz = f > 2 ? f*z : b*f+a*r;
    const pos = p.offset(dx,0,dz).floored();
    const cache = new Map();
    const get = y => {
      if (!cache.has(y)) cache.set(y, bot.blockAt(pos.offset(0,y-pos.y,0), false));
      return cache.get(y);
    };
    result.push(...column(get,p.y,p.x+dx-pos.x,p.z+dz-pos.z));
  }
  return result;
}
