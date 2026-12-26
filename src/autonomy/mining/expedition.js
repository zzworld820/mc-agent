import { inRoomXZ as isInsideBasementFootprint } from './geometry.js';
import { StorageManager } from '../storage/manager.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';
import { config } from '../../config.js';
import { countItem, inventorySnapshot, sleep, throwIfAborted } from '../../actions/helpers.js';
import { fail, SkillError } from '../../actions/result.js';
import { isInsideHome, saveHome } from '../homeStore.js';
import { verifyHome } from '../skills/shelter.js';
import { auditRoom, down, up } from './basement.js';
import { air, cells, hazard, isWoodenDoor, key, scanOre, shaftLayout, solid, vec, walkable } from './survey.js';
import { boxNearCave, boxRisk, choosePlan, opensCave } from './plan.js';
import { checkFloor, dig, excavateLayer, goto, guard, hasIronGear, ladderTravel, lowerPair, passage, put, requireSupplies, sealShaft, step, supplies, toggleWoodenDoor } from './work.js';

const store = fileURLToPath(new URL('../../../data/mine.json', import.meta.url));
const identity = home => [config.minecraft.host,config.minecraft.port,home.dimension,key(home.origin),home.rotation,home.basement?.depth].join('/');
const startOf = home => shaftLayout(home).b.offset(0,-home.basement.depth,0);
const stored = (home,ctx) => {
  if (ctx.journal) return ctx.journal.read();
  if (!fs.existsSync(store)) return null;
  const data=JSON.parse(fs.readFileSync(store,'utf8'));
  return data.base===identity(home)?data:null;
};

export function hasActiveExpedition(home,ctx) {
  if (!home?.basement?.depth) return false;
  const job=stored(home,ctx);
  return !!job && job.stage!=='returned';
}

function save(ctx,home,job) {
  throwIfAborted(ctx.signal);
  job.base=identity(home);
  job.position=ctx.bot.entity.position.floored();
  if (ctx.journal) ctx.journal.write(job);
  else {
    fs.writeFileSync(store+'.tmp',JSON.stringify(job));
    fs.renameSync(store+'.tmp',store);
  }
  ctx.details.can_resume=true;
  ctx.details.stage=job.stage;
  ctx.details.progress={resource:job.resource, expected:job.box?.count ?? 0, collected:job.collected,
    route_step:job.index, route_length:job.route.length-1, layers:job.layers, pending:job.pending.length};
}

export async function preview(ctx,home,resource,radius,selected) {
  if (!home.basement?.depth || home.basement.depth < 3) {
    fail('NO_BASEMENT', '尚未建造地下室，请先执行 build_basement');
  }
  // 只要梯井和落脚点安全畅通就放行采矿，不再被旧的 ready=false 或缺火把死锁
  auditRoom(ctx.bot,home);
  if (home.basement.expanding) fail('EXPANSION_PENDING','先完成当前地下室扩建');
  if (!(home.basement.layers>=3)) fail('BASEMENT_INCOMPLETE','梯井已通，地下室尚未完工，请执行 build_basement');
  if (new StorageManager(ctx,home).active)
    fail('MIGRATION_INTERRUPTED','请先完成仓储迁移，避免采矿消耗在途物资');
  const start=startOf(home);
  const survey=await scanOre(ctx,resource,radius,start);
  const plan=await choosePlan(ctx,survey,home,start,selected);
  const cavePos=boxNearCave(p=>ctx.bot.blockAt(p),plan.box,home);
  const report=supplies(ctx.bot,plan.required);
  return { ...plan, near_cave:Boolean(cavePos), cave_at:cavePos ? {x:cavePos.x,y:cavePos.y,z:cavePos.z} : null, ...report, pending:survey.boxes.filter(b=>b.id!==plan.box.id), truncated:survey.truncated };
}

