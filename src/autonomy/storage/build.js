import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { countItem, craftVerified, inventorySnapshot } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { guard, goto, put } from '../mining/work.js';
import { air, key, vec } from '../mining/survey.js';
import { auditRoom } from '../mining/basement.js';
import { boxParts, layout } from './layout.js';
import { availableStage, stages, usable } from './ledger.js';
import { migrate } from './migration.js';

export function plan(m,args) {
  const proposal=layout(m.bot,m.home,m.book.boxes,args);
  const missing=Math.max(0,proposal.count-countItem(m.bot,'chest'));
  m.book.plan={...proposal,plan_id:randomUUID(),missing:missing?{chest:missing}:{},created_at:Date.now()};
  m.save();
  return m.book.plan;
}

async function supply(m,n,auto) {
  const {ctx,bot,home}=m;
  const need=n-countItem(bot,'chest');
  if (need<=0) return;
  if (m.active && auto) fail('MIGRATION_INTERRUPTED','迁移期间请携带现成箱子扩容，避免消耗在途木材',{can_resume:true,missing:{chest:need}});
  if (!auto) fail('INSUFFICIENT_MATERIAL','缺少箱子 ×'+need,{missing:{chest:need}});
  const planks=()=>bot.inventory.items().filter(i=>i.name.endsWith('_planks')).reduce((s,i)=>s+i.count,0);
  const logs=()=>bot.inventory.items().filter(i=>i.name.endsWith('_log'));
  const shortage=need*8-planks()-logs().reduce((s,i)=>s+4*i.count,0);
  if (shortage>0) fail('INSUFFICIENT_MATERIAL','背包还缺木板 ×'+shortage,{missing:{planks:shortage},required:{planks:need*8}});
  const pos=home.slots.crafting_table.map(vec).find(p=>bot.blockAt(p)?.name==='crafting_table');
  if (!pos) fail('NO_CRAFTING_TABLE','请先在地面安全屋放置工作台');
  await m.io.stand('ground',pos);
  async function craft(name,table) {
    const find=()=>bot.recipesFor(bot.registry.itemsByName[name].id,null,1,table)[0];
    if (!find()) fail('INSUFFICIENT_MATERIAL','无法合成 '+name+'，请检查材料与配方');
    await craftVerified(bot,name,find,1,table,ctx.signal);
  }
  while (planks()<need*8) {
    const log=logs()[0];
    if (!log) fail('INSUFFICIENT_MATERIAL','缺木板',{missing:{planks:need*8-planks()}});
    await craft(log.name.replace(/_log$/,'_planks'),null);
  }
  for (let i=0;i<need;i++) await craft('chest',bot.blockAt(pos));
}

function revalidate(m,p) {
  const current=layout(m.bot,m.home,m.book.boxes,p);
  if (current.positions.map(key).join('/')!==p.positions.map(key).join('/') ||
      current.stands.map(key).join('/')!==p.stands.map(key).join('/'))
    fail('STALE_PLAN','箱位或通路发生变化，请重新规划');
}

