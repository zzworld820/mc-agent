import { inRoomXZ, basementArea } from './geometry.js';
import { Vec3 } from 'vec3';
import { SkillError, fail } from '../../actions/result.js';
import { throwIfAborted } from '../../actions/helpers.js';
import { air, cells, contains, directions, hazard, horizontal, isWoodenDoor, key, natural, shaftLayout, solid, tier, vec, walkable } from './survey.js';
import { getActiveV2 } from '../../v2/scheduler.js';

// 记录近期已确认无安全路线的矿区，避免 AI 反复扫出同一死胡同矿区并循环重试浪费 token
const UNREACHABLE_TTL_MS = 10 * 60 * 1000;
const unreachableBoxCache = new Map();

function unreachableKey(home, boxId) {
  if (!home?.origin || !boxId) return null;
  return `${home.origin.x},${home.origin.y},${home.origin.z}/${home.basement?.depth ?? 0}/${boxId}`;
}

function baseKeyOf(home) {
  if (!home?.origin) return null;
  return `${home.origin.x},${home.origin.y},${home.origin.z}/${home.basement?.depth ?? 0}`;
}

export function markBoxUnreachable(home, boxId, reason = 'NO_SAFE_PATH') {
  const k = unreachableKey(home, boxId);
  if (!k) return;
  unreachableBoxCache.set(k, { reason, until: Date.now() + UNREACHABLE_TTL_MS });
  const bk = baseKeyOf(home);
  if (bk) {
    try { getActiveV2()?.markUnreachableBox(bk, boxId, reason); } catch {}
  }
}

export function isBoxUnreachable(home, boxId) {
  const k = unreachableKey(home, boxId);
  if (!k) return false;
  const entry = unreachableBoxCache.get(k);
  if (entry) {
    if (entry.until > Date.now()) return true;
    unreachableBoxCache.delete(k);
  }
  const bk = baseKeyOf(home);
  if (bk) {
    try {
      if (getActiveV2()?.isUnreachableBox(bk, boxId)) return true;
    } catch {}
  }
  return false;
}

export function clearUnreachableBoxes(home) {
  if (!home?.origin) {
    unreachableBoxCache.clear();
    try { getActiveV2()?.clearUnreachableBoxes(null); } catch {}
    return;
  }
  const prefix = `${home.origin.x},${home.origin.y},${home.origin.z}/`;
  for (const k of unreachableBoxCache.keys()) {
    if (k.startsWith(prefix)) unreachableBoxCache.delete(k);
  }
  const bk = baseKeyOf(home);
  if (bk) {
    try { getActiveV2()?.clearUnreachableBoxes(bk); } catch {}
  }
}

export function protectedCell(home, p) {
  if (!home) return false;
  const {width,depth,height} = home.footprint;
  const rel = p.minus(vec(home.origin));
  if (home.basement?.depth && rel.y < -1 && inRoomXZ(home,p)) {
    const {min,top}=basementArea(home);
    if (p.y===min.y-1 || p.y>top) return true;
  }
  if (rel.x<0 || rel.z<0 || rel.x>=width || rel.z>=depth) return false;
  if (rel.y >= -1) return rel.y < height;
  const shaft = shaftLayout(home);
  return rel.y >= -(home.basement?.depth ?? 4)-1 &&
    (rel.y === -(home.basement?.depth ?? 4)-1 || [shaft.a,shaft.b,shaft.support].some(v => v.x===p.x && v.z===p.z));
}

export function checkDig(read, pos, home = null) {
  const b = read(pos);
  const risk = hazard(b);
  if (risk) fail(risk, `施工点 ${pos} 存在 ${b?.name ?? '未加载区块'}`, { obstacle: pos });
  if (air(b)) return;
  if ((home && protectedCell(home,pos)) || !natural(b)) fail('PROTECTED_BLOCK', `禁止破坏 ${b.name} ${pos}`, {obstacle:pos});
  for (const dir of directions) {
    const next = pos.plus(dir), neighbor = read(next);
    const danger = hazard(neighbor);
    if (danger) fail(danger, `开挖 ${pos} 将暴露 ${neighbor?.name ?? '未知区域'} ${next}`, {obstacle:next});
  }
}