export function summarize(plan) {
  const {route,box,required,available,missing,optional_torches,rejected,near_cave,cave_at}=plan;
  const turns=route.filter(({pos},i)=>!i || i===route.length-1 ||
    !pos.minus(route[i-1].pos).equals(route[i+1].pos.minus(pos)));
  const caveTag=near_cave ? '（⚠️ 挨着地洞，开采时将启用挖一补一封墙）' : '';
  return {message:`矿区 ${box.id}，${box.count} 块矿，预计挖 ${required.blocks} 格、使用 ${required.ladder} 架梯子${caveTag}`,
    box,near_cave:Boolean(near_cave),cave_at:cave_at ?? null,required,available,missing,optional_torches,rejected,waypoints:turns.map(t=>t.pos),remaining_boxes:plan.pending.length};
}

function loadJob(home,ctx) {
  const job=stored(home,ctx);
  if (!job || job.stage==='returned') fail('NO_EXPEDITION','没有当前基地的外出记录');
  job.route=job.route.map(({pos,back})=>({pos:vec(pos),back:back && vec(back)}));
  job.back=vec(job.back);
  job.box.min=vec(job.box.min);
  job.box.max=vec(job.box.max);
  return job;
}

// 只登记实际挖通的出口。老存档的门仍可开关，新出口不装门。
function recordExit(ctx,home,from,pos) {
  if (!isInsideBasementFootprint(home,from) || isInsideBasementFootprint(home,pos)) return;
  const exits=home.basement.exits ??= [];
  if (exits.some(p=>key(p)===key(pos))) return;
  exits.push({x:pos.x,y:pos.y,z:pos.z});
  (ctx.persistHome ?? saveHome)(ctx.bot,home);
}

async function vertical(ctx,from,to,back,exit) {
  const {bot}=ctx;
  const dy=Math.sign(to.y-from.y);
  if (!dy) return;
  const low=Math.min(from.y,to.y), high=Math.max(from.y,to.y);
  const at=y=>new Vec3(from.x,y,from.z);
  let intact=true;
  for(let y=low;y<high;y++) if (bot.blockAt(at(y))?.name!=='ladder') intact=false;
  if (intact) return ladderTravel(ctx,from,from.y,to.y,exit);
  if (ctx.retreat) fail('LADDER_BROKEN','返程梯井不完整');
  if (dy<0) {
    const side=from.minus(back);
    await passage(ctx,side);
    for(let y=from.y;y>to.y;y--) {
      await lowerPair(ctx,at(y),back,{keepLanding:y===to.y+1 && high-low<3});
      if (high-y===2) await sealShaft(ctx,side.offset(0,-1,0),back);
    }
    await step(ctx,to,{climb:true});
  } else {
    // 向上先清头顶并提前装好下一格梯子，确保每步落脚都在梯子碰撞箱内，避免悬空滑落触发 OFF_ROUTE。
    try {
      for (let y = from.y; y < to.y; y++) {
        const p = at(y);
        await dig(ctx, p.offset(0, 2, 0));
        if (bot.blockAt(p)?.name !== 'ladder') await put(ctx, p, 'ladder', back);
        if (y + 1 < to.y && bot.blockAt(p.offset(0, 1, 0))?.name !== 'ladder') {
          await put(ctx, p.offset(0, 1, 0), 'ladder', back);
        }
        // 最后一层还在梯子上稳稳站着时，提前把出口两格挖空，避免爬到顶悬空挖出口那半秒滑落报 OFF_ROUTE
        if (exit && y === to.y - 1) {
          for (const q of [exit.offset(0, 1, 0), exit]) {
            if (!walkable(bot.blockAt(q))) await dig(ctx, q);
          }
        }
        const curY = bot.entity.position.floored().y;
        if (curY < y) await ladderTravel(ctx, from, curY, y);
        await step(ctx, p.offset(0, 1, 0), { climb: true });
        bot.setControlState('sneak', true);
      }
      if (exit) {
        const curY = bot.entity.position.floored().y;
        if (curY < to.y) await ladderTravel(ctx, from, curY, to.y);
        await passage(ctx, exit, { sealCeiling: true });
      }
    } finally { bot.clearControlStates(); }
  }
}

