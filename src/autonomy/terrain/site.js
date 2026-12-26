import { blueprintSite, footprint } from './blueprintSite.js';
export { footprint };
import { Vec3 } from 'vec3';
import { randomUUID } from 'node:crypto';
import pathfinder from 'mineflayer-pathfinder';
import { fail } from '../../actions/result.js';
import { countItem, digWithTimeout, goTo, throwIfAborted } from '../../actions/helpers.js';
import { air, hazard, natural, solid } from '../mining/survey.js';
import { dig, guard, put } from '../mining/work.js';
import { checkDig } from '../mining/plan.js';
import { isNaturalTree } from '../../actions/gathering.js';
import { chopTrees, collectConnectedLogs } from '../skills/tree.js';
import { digNearbyDirt } from '../skills/shelter.js';
import { collectDrops } from '../skills/world.js';
import { plant, terrainBlock } from './manager.js';

const {goals}=pathfinder;
const dirt=['dirt','coarse_dirt','rooted_dirt'];
const stock=bot=>dirt.reduce((s,n)=>s+countItem(bot,n),0);
const leaf=b=>b?.name.endsWith('_leaves') && b.getProperties().persistent===false;
const idPattern=/^[0-9a-f-]{36}$/;

export function parameters(input) {
  if (input.blueprint) {
    const b = blueprintSite(input.blueprint, input.rotation);
    input = { ...input, width:b.width, length:b.length, height:b.clearance, margin:b.margin };
  }
  const {x,z,width=5,length=6,height=4,margin=1,rotation=0,underground_depth=6}=input;
  const target_y=input.target_y??'auto';
  const values=[x,z,width,length,height,margin,rotation,underground_depth];
  if (!values.every(Number.isInteger)||Math.abs(x)>29999900||Math.abs(z)>29999900 ||
      width<1||length<1||width>32||length>32||height<2||height>12||margin<0||margin>4||
      ![0,90,180,270].includes(rotation)||underground_depth<0||underground_depth>12||
      (target_y!=='auto'&&!Number.isInteger(target_y))) fail('INVALID_ARGUMENT','请检查西北角坐标、尺寸、朝向和深度');
  return {x,z,width,length,height,margin,rotation,underground_depth,target_y,blueprint:input.blueprint || undefined};
}

function outside(area,logs) {
  return logs.find(p=>p.x<area.x || p.z<area.z || p.x>=area.x+area.width || p.z>=area.z+area.length);
}

