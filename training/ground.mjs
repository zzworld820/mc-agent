import { cells, tile } from '../src/combat/terrain.js';
import { movement } from '../src/combat/features.js';

// Fixed per-episode terrain. Collision, safety checks and observations use the same columns.
const flat = { ground:'stone', height:0 };
const wall = { ground:'barrier', height:3 };
export function ground(seed, varied) {
  const map = new Map();
  if (varied) {
    const types = [['stone',1],['slab',0.5],['ice',0],['soul_sand',-0.125],['grass',0],['stone',-1]];
    for (let x=-11;x<12;x++) for (let z=-11;z<12;z++) {
      if (Math.hypot(x,z)<2) continue;
      const n = Math.imul(x+seed,73856093) ^ Math.imul(z-seed,19349663);
      if ((n>>>0)%7 !== 0) continue;
      const [ground,height]=types[(n>>>8)%types.length];
      map.set(x*32+z,{ground,height});
    }
  }
  return (x,z) => Math.abs(x)>=12 || Math.abs(z)>=12 ? wall :
    map.get(Math.floor(x)*32+Math.floor(z)) ?? flat;
}

export function terrain(me, x, z) {
  const a=Math.abs(x)>=Math.abs(z)?Math.sign(x):0, b=a?0:Math.sign(z)||1;
  const h=me.surface(me.x,me.z).height + me.altitude;
  return cells.flatMap(([f,r])=>{
    const q=me.surface(me.x+(f>2?f*x:a*f-b*r),me.z+(f>2?f*z:b*f+a*r));
    return tile(q.ground,'air','air',q.height-h,4);
  });
}

export function travel(dirs, controls) {
  const axes = controls.filter(k=>dirs[k]);
  const delta = i => axes.reduce((v,k)=>v+dirs[k][i],0)/Math.sqrt(axes.length || 1);
  return [delta(0),delta(1)];
}

export function clearance(me, dirs) {
  const safe={};
  for (const [key,keys] of Object.entries(movement)) {
    const [x,z]=travel(dirs,keys);
    const reach=keys.includes('jump')?3.5:keys.includes('sprint')?2:1.25;
    safe[key] = Math.abs(me.x+reach*x)<12 && Math.abs(me.z+reach*z)<12;
  }
  return safe;
}

export function updateHeight(me, falling) {
  if (!me.altitude && !me.vy) return;
  for (let i=0;i<4;i++) {
    me.altitude += me.vy;
    me.vy = (me.vy-0.08)*0.98;
    if (me.altitude <= 0) {
      me.altitude = me.vy = 0;
      if (falling && !me.clutch) me.hp=Math.max(0,me.hp-me.drop+3);
      return;
    }
  }
}