async function tunnel(ctx,home,job) {
  const {bot}=ctx;
  ctx.protect=home;
  for(let i=job.index+1;i<job.route.length;i++) {
    const {pos,back}=job.route[i];
    const from=job.route[i-1].pos;
    if (back) {
      const ascending=pos.y>from.y;
      const exit=ascending?job.route[i+1]?.pos:null;
      if (ascending && !exit) fail('NO_SAFE_PATH','上升梯井缺出口');
      await vertical(ctx,from,pos,back,exit);
      if (exit) i++;
    } else {
      if (opensCave(p=>bot.blockAt(p),pos,home,from.minus(pos))) fail('CAVITY','通道侧面出现大型空洞 '+pos);
      const outsideBasement = !isInsideBasementFootprint(home, pos);
      const tunnelOwn = new Set();
      for (const nodePos of [from, pos, job.route[i + 1]?.pos]) {
        if (!nodePos) continue;
        tunnelOwn.add(key(nodePos));
        tunnelOwn.add(key(nodePos.offset(0, 1, 0)));
      }
      await passage(ctx, pos, {
        sealCeiling: outsideBasement,
        sealSides: outsideBasement && !hasIronGear(bot),
        own: tunnelOwn,
      });
      recordExit(ctx,home,from,pos);
      if (isWoodenDoor(bot.blockAt(from))) {
        await toggleWoodenDoor(ctx, from, false).catch(() => {});
      }
      if (i%6===0 && countItem(bot,'torch') && air(bot.blockAt(pos)) && !job.route[i+1]?.back) {
        try {
          await put(ctx,pos,'torch',new Vec3(0,-1,0));
        } catch (e) {
          if (!['PLACE_FAILED','INSUFFICIENT_MATERIAL'].includes(e.reason)) throw e;
          (ctx.details.warnings ??= []).push('矿道火把未放置 '+pos);
        }
      }
    }
    job.index=i;
    job.collected=Math.max(0,countItem(bot,job.resource)-job.before[job.resource]);
    if (i%4===0 || back) ctx.log(`矿道 ${i}/${job.route.length-1}，当前 ${bot.entity.position.floored()}`);
    save(ctx,home,job);
  }
  job.stage='at_box';
  save(ctx,home,job);
}

async function mineBox(ctx,home,job) {
  const {bot}=ctx;
  const {box,back}=job;
  const top=job.route.at(-1).pos;
  ctx.protect=home;
  const risk=boxRisk(p=>bot.blockAt(p),box,home);
  if (risk) fail(risk.reason,'到达后发现矿区地质变化 '+risk.obstacle,risk);
  job.stage='excavating';
  const sealed = new Set();
  const skipped = new Set();
  const routeOwn = new Set();
  for (const stepNode of job.route) {
    routeOwn.add(key(stepNode.pos));
    routeOwn.add(key(stepNode.pos.offset(0, 1, 0)));
  }
  // 首轮先头后脚。之后每降一格，在矿区外侧续一格梯子。
  for(let y=top.y-job.layers; y>=box.min.y; y--) {
    const entry=new Vec3(top.x,y,top.z);
    const side=entry.offset(Math.sign(Math.max(box.min.x,Math.min(box.max.x,top.x))-top.x),0,
      Math.sign(Math.max(box.min.z,Math.min(box.max.z,top.z))-top.z));
    if (y<top.y) {
      await step(ctx,side.offset(0,1,0));
      await checkFloor(ctx,entry);
      await dig(ctx,entry);
      await put(ctx,entry,'ladder',back);
      await step(ctx,entry,{climb:true});
    }
    const layerOwn = new Set(routeOwn);
    for (let uy = y + 1; uy <= top.y + 1; uy++) {
      layerOwn.add(key(new Vec3(top.x, uy, top.z)));
      for (const p of cells({ min: vec(box.min).offset(0, uy - box.min.y, 0), max: vec(box.max).offset(0, uy - box.max.y, 0) })) {
        layerOwn.add(key(p));
      }
    }
    ctx.log(`开采 ${box.id}，当前 Y=${y}`);
    await excavateLayer(ctx,box,y,entry,new Set(),y+1,{sealed,skipped,careful:true,own:layerOwn,sealTop:y===top.y});
    job.layers++;
    job.collected=Math.max(0,countItem(bot,job.resource)-job.before[job.resource]);
    save(ctx,home,job);
  }
  for (const p of cells(box)) if (!sealed.has(key(p)) && !skipped.has(key(p)) && !walkable(bot.blockAt(p))) fail('INCOMPLETE_BOX','矿区尚有遗漏 '+p);
  job.stage='excavated';
  save(ctx,home,job);
}