// 2 格宽且前后贯通的空腔直接绕开；一格宽的已开矿道仍可复用。skipDir 用于跳过刚走过来的来路方向，避免把自家矿道拐角误判成侧面空洞。
export function opensCave(read, p, home, skipDir = null) {
  if (home) {
    if (inRoomXZ(home,p,1) && p.y>=home.origin.y-(home.basement?.depth??0)) return false;
  }
  for (const d of horizontal) {
    if (skipDir && d.equals(skipDir)) continue;
    const side=p.plus(d);
    if (!air(read(side)) || !air(read(side.offset(0,1,0)))) continue;
    const normal=new Vec3(d.z,0,-d.x);
    for (const n of [normal,normal.scaled(-1)]) {
      if ([side.plus(n),side.plus(d),side.plus(d).plus(n)].every(q=>air(read(q)) && air(read(q.offset(0,1,0))))) return true;
    }
  }
  return false;
}

// 加权 A*，三维图中以整段梯井作为垂直边。路径只含相邻水平格与已验算的竖井。
class Queue {
  items = [];
  push(node) {
    let i = this.items.length;
    while (i && this.items[(i-1)>>1].f > node.f) {
      this.items[i] = this.items[(i-1)>>1];
      i = (i-1)>>1;
    }
    this.items[i] = node;
  }
  pop() {
    const root = this.items[0], tail = this.items.pop();
    if (!this.items.length) return root;
    let i=0;
    while (2*i+1 < this.items.length) {
      let child = 2*i+1;
      if (this.items[child+1]?.f < this.items[child].f) child++;
      if (tail.f <= this.items[child].f) break;
      this.items[i] = this.items[child];
      i=child;
    }
    this.items[i]=tail;
    return root;
  }
}

export function boxRisk(read, box, home) {
  for (const p of cells(box,2)) {
    const b = read(p);
    const reason = hazard(b);
    if (reason) return {reason, obstacle:p, block:b?.name};
    if (!contains(box,p)) continue;
    if (opensCave(read,p,home)) return {reason:'CAVITY',obstacle:p};
    if ((home && protectedCell(home,p)) || (!natural(b) && !air(b))) return {reason:'PROTECTED_BLOCK',obstacle:p};
  }
  return null;
}

/** 检测矿区本体或紧邻 1 格是否挨着地洞或镂空（2×2+ 空洞、1 格宽连通空腔、脚下/头顶镂空），供 AI 选矿与挖一补一封墙判断 */
export function boxNearCave(read, box, home) {
  for (const p of cells(box, 1)) {
    if (opensCave(read, p, home)) return p;
    if (contains(box, p)) continue;
    if (home?.basement?.depth && inRoomXZ(home, p, 1) && p.y >= home.origin.y - home.basement.depth) continue;
    // 紧挨着矿区的格子本身是空气，且向外连通另一格外部空气（例如侧面裂缝、下方悬空或上方镂空）
    if (air(read(p)) && directions.some(d => !contains(box, p.plus(d)) && air(read(p.plus(d))))) return p;
  }
  return null;
}

function floorCost(read, p) {
  const floor = p.offset(0,-1,0), b = read(floor);
  if (hazard(b)) return Infinity;
  if (solid(b)) return 0;
  if (!air(b) || !solid(read(floor.offset(0,-1,0))) || hazard(read(floor.offset(0,-1,0)))) return Infinity;
  return horizontal.every(d => solid(read(floor.plus(d))) && !hazard(read(floor.plus(d)))) ? 8 : Infinity;
}

