import { Vec3 } from 'vec3';
import { fail } from '../../actions/result.js';
import { basementArea, exits } from '../mining/geometry.js';
import { air, hazard, horizontal, key, shaftLayout, solid, vec, walkable } from '../mining/survey.js';

export const isBox = block => ['chest','barrel'].includes(block?.name);
const facing = { north:[0,0,-1], east:[1,0,0], south:[0,0,1], west:[-1,0,0] };

export function boxParts(bot, pos) {
  const block = bot.blockAt(pos);
  if (!block) fail('UNLOADED','箱子所在区块未加载 '+pos);
  if (!isBox(block)) return [];
  const { type, facing:direction } = block.getProperties();
  if (block.name === 'barrel' || !type || type === 'single') return [pos];
  const [x,,z] = facing[direction];
  const side = new Vec3(-z,0,x).scaled(type === 'left' ? 1 : -1);
  const other = pos.plus(side);
  const partner = bot.blockAt(other);
  if (partner?.name !== 'chest' || partner.getProperties().facing !== direction ||
      partner.getProperties().type !== (type === 'left' ? 'right' : 'left'))
    fail('STOCK_MISMATCH','大箱子两半不匹配，请刷新 '+pos);
  return [pos,other].sort((a,b)=>a.x-b.x || a.z-b.z);
}

export function room(home,location) {
  if (location==='ground') return { min:vec(home.bounds.min), max:vec(home.bounds.max), entry:vec(home.insidePos) };
  if (location==='granary') {
    const g=home?.granary;
    if (!g?.bounds?.min || !g?.bounds?.max || !g?.entry) fail('NO_GRANARY','请先建造农场粮仓');
    return {
      min:vec(g.bounds.min),
      max:vec(g.bounds.max),
      entry:vec(g.entry),
      gatePos:g.gatePos ? vec(g.gatePos) : null,
      outsidePos:g.outsidePos ? vec(g.outsidePos) : null,
    };
  }
  if (!home.basement?.ready) fail('NO_BASEMENT','请先完成地下室验收');
  const {min,max}=basementArea(home);
  return { min, max, entry:shaftLayout(home).b.offset(0,-home.basement.depth,0) };
}

export function inside({min,max},p) {
  return p.y>=min.y && p.y<=max.y && p.x>=min.x && p.z>=min.z && p.x<=max.x && p.z<=max.z;
}

function clear(bot,p) {
  const b=bot.blockAt(p);
  return walkable(b) && !hazard(b) && b.name!=='ladder';
}

function standable(bot,p) {
  const floor=bot.blockAt(p.offset(0,-1,0));
  return solid(floor) && !hazard(floor) && clear(bot,p) && clear(bot,p.offset(0,1,0));
}

export function places({min,max}) {
  const result=[];
  for(let x=min.x;x<=max.x;x++) for(let z=min.z;z<=max.z;z++) result.push(new Vec3(x,min.y,z));
  return result;
}

// 以门内或下梯点为起点，验证放置后仍能通往其他箱子和出口。
export function reachable(bot,area,blocked) {
  const seen=new Set();
  const queue=[area.entry];
  for (const p of queue) {
    const id=key(p);
    if (seen.has(id) || blocked.has(id) || !inside(area,p) || !standable(bot,p)) continue;
    seen.add(id);
    for (const d of horizontal) queue.push(p.plus(d));
  }
  return seen;
}

export function access(bot,area,target) {
  const seen=reachable(bot,area,new Set());
  const targets=Array.isArray(target) ? target : [target];
  const unique=new Map();
  for (const t of targets) {
    for (const d of horizontal) {
      const p=t.plus(d);
      if (seen.has(key(p))) unique.set(key(p),p);
    }
  }
  return [...unique.values()]
    .sort((a,b)=>a.distanceTo(bot.entity.position)-b.distanceTo(bot.entity.position));
}