export async function depositHarvest(ctx,home,before) {
  const {bot}=ctx;
  const manager=new StorageManager(ctx,home);
  manager.discover();
  if (!manager.book.boxes.length) return {storage:'inventory'};
  const items={};
  for (const [name,count] of Object.entries(inventorySnapshot(bot))) {
    // 圆石按总量保留一组，其他新增石料和矿物入库，不搬走出发前的工具及应急物资。
    const gain=name==='cobblestone' ? count-64 : count-(before[name]??0);
    if (gain>0 && ['ore','stone'].includes(manager.category(name))) items[name]=gain;
  }
  if (!Object.keys(items).length) return {storage:'kept',stored:{}};
  const {deposited}=await manager.run('storage_deposit',{mode:'specified',items});
  return {storage:'chest',stored:deposited};
}

// 返程只走记录中的通道，禁止再次开挖。偏离矿区时不能从坐标推断已经到家。
export async function retreat(ctx,home,job=loadJob(home,ctx)) {
  const {bot}=ctx;
  ctx.retreat=true;
  ctx.log('沿原矿道撤回，禁止挖路');
  const entry=job.route.at(-1).pos;
  if (job.index===job.route.length-1 && bot.entity.position.y<entry.y-0.45) {
    const y=bot.entity.position.floored().y;
    await goto(ctx,new Vec3(entry.x,y,entry.z));
    await ladderTravel(ctx,entry,y,entry.y,job.route[job.index-1]?.pos);
    job.index--;
  }
  // 竖井施工途中被打断时，进度仍在上一个水平落脚点。只使用已经装好的梯子。
  const next=job.route[job.index+1];
  if (next?.back) {
    const start=job.route[job.index].pos;
    const feet=bot.entity.position.floored();
    const shaft=new Vec3(start.x,feet.y,start.z);
    const onShaft=feet.equals(shaft) || feet.equals(shaft.minus(next.back));
    if (onShaft && feet.y!==start.y && feet.y>=Math.min(start.y,next.pos.y) && feet.y<=Math.max(start.y,next.pos.y)) {
      await ladderTravel(ctx,shaft,feet.y,start.y,job.route[job.index-1].pos);
      job.index--;
      save(ctx,home,job);
    }
  }
  const current=job.route[job.index].pos;
  if (!bot.entity.position.floored().equals(current)) {
    if (bot.entity.position.distanceTo(current)>10) fail('OFF_ROUTE','无法定位到记录的返程点 '+current,{safe:false});
    await goto(ctx,current);
  }
  while (job.index>0) {
    const {pos,back}=job.route[job.index];
    const prev=job.route[job.index-1].pos;
    if (back) {
      const exit=job.route[job.index-2]?.pos;
      await vertical(ctx,pos,prev,back,exit);
      if (exit) job.index--;
    } else {
      await step(ctx,prev,{climb:bot.blockAt(prev)?.name==='ladder' || bot.blockAt(prev.offset(0,-1,0))?.name==='ladder'});
      if (isWoodenDoor(bot.blockAt(pos))) {
        await toggleWoodenDoor(ctx, pos, false).catch(() => {});
      }
    }
    job.index--;
    save(ctx,home,job);
  }
  await up(ctx,home);
  // 只要已爬回地面安全屋，立刻把本次外出记为 returned，避免后续 verifyHome（如玩家开了大门）异常导致 mine.json 永久卡死
  job.collected=Math.max(0,countItem(bot,job.resource)-job.before[job.resource]);
  job.stage='returned';
  save(ctx,home,job);
  ctx.details.safe=true;
  ctx.details.can_resume=false;
  try {
    verifyHome(bot,home);
  } catch (e) {
    (ctx.details.warnings ??= []).push('回到地面安全屋后房屋核对提示：'+e.message);
  }
  try {
    return await depositHarvest(ctx,home,job.before);
  } catch (e) {
    throwIfAborted(ctx.signal);
    fail(e.reason ?? 'STORAGE_FAILED','采矿已结束，入库异常，未存物资留在背包：'+e.message,{...e.details,safe:ctx.details.safe,partial:true});
  }
}

