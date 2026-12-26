import { isSafeFood } from '../actions/food.js';
import { scanTerrain } from './terrain.js';
import { movement, remember } from './features.js';

function supplies(bot, session, items, safe, now) {
  const s = { count:0, points:0, best:0, reserve:0, saturation:bot.foodSaturation, safe,
    gold:0, enchanted:0, healing:0, regen:0, eating:session.use === 'eat' };
  for (const item of items) {
    const n = item.count ?? 1;
    if (item.name === 'potion') {
      const potion = item.componentMap?.get('potion_contents')?.data?.potionId;
      const name = bot.registry.potions?.[potion]?.name ?? item.nbt?.value?.Potion?.value ?? '';
      const effects = item.componentMap?.get('potion_contents')?.data?.customEffects ?? [];
      if (name.includes('healing') || effects.some(e=>bot.registry.effects?.[e.id]?.name==='InstantHealth')) s.healing += n;
      if (name.includes('regeneration') || effects.some(e=>bot.registry.effects?.[e.id]?.name==='Regeneration')) s.regen += n;
    }
    if (!isSafeFood(bot,item.name)) continue;
    if (item.name === 'golden_apple') s.gold += n;
    if (item.name === 'enchanted_golden_apple') s.enchanted += n;
    const food = bot.registry.foodsByName[item.name];
    s.count += n;
    s.points += n * food.foodPoints;
    s.best = Math.max(s.best,food.foodPoints);
    s.reserve += n * Math.min(food.saturation ?? 0, food.foodPoints * 2);
  }
  s.remaining = s.eating ? Math.max(0, 1.6 - (now-session.startedUse)/1000) : 0;
  return s;
}

// Project the falling player at tick resolution, stopping at the first known surface.
export function landing(bot, items, session) {
  const e = bot.entity, p=e.position, v=e.velocity;
  const result = { bucket:items.some(i=>i.name==='water_bucket'), active:!!session.clutch,
    known:!!e.onGround, height:0, allowed:false };
  if (!v || e.onGround || e.isInWater || v.y >= 0) return result;
  let dy=0, dx=0, dz=0, vy=v.y, drag=1;
  for (let t=1; t<=40; t++) {
    const last=dy;
    dx+=v.x*drag; dz+=v.z*drag; dy+=vy;
    drag*=0.91; vy=(vy-0.08)*0.98;
    for (let y=Math.floor(p.y+last); y>=Math.floor(p.y+dy); y--) {
      const pos=p.offset(dx,y-p.y,dz).floored();
      const b=bot.blockAt(pos,false);
      if (!b) return result;
      const water=b.name==='water', lava=b.name==='lava';
      if (!water && !lava && b.boundingBox!=='block') continue;
      const height=Math.max(0,p.y-y-1);
      const damage=water ? 0 : Math.max(0,Math.ceil((session.apex ?? p.y)-y-1-3));
      const allowed=session.allowClutch && !water && !lava && !bot.game?.dimension?.includes('nether')
        && !/magma|fire|cactus|chest|portal|fence/.test(b.name)
        && bot.blockAt(pos.offset(0,1,0),false)?.name==='air';
      return {...result, height, damage, dx, dz, time:t, water, lava, known:true, pos, allowed};
    }
  }
  return result;
}