export async function inspect(t,ctx,input) {
  const a=parameters(input),area=footprint(a),bot=t.bot;
  const columns=[],roots=[],cover=[],cuts=[],fills=[],risks=[];
  let score=Infinity,y=null;
  function risk(reason,p,b) {
    if (risks.length<16) risks.push({reason,position:p,block:b?.name});
  }
  for(let i=0;i<area.width;i++) {
    t.check(ctx);
    for(let j=0;j<area.length;j++) {
      const x=area.x+i,z=area.z+j,c=t.column(x,z);
      if (!c) {risk('UNLOADED',{x,z});continue;}
      const p=new Vec3(x,c[2],z),b=bot.blockAt(p);
      if (!terrainBlock(b)||hazard(b)) risk(hazard(b)??'PROTECTED_BLOCK',p,b);
      columns.push({p,top:c[0]});
    }
    await new Promise(r=>setImmediate(r));
  }
  if (!columns.length) fail('UNLOADED','施工区域未加载，请先靠近',{risks});
  const low=Math.min(...columns.map(c=>c.p.y)),high=Math.max(...columns.map(c=>c.p.y));
  if(high-low>5) risk('SLOPE_TOO_STEEP',columns[0].p);
  const levels=a.target_y==='auto'?Array.from({length:Math.min(6,high-low+1)},(_,i)=>low+i):[a.target_y];
  for (const level of levels) {
    let cost=0,need=0,recovered=0;
    for(const {p} of columns) {
      if(Math.abs(level-p.y)>3){cost=Infinity;break;}
      need+=Math.max(0,level-p.y);
      for(let h=p.y;h>level;h--) {
        const b=bot.blockAt(new Vec3(p.x,h,p.z));
        if(!b||!natural(b)){cost=Infinity;break;}
        if (/dirt|grass_block/.test(b.name)){cost++;recovered++;}
        else cost+=3;
      }
    }
    cost+=need+Math.max(0,need-recovered-stock(bot))*2;
    if(cost<score){y=level;score=cost;}
  }
  if(y===null) {risk('SLOPE_TOO_STEEP',columns[0].p);y=low;}
  for(const [i,{p,top}] of columns.entries()) {
    if(i%30===0){await new Promise(r=>setImmediate(r));t.check(ctx);}
    const at=h=>new Vec3(p.x,h,p.z);
    if(Math.abs(p.y-y)>3) continue;
    for(let h=p.y+1;h<=Math.max(p.y+1,Math.min(top,y+a.height));h++) {
      const q=at(h),b=bot.blockAt(q);
      if (air(b)) continue;
      if (hazard(b)) {risk(hazard(b),q,b);continue;}
      if (b.name.endsWith('_log')&&!b.name.startsWith('stripped_')) {
        if(h===p.y+1 && isNaturalTree(bot,q)) roots.push(q);
        else if(!roots.some(r=>r.x===q.x && r.z===q.z)) risk('UNSAFE_LOG',q,b);
      } else if (plant(b.name)||leaf(b)) cover.push(q);
      else risk('PROTECTED_BLOCK',q,b);
    }
    for(let h=p.y;h>y;h--){
      const q=at(h),b=bot.blockAt(q);
      try {checkDig(pos=>bot.blockAt(pos),q);cuts.push(q);}
      catch(e){risk(e.reason??'UNSAFE_DIG',q,b);}
    }
    for(let h=p.y+1;h<=y;h++) fills.push(at(h));
    for(let d=0;d<Math.max(1,a.underground_depth);d++){
      const q=at(Math.min(p.y,y)-d),b=bot.blockAt(q);
      if(hazard(b)) risk(hazard(b),q,b);
      else if(air(b)) risk('CAVITY',q,b);
      else if(!solid(b)||(!terrainBlock(b)&&!natural(b))) risk('PROTECTED_BLOCK',q,b);
    }
  }
  for(const root of roots) {
    const b=bot.blockAt(root);
    if (!b) {risk('UNLOADED',root);continue;}
    const edge=outside(area,collectConnectedLogs(bot,root,b.name));
    if(edge) risk('TREE_OUTSIDE_SITE',edge,b);
  }
  const recycled=cuts.filter(p=>/dirt|grass_block/.test(bot.blockAt(p)?.name)).length;
  const summary={building:a.blueprint ? blueprintSite(a.blueprint,a.rotation) : undefined,area,origin:{x:a.x,z:a.z},rotation:a.rotation,target_y:y,build_y:y+1,trees_to_clear:roots.length,
    plants_to_clear:cover.length,blocks_to_dig:cuts.length,blocks_to_fill:fills.length,
    required_dirt:Math.max(0,fills.length-stock(bot)-recycled),estimated_reuse:recycled,
    underground_depth:a.underground_depth,feasible:!risks.length,risks,
    ready_to_build:!risks.length&&!roots.length&&!cover.length&&!cuts.length&&!fills.length};
  return {a:{...a,target_y:y},summary,roots,cover,cuts,fills};
}

function remember(t,site,id,stage) {
  const record={plan_id:id,args:site.a,stage,blocked:!site.summary.feasible,updated_at:Date.now()};
  t.plans.set(id,record);
  t.write('plan-'+id,record);
  t.preview={...site.summary,plan_id:id,stage,cuts:site.cuts,fills:site.fills,roots:site.roots};
}

async function approach(ctx,p,range=3) {
  guard(ctx);
  const {bot,signal}=ctx;
  if(bot.entity.position.distanceTo(p)>range) {
    await goTo(bot,new goals.GoalNear(p.x,p.y,p.z,range),{signal,timeoutMs:45000});
    bot.pathfinder.setGoal(null);
  }
  guard(ctx);
}

async function standAside(ctx,p) {
  const {bot,signal}=ctx;
  await approach(ctx,p);
  const feet=bot.entity.position;
  if(Math.abs(feet.x-p.x-0.5)<0.85 && Math.abs(feet.z-p.z-0.5)<0.85) {
    await goTo(bot,new goals.GoalInvert(new goals.GoalNear(p.x,p.y,p.z,2)),{signal,timeoutMs:7000});
    bot.pathfinder.setGoal(null);
    guard(ctx);
  }
}