export async function expedition(ctx,home,mode,args={}) {
  return trip(ctx,home,mode,args);
}

async function trip(ctx,home,mode,args) {
  const {bot}=ctx;
  const resource=args.resource ?? 'coal';
  if (mode==='return_to_base') {
    ctx.retreat=true;
    const job=stored(home,ctx);
    if (job && job.stage!=='returned') return {message:'沿矿道返回基地',...await retreat(ctx,home)};
    await up(ctx,home);
    return {message:'已回到地面基地',safe:true};
  }
  let job;
  if (mode==='dig_to_target') {
    if (!['survival','creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','开挖矿道需要生存或创造模式');
  } else if (bot.game.gameMode!=='survival') {
    fail('WRONG_MODE','创造模式挖矿不会掉落矿石；测试矿道可用 dig_to_target，实际采矿请切回生存模式');
  }
  if (mode==='excavate_box') {
    job=loadJob(home,ctx);
    if (job.stage!=='at_box') fail('WRONG_STAGE','先执行 dig_to_target 或撤回');
    if (!bot.entity.position.floored().equals(job.route.at(-1).pos)) fail('OFF_ROUTE','不在矿区入口');
  } else {
    const previous=stored(home,ctx);
    if (previous && previous.stage!=='returned') {
      const feet = bot.entity.position.floored();
      const atBase = isInsideHome(bot, home) || (isInsideBasementFootprint(home, feet) && feet.y === home.origin.y - home.basement.depth);
      if (atBase && (previous.index ?? 0) === 0) {
        previous.stage = 'returned';
        save(ctx, home, previous);
        ctx.log('检测到上次矿道任务已退回基地，已自动清理残留状态');
      } else {
        fail('EXPEDITION_ACTIVE','已有未结束的矿道任务，先返回或完成当前开采');
      }
    }
    const plan=await preview(ctx,home,resource,args.radius,args.box_id);
    Object.assign(ctx.details,summarize(plan));
    delete ctx.details.message;
    requireSupplies(bot,plan.required);
    await down(ctx,home);
    const before=inventorySnapshot(bot);
    before[resource] ??= 0;
    job={...plan,resource,before,index:0,layers:0,collected:0,stage:'tunnel'};
    save(ctx,home,job);
  }
  try {
    if (job.stage==='tunnel') await tunnel(ctx,home,job);
    if (mode==='dig_to_target') return {message:'已到矿区入口，可以开采或返程',partial:false,can_resume:true};
    await mineBox(ctx,home,job);
    const storage=await retreat(ctx,home,job);
    return {
      message:`已返回基地，矿区 ${job.box.id} 采完，实际获得 ${job.resource} ${job.collected} 个（剩余候选矿区 ${job.pending.length} 个），`+
        (storage.storage==='chest'?'多余石料与新增矿石已入库':storage.storage==='kept'?'保留随身口粮和石料，无需入库':'未发现箱子，物资保留在背包'),
      status:'success', reason:null, partial:false, can_resume:false, ...storage,
    };
  } catch (err) {
    throwIfAborted(ctx.signal);
    if (!ctx.retreat) {
      ctx.details.interrupted_at=bot.entity.position.floored();
      try {
        await retreat(ctx,home,job);
        ctx.details.returned=true;
        ctx.details.safe=true;
        const cleanMsg=String(err.message ?? '').replace(/，?停止作业，请先撤退/g,'');
        throw new SkillError(err.reason ?? 'EXECUTION_FAILED', `${cleanMsg}；已自动沿原矿道安全撤回地面基地`, {
          ...(err.details ?? {}),
          safe: true,
          returned: true,
        });
      }
      catch (back) {
        if (back instanceof SkillError && back.details?.returned) throw back;
        ctx.details.retreat_error=back.message;
        ctx.details.safe=false;
      }
    }
    throw err;
  }
}