export function enrich(s, bot, session, items, x, z, now, probe, walkable) {
  const e=bot.entity, p=e.position, v=e.velocity ?? {x:0,y:0,z:0};
  const forward = q => x*q.x+z*q.z, right = q => x*q.z-z*q.x;
  const effect = name => (e.effects?.[bot.registry.effectsByName?.[name]?.id]?.amplifier ?? -1)+1;
  const controls = key => !!bot.getControlState?.(key);
  const sprint=controls('sprint');
  s.motion={ forward:forward(v), right:right(v), up:v.y, ground:e.onGround, sprint,
    sneak:controls('sneak'), water:e.isInWater, lava:e.isInLava, fire:!!(e.metadata?.[0]&1),
    climbing:/ladder|vine/.test(bot.blockAt(p,false)?.name), air:(bot.oxygenLevel ?? 20)/20,
    yawSin:Math.sin(e.yaw ?? 0), yawCos:Math.cos(e.yaw ?? 0), pitch:(e.pitch ?? 0)/Math.PI*2,
    speed:effect('Speed')/3, slow:effect('Slowness')/3, strength:effect('Strength')/3,
    weak:effect('Weakness')/3, regen:effect('Regeneration')/3, poison:effect('Poison')/3,
    resistance:effect('Resistance')/3, absorption:effect('Absorption')/3, jumpBoost:effect('JumpBoost')/3,
    critical:!e.onGround && v.y<0 && !sprint && !e.isInWater };
  s.items=items;
  s.supplies=supplies(bot,session,items,!s.missile && !s.foes.some(f=>f.visible && (f.d<8 || f.ranged)),now);
  s.meal = s.supplies.count > s.supplies.gold + s.supplies.enchanted;
  if (e.onGround || session.apex == null || p.y>session.apex) session.apex=p.y;
  s.fall=landing(bot,items,session);
  const head=bot.blockAt(p.offset(0,2.9,0),false);
  s.fall.ceiling=head?.boundingBox==='empty' ? 4 : 2;
  s.extraSafe={};
  const dirs={forward:[x,z],back:[-x,-z],left:[z,-x],right:[-z,x]};
  for (const [action,keys] of Object.entries(movement)) {
    const axes=keys.filter(k=>dirs[k]);
    if (!axes.length) { s.extraSafe[action]=true; continue; }
    if (!axes.every(k=>s.safe[k])) continue;
    const delta=i=>axes.reduce((n,k)=>n+dirs[k][i],0)/Math.sqrt(axes.length);
    const reach=keys.includes('jump')?3.5:keys.includes('sprint')?2:1.25;
    s.extraSafe[action]=walkable(probe,delta(0),delta(1),reach,keys.includes('jump'));
  }
  s.players=Object.values(bot.entities).filter(q=>q!==e && (!session.pvp || s.foes.some(f=>f.entity===q)) && q.type==='player' && q.isValid!==false &&
    bot.players?.[q.username]?.gamemode!==3 && q.position.distanceTo(p)<=32)
    .sort((a,b)=>a.position.distanceTo(p)-b.position.distanceTo(p)).slice(0,3).map(q=>{
      const d=q.position.minus(p), dist=d.norm() || 1;
      return { f:forward(d),r:right(d),y:d.y,closing:q.velocity ? -d.dot(q.velocity)/dist : 0,
        facing:q.yaw==null ? 0 : (Math.sin(q.yaw)*d.x+Math.cos(q.yaw)*d.z)/dist,
        armed:!!q.equipment?.[0],shield:q.equipment?.[1]?.name==='shield' };
    });
  if (s.missile) {
    const m=s.missile.entity, d=m.position.minus(p);
    s.projectileData={f:forward(d),r:right(d),y:d.y,vf:forward(m.velocity),vr:right(m.velocity),
      vy:m.velocity.y,name:m.name,visible:true};
  }
  // Only scan the grid on policy observations, not on every safety-only tick.
  let grid;
  Object.defineProperty(s,'terrain',{get:()=>grid ??= scanTerrain(probe,x,z)});
  session.history ??= [];
  if (session.previous && (now-session.previous.time >= 180)) {
    const old=session.previous, target=s.foes.find(q=>q.entity===old.target);
    remember(session.history,session.lastAction,old.hp-s.hp,
      target?.hp != null && old.targetHP != null ? old.targetHP-target.hp : 0);
    session.previous=null;
  }
  session.previous ??= {time:now,hp:s.hp,target:s.foes[0]?.entity,targetHP:s.foes[0]?.hp};
  s.history=session.history.slice();
  return s;
}