export async function siteSkill(t,ctx,name,input) {
  const {bot,signal}=ctx;
  const id=input.plan_id||randomUUID();
  const old=input.plan_id && idPattern.test(id) && (t.plans.get(id)??t.read('plan-'+id));
  if(input.plan_id&&!old) fail('STALE_PLAN','未找到该维度的施工计划，请重新规划');
  const args=parameters(old?old.args:input);
  if (old?.args.blueprint && ['width','length','height','margin'].some(k=>args[k]!==old.args[k])) {
    fail('STALE_PLAN','蓝图尺寸或预留范围已变化，请重新规划');
  }
  if(old && old.stage==='plan_site' && old.blocked) fail('STALE_PLAN','该计划已被判定不安全，请重新规划');
  const execute=!['plan_site','verify_site'].includes(name);
  if(execute) {
    if(!['survival','creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','整地需要生存或创造模式');
    if(bot._movementProfile==='free') fail('UNSAFE_PROFILE','整地需要安全寻路');
    const cell=t.column(args.x,args.z);
    if(!cell) fail('UNLOADED','请先探索施工区域');
    await approach(ctx,new Vec3(args.x,cell[2]+1,args.z),4);
  }
  let site=await inspect(t,ctx,args);
  function validate(stage) {
    remember(t,site,id,stage);
    const data={...site.summary,plan_id:id};
    Object.assign(ctx.details,{data,can_resume:execute});
    if(!data.feasible) fail(data.risks[0].reason,'施工风险 '+data.risks[0].reason+' '+JSON.stringify(data.risks[0].position)+'，请检查地图或重新选址',{data,obstacle:data.risks[0].position});
    return data;
  }
  let data=validate(name);
  if(name==='plan_site') return data;
  if(name==='verify_site') {
    if(!data.ready_to_build) fail('SITE_NOT_READY','仍需清障或整平',{data});
    return data;
  }
  const progress=(stage,i,total)=>{
    t.check(ctx);guard(ctx);
    ctx.details.progress={stage,completed:i,total};
    if(i%5===0) ctx.log(stage+' '+i+'/'+total);
  };
  if(name!=='level_ground') {
    for (const [i,root] of site.roots.entries()) {
      progress('清理树木',i,site.roots.length);
      if(air(bot.blockAt(root))) continue;
      await approach(ctx,root);
      await chopTrees(ctx,{root,clearLeaves:false,allowScaffold:true,validateLogs(logs) {
        const edge=outside(site.summary.area,logs);
        if(edge) fail('TREE_OUTSIDE_SITE','相连原木超出施工范围 '+edge,{obstacle:edge});
      }});
      if(!air(bot.blockAt(root))) fail('TREE_REMAINS','目标树根未清除 '+root);
      ctx.details.partial=true;
    }
    for(const [i,p] of site.cover.entries()){
      progress('清理植被',i,site.cover.length);
      if(air(bot.blockAt(p))) continue;
      await approach(ctx,p);
      const b=bot.blockAt(p);
      if(air(b)) continue;
      if(hazard(b)||(!plant(b.name)&&!leaf(b))) fail('WORLD_CHANGED','清理位置已变化 '+p);
      await digWithTimeout(bot,b,7000);
      ctx.details.partial=true;
    }
    site=await inspect(t,ctx,site.a);
    data=validate('cleared');
    if(site.roots.length||site.cover.length) fail('SITE_NOT_CLEAR','植被清理不完整，请检查施工范围');
    if(name==='clear_site') return data;
  }
  if(site.roots.length||site.cover.length) fail('SITE_NOT_CLEAR','请先执行 clear_site');
  for(const [i,p] of site.cuts.sort((a,b)=>b.y-a.y).entries()) {
    progress('削高',i,site.cuts.length);
    await standAside(ctx,p);
    if(!terrainBlock(bot.blockAt(p))) fail('WORLD_CHANGED','削高位置已变化 '+p);
    await dig(ctx,p);
    if((i+1)%8===0||i===site.cuts.length-1) await collectDrops(ctx,p,5);
  }
  const area=site.summary.area;
  let missing=site.fills.length-stock(bot);
  if(missing>0 && input.auto_gather) {
    const excluded=p=>p.x>=area.x-1&&p.z>=area.z-1&&p.x<=area.x+area.width&&p.z<=area.z+area.length;
    await digNearbyDirt(ctx,new Vec3(args.x,site.a.target_y,args.z),missing,excluded);
    missing=site.fills.length-stock(bot);
  }
  if(missing>0) fail('INSUFFICIENT_MATERIAL','填土还差 '+missing+' 块',{missing:{dirt:missing}});
  for(const [i,p] of site.fills.sort((a,b)=>a.y-b.y).entries()){
    progress('填低',i,site.fills.length);
    await standAside(ctx,p);
    if(!air(bot.blockAt(p))) fail('WORLD_CHANGED','填补位置已变化 '+p);
    const material=dirt.find(n=>countItem(bot,n));
    if(!material) fail('INSUFFICIENT_MATERIAL','缺少填土');
    await put(ctx,p,material,new Vec3(0,-1,0));
    ctx.details.partial=true;
  }
  throwIfAborted(signal);
  site=await inspect(t,ctx,site.a);
  data=validate('verified');
  if(!data.ready_to_build) fail('SITE_NOT_READY','整地后验收未通过',{data});
  ctx.details.can_resume=false;
  return data;
}