export function planPath(read, start, goal, {home, avoid, maxNodes=1800, forbidden = new Set()} = {}) {
  const open = new Queue(), costs = new Map();
  const h = p => Math.abs(p.x-goal.x)+Math.abs(p.z-goal.z)+Math.abs(p.y-goal.y)*4;
  const offer = (pos,g,parent,dir,back) => {
    const id = key(pos) + '/' + dir;
    if (g >= (costs.get(id) ?? Infinity)) return;
    costs.set(id,g);
    open.push({ pos,g,id,parent,dir,back,f:g+h(pos)*2.6 });
  };
  const allowed = p => !(avoid && contains(avoid,p)) && !forbidden.has(key(p));
  function passage(p) {
    if (!allowed(p)) return Infinity;
    if (opensCave(read,p,home)) return Infinity;
    let cost = 1 + floorCost(read,p);
    for (const v of [p,p.offset(0,1,0)]) {
      const b = read(v);
      if (hazard(b) || !allowed(v) || (b?.name==='ladder' && home && protectedCell(home,v))) return Infinity;
      if (walkable(b) || isWoodenDoor(b)) continue;
      checkDig(read,v,home);
      cost += 0.8;
    }
    return cost;
  }
  offer(start,0,null,-1);
  let remaining = maxNodes;
  while (open.items.length && remaining-- > 0) {
    const node = open.pop();
    if (node.g !== costs.get(node.id)) continue;
    const p = node.pos;
    if (p.equals(goal) && !node.back) {
      const route = [];
      for (let n=node; n; n=n.parent) route.push({pos:n.pos, back:n.back});
      return route.reverse();
    }
    for (const [i,d] of horizontal.entries()) {
      const q=p.plus(d);
      if (node.back?.equals(d) || node.back?.equals(d.scaled(-1))) continue;
      try {
        const cost = passage(q);
        if (Number.isFinite(cost)) offer(q,node.g+cost+(node.dir>=0 && node.dir!==i ? 5 : 0),node,i);
      } catch (e) { if (!(e instanceof SkillError)) throw e; }
    }
    if (p.y===goal.y || !node.parent || protectedCell(home,p) || (goal.x===p.x && goal.z===p.z)) continue;
    const end = new Vec3(p.x,goal.y,p.z);
    const low = Math.min(p.y,end.y), high = Math.max(p.y,end.y);
    if (!solid(read(new Vec3(p.x,low-1,p.z)))) continue;
    // 预留梯背、侧工作列与上下两个落脚点，避开来路。
    for (const back of horizontal) {
      if (node.parent.pos.equals(p.plus(back)) || node.parent.pos.equals(p.minus(back))) continue;
      let valid = true;
      try {
        for (let y=low; y<=high+1 && valid; y++) {
          const a = new Vec3(p.x,y,p.z);
          if (y<high && (!solid(read(a.plus(back))) || hazard(read(a.plus(back))) || !allowed(a.plus(back)))) valid=false;
          for (const v of [a,a.minus(back)]) {
            if (!allowed(v) || protectedCell(home,v) || hazard(read(v))) { valid=false; break; }
            if (y<high && opensCave(read,v,home)) { valid=false; break; }
            if (v.equals(a) && read(v)?.name==='ladder') continue;
            if (y<high && air(read(v))) { valid=false; break; }
            checkDig(read,v,home);
          }
        }
        if (valid && floorCost(read,new Vec3(p.x,low,p.z).minus(back)) === 0) {
          offer(end,node.g+4*(high-low)+5,node,4+horizontal.indexOf(back),back);
        }
      } catch (e) { if (!(e instanceof SkillError)) throw e; }
    }
  }
  return null;
}

export function accessPoints(box) {
  const {min,max}=box;
  // 首轮依次挖头部、脚部；单层矿只额外清出一格头部空间。
  const y = Math.max(min.y,max.y-1);
  return [
    [new Vec3(min.x-1,y,min.z), horizontal[3]],
    [new Vec3(max.x+1,y,max.z), horizontal[2]],
    [new Vec3(min.x,y,max.z+1), horizontal[1]],
    [new Vec3(max.x,y,min.z-1), horizontal[0]],
  ];
}

