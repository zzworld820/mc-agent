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
    return q.ground==='water'?tile('stone','water','air',q.height-h,4,1):tile(q.ground,'air','air',q.height-h,4);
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

// Integer columns are shared by both backends. The central landing pad and
// all wave spawn points remain on stone, even for a different enemy rotation.
export function landscape(seed,grade=0,flatOnly=false) {
  if (!Number.isInteger(grade) || grade<0 || grade>12 || !Number.isSafeInteger(seed)) throw Error('Invalid landscape');
  const count=grade<2?1:grade<4?2:grade<6?3:grade<8?4:5;
  const type=['flat','hills','cover','water','trench'][flatOnly?0:(Math.imul(seed,2654435761)>>>0)%count];
  const cells=new Map();
  const set=(x,z,height,ground='stone')=>{
    if (Math.abs(x)>10 || Math.abs(z)>10 || Math.hypot(x,z)<2.6) return;
    cells.set(x+','+z,{x,z,height,ground});
  };
  let n=seed>>>0;
  const number=()=> (n=(Math.imul(n,1664525)+1013904223)>>>0) % 17 - 8;
  for(let i=0;i<2+Math.floor(grade/2);i++) {
    const x=number(),z=number();
    if (type==='cover') set(x,z,2);
    if (type==='trench') for(let j=-3;j<=3;j++) set(x+j,z,-1);
    if (type==='hills'||type==='water') {
      for(let dx=-1;dx<=1;dx++) for(let dz=-1;dz<=1;dz++)
        set(x+dx,z+dz,type==='water'?-1:1,type==='water'?'water':'stone');
    }
  }
  function reserve(points) {
    for(const p of points) for(let i=-1;i<=1;i++) for(let j=-1;j<=1;j++)
      cells.delete((Math.floor(p.x)+i)+','+(Math.floor(p.z)+j));
  }
  const surface=(x,z)=>Math.abs(x)>=12||Math.abs(z)>=12?wall:cells.get(Math.floor(x)+','+Math.floor(z))??flat;
  function commands(origin,dig=false) {
    if(!Number.isSafeInteger(origin)) throw Error('Invalid station');
    const cmds=[`fill ${origin-12} 100 -12 ${origin+12} 103 12 minecraft:air`,
      `fill ${origin-12} 98 -12 ${origin+12} 99 12 minecraft:stone`];
    const material=dig?'cobblestone':'stone';
    if(dig) cmds.push(`fill ${origin-12} 99 -12 ${origin+12} 99 12 minecraft:cobblestone`);
    for(const {x,z,height,ground} of cells.values()) {
      if(height<0) cmds.push(`setblock ${x+origin} 99 ${z} minecraft:${ground==='water'?'water':'air'}`);
      for(let i=0;i<height;i++) cmds.push(`setblock ${x+origin} ${100+i} ${z} minecraft:${material}`);
    }
    return cmds;
  }
  return {surface,type,commands,reserve,cells};
}

export function lineClear(a,b) {
  const distance=Math.hypot(b.x-a.x,b.z-a.z);
  const top=e=>e.surface(e.x,e.z).height+e.altitude+1.5;
  const start=top(a), delta=top(b)-start;
  for(let i=0.25;i<distance;i+=0.25) {
    const t=i/distance;
    if(a.surface(a.x+(b.x-a.x)*t,a.z+(b.z-a.z)*t).height>start+delta*t) return false;
  }
  return true;
}

// Explicit PvE terrain uses a different random stream from gear and enemies.
// Validate after reserving *all* spawn columns, including later waves.
export function pveMap(seed,type,points) {
  const kinds=['flat','hills','cover','water','trench','complex'];
  if (!kinds.includes(type) || !Number.isSafeInteger(seed)) throw Error('Invalid PvE terrain');
  const map=landscape(0,0,true);
  map.type=type;
  if(type==='flat') return map;
  let n=seed>>>0;
  const roll=limit=>Math.floor((n=(Math.imul(1664525,n)+1013904223)>>>0)/4294967296*limit);
  const key=(x,z)=>x+','+z;
  for(let attempt=0;attempt<48;attempt++) {
    map.cells.clear();
    const kinds=type==='complex'?['hills','cover',roll(2)?'water':'trench']:[type];
    for(const kind of kinds) for(let i=0;i<(kinds.length>1?3:6);i++) {
      const x=roll(17)-8,z=roll(17)-8,flip=roll(2);
      const half=kind==='trench'?3:1;
      for(let j=-half;j<=half;j++) for(let k=0;k<(kind==='hills'||kind==='water'?3:1);k++){
        const a=x+(flip?j:k),b=z+(flip?k:j);
        if(Math.hypot(a,b)<3) continue;
        map.cells.set(key(a,b),{x:a,z:b,height:kind==='cover'?2:kind==='hills'?1:-1,
          ground:kind==='water'?'water':'stone',kind});
      }
    }
    map.reserve(points);
    if(!kinds.every(k=>[...map.cells.values()].filter(c=>c.kind===k).length>=3)) continue;
    // A dry, level path is a conservative reachability condition, even without jumping.
    const seen=new Set(['0,0']), queue=[[0,0]];
    for(const [x,z] of queue) for(const [a,b] of [[x+1,z],[x-1,z],[x,z+1],[x,z-1]]){
      const id=key(a,b);
      if(Math.max(Math.abs(a),Math.abs(b))>11 || seen.has(id) || map.cells.has(id)) continue;
      seen.add(id);
      queue.push([a,b]);
    }
    if(points.every(p=>seen.has(key(Math.floor(p.x),Math.floor(p.z))))) return map;
  }
  throw Error('No reachable PvE landscape');
}
