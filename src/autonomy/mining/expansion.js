import { inventorySnapshot, countItem, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { StorageManager } from '../storage/manager.js';
import { reachable, room, places } from '../storage/layout.js';
import { auditRoom, down, up, saveProgress } from './basement.js';
import { depositHarvest, hasActiveExpedition } from './expedition.js';
import { basementArea, exitCells, inRoomXZ } from './geometry.js';
import { air, cells, contains, hazard, horizontal, key, natural, solid, tier } from './survey.js';
import { dig, excavateLayer, goto, guard, passage, requireSupplies, supplies } from './work.js';

// 四面统一计算。距离以固定的梯井落脚点为准，避免扩建后中心跟着漂移。
export function planExpansion(ctx,home,{forStone=false}={}) {
  const {bot}=ctx;
  const area=room(home,'basement');
  if (hasActiveExpedition(home,ctx)) fail('EXPEDITION_ACTIVE','先沿矿道返回基地');
  auditRoom(bot,home);
  const {min,max,top}=basementArea(home);
  const accessible=reachable(bot,area,new Set());
  const reserved=exitCells(home);
  const pending=home.basement.expanding;
  const rejected=[], plans=[];
  for (const dir of horizontal) {
    if(pending && pending.direction!==key(dir)) continue;
    const edge=dir.x+dir.z>0 ? max : min;
    const a=dir.x ? edge.offset(dir.x,0,min.z-edge.z) : edge.offset(min.x-edge.x,0,dir.z);
    const b=dir.x ? edge.offset(dir.x,0,max.z-edge.z) : edge.offset(max.x-edge.x,0,dir.z);
    const strip={min:a,max:b};
    const volume={min:a,max:b.offset(0,top-min.y,0)};
    const entry=places(strip).filter(p=>accessible.has(key(p.minus(dir))))
      .sort((p,q)=>p.distanceTo(area.entry)-q.distanceTo(area.entry))[0];
    const required={pick_uses:0,stone_uses:0,iron_uses:0,slots:2,torch:1};
    let risk, stone=0, blocks=0;
    for(const p of cells(volume,1)) {
      const inside=contains(volume,p);
      const block=bot.blockAt(p);
      const reason=hazard(block) ?? (reserved.has(key(p)) ? 'MINE_EXIT' : null);
      if (reason) {risk={reason,p};break;}
      if (inRoomXZ(home,p) && p.y>=min.y && p.y<=top) continue;
      if (inside && pending && air(block)) continue;
      if (!solid(block)) {risk={reason:'CAVITY',p};break;}
      if (!inside) continue;
      if (!natural(block)) {risk={reason:'PROTECTED_BLOCK',p};break;}
      blocks++;
      if(block.name==='stone') stone++;
      if(!/dirt|grass_block|clay/.test(block.name)) required.pick_uses++;
      if(tier(block)>=1) required.stone_uses++;
      if(tier(block)>=2) required.iron_uses++;
    }
    if(!risk && forStone && !stone && !pending) risk={reason:'NO_STONE'};
    if(!entry || risk) {
      rejected.push({direction:key(dir),...risk,reason:risk?.reason??'UNREACHABLE'});
      continue;
    }
    const bounds={min:min.offset(Math.min(0,dir.x),0,Math.min(0,dir.z)),max:max.offset(Math.max(0,dir.x),0,Math.max(0,dir.z))};
    plans.push({direction:key(dir),entry,stand:entry.minus(dir),strip,bounds,top,blocks,stone,
      distance:entry.distanceTo(area.entry),...supplies(bot,required)});
  }
  if(!plans.length) fail('NO_SAFE_WALL','没有安全可扩建的整面墙，'+rejected.map(r=>r.reason+' '+(r.p??'')).join('、'),{rejected});
  plans.sort((a,b)=>a.distance-b.distance || b.stone-a.stone);
  return {...plans[0],rejected};
}

async function extend(ctx,home,forStone) {
  const {bot}=ctx;
  guard(ctx);
  const plan=planExpansion(ctx,home,{forStone});
  const {direction,entry,stand,strip,bounds,top,required}=plan;
  requireSupplies(bot,required);
  const before=inventorySnapshot(bot);
  ctx.log('扩建一排 '+strip.min+' 至 '+strip.max+'，共 '+plan.blocks+' 格，预计圆石 '+plan.stone);
  ctx.details.returned=false;
  await down(ctx,home);
  await goto(ctx,stand);
  const check=planExpansion(ctx,home,{forStone});
  if (check.direction!==direction) fail('WORLD_CHANGED','墙体发生变化，重新规划');
  saveProgress(ctx,home,{expanding:{direction}});
  ctx.details.progress={direction,blocks:plan.blocks,bounds};
  await passage(ctx,entry);
  for(let y=entry.y+2;y<=top;y++) await dig(ctx,entry.offset(0,y-entry.y,0));
  await excavateLayer(ctx,strip,entry.y,entry,new Set(),top);
  planExpansion(ctx,home);
  const gained=countItem(bot,'cobblestone')-(before.cobblestone??0);
  saveProgress(ctx,home,{bounds,expanding:null,stone:(home.basement.stone??0)+gained});
  ctx.details.partial=true;
  ctx.details.progress={direction,bounds,gained};
  await up(ctx,home);
  ctx.details.returned=true;
  let storage;
  try {storage=await depositHarvest(ctx,home,before);}
  catch(e) {
    throwIfAborted(ctx.signal);
    fail(e.reason??'STORAGE_FAILED','扩建已验收，入库失败。'+e.message,{...e.details,partial:true,bounds,gained});
  }
  return {direction,bounds,gained,...storage};
}

export async function expandBasement(ctx,home,{goal,max_steps=8}={}) {
  const {bot}=ctx;
  if (goal && bot.game.gameMode!=='survival') fail('WRONG_MODE','按目标补齐圆石库存需要生存模式（创造模式挖石头无掉落）');
  if (!['survival','creative'].includes(bot.game.gameMode)) fail('WRONG_MODE','扩建地下室需要生存或创造模式');
  guard(ctx);
  if(hasActiveExpedition(home,ctx)) fail('EXPEDITION_ACTIVE','先沿矿道返回基地');
  let total=countItem(bot,'cobblestone');
  const manager=new StorageManager(ctx,home);
  if(manager.active || manager.book.upgrade) fail('MIGRATION_INTERRUPTED','请先完成仓储升级或迁移');
  let initialStored=0;
  if(goal) {
    manager.discover();
    if(manager.book.boxes.length) {
      const stock=await manager.run('storage_query',{item:'cobblestone',refresh:true});
      if(stock.unavailable?.length && stock.total<goal) fail('STOCK_UNCONFIRMED','有箱子无法核实，请检查后再采石',{stock});
      total=stock.total;
      if(total>=goal && stock.inventory>64) initialStored=(await depositHarvest(ctx,home,inventorySnapshot(bot))).stored?.cobblestone??0;
    }
  }
  const steps=[];
  while(steps.length<(goal?max_steps:1) && (!goal || total<goal || home.basement?.expanding)) {
    throwIfAborted(ctx.signal);
    const result=await extend(ctx,home,!!goal);
    steps.push(result);
    total+=result.gained;
    ctx.details.progress={steps,total,goal};
    if(!result.gained || (result.storage==='inventory' && countItem(bot,'cobblestone')>64)) break;
  }
  const carried=countItem(bot,'cobblestone');
  const stored=steps.reduce((n,s)=>n+(s.stored?.cobblestone??0),initialStored);
  const gained=steps.reduce((n,s)=>n+s.gained,0);
  const reason=carried>64 ? 'NO_STORAGE' : goal && total<goal ? 'STONE_SHORTFALL' : null;
  ctx.details.can_resume=!!reason;
  return {message:'扩建 '+steps.length+' 排，实收圆石 '+gained+'，入库 '+stored+'，随身 '+carried+
    (goal?'，已核实总量 '+total+'/'+goal:'')+(reason==='NO_STORAGE'?'，缺箱子，多余圆石留在背包，请先升级仓库':reason?'，未达目标，检查后可继续':''),
    steps,carried,gained,stored,...(goal && {total,goal}),reason,status:reason?'partial':'success',partial:!!reason,can_resume:!!reason};
}