export function estimate(read, route, box) {
  const blocks = new Map(), fills = new Set();
  let ladders=0;
  const add = p => {
    const block = read(p);
    if (natural(block)) blocks.set(key(p), block);
  };
  for (const [i,{pos,back}] of route.entries()) {
    if (back) {
      const prev = route[i-1].pos;
      for (let y=Math.min(prev.y,pos.y); y<=Math.max(prev.y,pos.y)+1; y++) {
        const v = new Vec3(pos.x,y,pos.z);
        add(v); add(v.minus(back));
        if (y < Math.max(prev.y,pos.y) && read(v)?.name !== 'ladder') ladders++;
      }
    } else {
      add(pos); add(pos.offset(0,1,0));
      if (air(read(pos.offset(0,-1,0)))) fills.add(key(pos));
    }
  }
  for (const p of cells(box)) {
    add(p);
    if (box.min.y === box.max.y) add(p.offset(0,1,0));
  }
  const entry=route.at(-1).pos;
  for (let y=entry.y-1; y>=box.min.y; y--) {
    const p = new Vec3(entry.x,y,entry.z);
    add(p);
    if (read(p)?.name !== 'ladder') ladders++;
  }
  const picks=[0,0,0];
  for (const b of blocks.values()) {
    if (/dirt|grass_block|clay/.test(b.name)) continue;
    for (let i=0; i<=tier(b); i++) picks[i]++;
  }
  return { ladder:ladders, blocks:blocks.size, pick_uses:picks[0], stone_uses:picks[1], iron_uses:picks[2],
    fill:8+fills.size, food:1, weapon:1, slots:Math.ceil(blocks.size/64)+3, torch:Math.ceil(route.length/10) };
}

export async function choosePlan(ctx, survey, home, start, selected) {
  const {bot,signal}=ctx;
  const cache = new Map();
  const read = p => {
    const k=key(p);
    if (!cache.has(k)) cache.set(k,bot.blockAt(p));
    return cache.get(k);
  };
  let checked=0;
  const rejected = [];
  for (const box of survey.boxes) {
    if (selected && selected !== box.id) continue;
    if (!selected && isBoxUnreachable(home, box.id)) continue;
    throwIfAborted(signal);
    if (++checked>80) break;
    const risk = boxRisk(read,box,home);
    if (risk) { rejected.push({id:box.id,...risk}); continue; }
    const access=accessPoints(box).sort(([a],[b]) => a.distanceTo(start)-b.distanceTo(start));
    for (const [entry,back] of access) {
      await new Promise(resolve => setImmediate(resolve));
      throwIfAborted(signal);
      const forbidden = new Set();
      let valid=true;
      for (let y=entry.y-1;y>=box.min.y;y--) {
        const p = new Vec3(entry.x,y,entry.z);
        if (protectedCell(home,p) || !solid(read(p.plus(back))) || !natural(read(p))) valid=false;
        forbidden.add(key(p.plus(back)));
      }
      if (!valid || floorCost(read,new Vec3(entry.x,box.min.y,entry.z)) !== 0) continue;
      const excavation = {min:box.min,max:new Vec3(box.max.x,entry.y+1,box.max.z)};
      for (const p of cells(excavation)) {
        const b = read(p);
        if (protectedCell(home,p) || (!natural(b) && !air(b)) || (p.y===box.min.y && !Number.isFinite(floorCost(read,p)))) {valid=false; break;}
      }
      if (!valid) continue;
      const route=planPath(read,start,entry,{home,avoid:excavation,forbidden});
      if (!route || route.at(-1).back) continue;
      const required=estimate(read,route,box);
      return { box, route, back, required, rejected:rejected.slice(0,5) };
    }
    markBoxUnreachable(home, box.id, 'NO_SAFE_PATH');
    rejected.push({id:box.id,reason:'NO_SAFE_PATH'});
    if (rejected.filter(r => r.reason==='NO_SAFE_PATH').length>=12) break;
  }
  if (!checked) fail('STALE_PLAN','指定矿区已变化，请重新扫描');
  const msg = selected
    ? `矿区 ${selected} 没有安全路线（已自动标记跳过），请换其他矿区或省略 box_id 自动挑选最近可达矿区`
    : '当前候选矿区没有安全路线，未开挖';
  fail('NO_SAFE_PATH', msg, {rejected:rejected.slice(0,8), checked, failed_box_id:selected ?? null});
}