export async function expand(m,args) {
  const {bot,ctx,home,book}=m;
  if (m.active && (book.migration.pending || book.migration.in_transit.chest))
    fail('MIGRATION_INTERRUPTED','请先核实在途物资，再使用箱子扩容',{can_resume:true});
  if (args.plan_id && book.plan?.plan_id!==args.plan_id) fail('STALE_PLAN','找不到该计划，请重新规划');
  if (!bot.blockAt(vec(home.insidePos))) await m.io.enter('ground');
  m.discover();
  const p=args.plan_id ? book.plan : plan(m,args);
  revalidate(m,p);
  if (p.location==='basement') auditRoom(bot,home);
  if (m.active && p.positions.some(q=>book.boxes.some(b=>b.id===book.migration.source && key(b.position)===key(q))))
    fail('MIGRATION_INTERRUPTED','不能覆盖迁移中的源箱',{can_resume:true});
  const before=inventorySnapshot(bot);
  await supply(m,p.count,args.auto_craft!==false);
  await m.io.enter(p.location);
  revalidate(m,p);
  const positions=p.positions.map(vec);
  const created=[];
  ctx.details.data={created,plan_id:p.plan_id};
  for (const [i,target] of positions.entries()) {
    m.progress('放置 '+p.category+' 箱 '+target);
    await goto(ctx,vec(p.stands[i]));
    guard(ctx);
    if (!air(bot.blockAt(target)) || !air(bot.blockAt(target.offset(0,1,0))))
      fail('STALE_PLAN','箱位被占用 '+target);
    // 先记录意图。中断后扫描可接管服务器已经放好但尚未开箱验收的箱子。
    book.placing={position:target,location:p.location,category:p.category};
    m.save();
    await put(ctx,target,'chest',new Vec3(0,-1,0));
    ctx.details.partial=true;
    const parts=boxParts(bot,target);
    if (!parts.length || parts.some(q=>!positions.some(pos=>pos.equals(q))))
      fail('STOCK_MISMATCH','意外与其他箱子合并，停止操作');
    const box=m.register(parts,p.location,p.category);
    book.placing=null;
    m.save();
    await m.inspect(box);
    if (!usable(box)) fail(box.reason,'新箱未通过开箱验收 '+box.id);
    if (!created.includes(box.id)) created.push(box.id);
  }
  if (p.container_type==='double_chest' && (created.length!==1 || m.byId(created[0]).capacity!==54))
    fail('PLACE_FAILED','两个箱子未合并为大箱，已分别登记',{partial:true});
  book.plan=null;
  if (!book.upgrade) book.stage=availableStage(book.boxes);
  m.save();
  const consumed={};
  for (const [name,n] of Object.entries(before)) {
    const used=n-countItem(bot,name);
    if (used>0) consumed[name]=used;
  }
  return { created:created.map(id=>{ const {type,category,capacity,position}=m.byId(id);
    return {id,type,category,capacity,position}; }),added_slots:p.added_slots,consumed };
}

export async function upgrade(m,{target_stage=2,auto_craft=true,auto_migrate=true}) {
  const {book,home,ctx}=m;
  if (target_stage>1 && !home.basement?.ready) fail('NO_BASEMENT','二级及以上仓储需要已验收的地下室');
  if (book.upgrade && book.upgrade.target_stage!==target_stage)
    fail('UPGRADE_PENDING','请先完成当前升级到阶段 '+book.upgrade.target_stage,{can_resume:true});
  if (m.active && !book.upgrade) fail('MIGRATION_INTERRUPTED','请先完成上一批迁移',{can_resume:true});
  await m.scan();
  if (target_stage<book.stage) fail('INVALID_ARGUMENT','当前阶段更高，无需降级');
  book.upgrade ??= {previous_stage:book.stage,target_stage,created_chests:0,migrated_items:0,auto_migrate};
  const progress=book.upgrade;
  ctx.details.can_resume=true;
  m.save();
  for (const category of stages[target_stage]) {
    const location=category==='mixed'?'ground':'basement';
    if (book.boxes.some(b=>usable(b) && b.category===category && b.location===location)) continue;
    const blocked=book.boxes.find(b=>b.category===category && b.location===location && b.status!=='missing');
    if (blocked) fail(blocked.reason,'请先检查已有箱子 '+blocked.id);
    await expand(m,{category,location,count:1,auto_craft});
    progress.created_chests++;
    m.save();
  }
  if (progress.auto_migrate && target_stage>1) {
    const sources=book.boxes.filter(b=>usable(b) && b.category==='mixed');
    if (m.active) {
      await migrate(m,{resume:true});
      progress.migrated_items+=Object.values(book.migration.moved).reduce((a,b)=>a+b,0);
      m.save();
    }
    for (const from of sources) {
      const categories=stages[target_stage].slice(1);
      if (!Object.keys(from.items).some(name=>categories.includes(m.category(name)))) continue;
      const job=await migrate(m,{source:from.id,categories});
      progress.migrated_items+=Object.values(job.moved).reduce((a,b)=>a+b,0);
      m.save();
    }
  }
  const report=await m.scan();
  if (progress.auto_migrate && target_stage>1) {
    for (const b of book.boxes.filter(b=>b.category==='mixed' && usable(b))) {
      const leftover=Object.keys(b.items).find(n=>stages[target_stage].slice(1).includes(m.category(n)));
      if (leftover) fail('STOCK_MISMATCH','验收时发现源箱中仍有 '+leftover+'，请重试升级',{can_resume:true});
    }
  }
  if (availableStage(book.boxes)<target_stage) fail('STOCK_MISMATCH','升级验收失败，请检查仓库');
  book.stage=target_stage;
  book.upgrade=null;
  ctx.details.can_resume=false;
  m.save();
  return {...progress,current_stage:book.stage,total_chests:report.chest_count,total_slots:report.total_slots,verified:true};
}