function proposals(bot,home,location,double,category,boxes) {
  const area=room(home,location);
  const below=location==='basement';
  const { a,b,support,back }=shaftLayout(home);
  const project=p=>new Vec3(p.x,area.min.y,p.z);
  const protectedCells=below ? [a,b,support,b.minus(back)] : [a,b,area.entry];
  const reserved=new Set(protectedCells.map(p=>key(project(p))));
  const all=places(area);
  const existing=all.filter(p=>isBox(bot.blockAt(p)));
  const exitsToKeep=[project(b)];
  if (below) {
    const portals=exits(home);
    for(const p of all) {
      if (portals.some(q=>Math.abs(p.x-q.x)+Math.abs(p.z-q.z)<=1)) {
        reserved.add(key(p));
        exitsToKeep.push(p);
      }
      if (horizontal.some(d=> !inside(area,p.plus(d)) && clear(bot,p.plus(d)) && clear(bot,p.plus(d).offset(0,1,0)))) {
        reserved.add(key(p));
        exitsToKeep.push(p);
      }
    }
  }
  const before=reachable(bot,area,new Set());
  const candidates=below ? all : (home.slots.chest ?? []).map(vec);
  const empty=candidates.filter(p=>!reserved.has(key(p)) && inside(area,p) && standable(bot,p) &&
    air(bot.blockAt(p)) && air(bot.blockAt(p.offset(0,1,0))) &&
    horizontal.every(d=>bot.blockAt(p.plus(d))?.name!=='chest'));
  const options=[];
  for (const p of empty) {
    const pairs=double ? empty.filter(q=>p.distanceTo(q)===1).map(q=>[p,q]) : [[p]];
    for (const positions of pairs) {
      const after=reachable(bot,area,new Set(positions.map(key)));
      if (exitsToKeep.some(q=>before.has(key(q)) && !after.has(key(q)))) continue;
      if (existing.some(q=>!horizontal.some(d=>after.has(key(q.plus(d)))))) continue;
      const side=horizontal.find(d=>positions.every(q=>after.has(key(q.plus(d)))));
      if (!side) continue;
      const score=positions.reduce((s,q)=>s+
        (horizontal.some(d=>!inside(area,q.plus(d))) ? 20 : 0) +
        (boxes.some(box=>box.category===category && vec(box.position).distanceTo(q)<=2) ? 4 : 0)
        -area.entry.distanceTo(q),0);
      options.push({ location, positions, stands:positions.map(q=>q.plus(side)), score });
    }
  }
  return options.sort((a,b)=>b.score-a.score);
}

// 每个计划最多放一个逻辑容器（单箱或双箱），或两个彼此隔离的单箱。
export function layout(bot,home,boxes,{category='mixed',location='auto',count=1,prefer_double=true}) {
  const locations=location==='auto' ?
    (category==='mixed' ? ['ground','basement'] : ['basement','ground']) : [location];
  for (const where of locations) {
    if (where==='basement' && !home.basement?.ready) continue;
    const area=room(home,where);
    if (!places(area).every(p=>bot.blockAt(p))) fail('UNLOADED','选址区域未加载，请回到基地后重试');
    let proposal;
    if (count===2 && prefer_double) proposal=proposals(bot,home,where,true,category,boxes)[0];
    if (!proposal) {
      const singles=proposals(bot,home,where,false,category,boxes);
      if (count===1) proposal=singles[0];
      else {
        for(const one of singles) {
          const p=one.positions[0];
          const afterFirst={blockAt:q=>q.equals(p)?{name:'chest'}:bot.blockAt(q)};
          const two=proposals(afterFirst,home,where,false,category,boxes)[0];
          if (!two) continue;
          proposal={location:where, positions:[p,two.positions[0]], stands:[one.stands[0],two.stands[0]]};
          break;
        }
      }
    }
    if (!proposal) continue;
    const {positions,stands}=proposal;
    const double=positions.length===2 && positions[0].distanceTo(positions[1])===1;
    return {feasible:true,location:where,category,count,prefer_double,positions,stands,
      container_type: double?'double_chest':'chest',required:{chest:count},added_slots:count*27};
  }
  if (location==='basement' && !home.basement?.ready) fail('NO_BASEMENT','地下室尚未验收');
  fail('NO_STORAGE_SPACE','没有兼顾开盖、通行和梯井安全的箱位，请扩建或清理预留位',{feasible:false});
}
