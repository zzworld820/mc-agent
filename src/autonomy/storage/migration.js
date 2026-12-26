import { randomUUID } from 'node:crypto';
import { countItem, throwIfAborted } from '../../actions/helpers.js';
import { fail } from '../../actions/result.js';
import { capacity } from './containers.js';
import { add, usable } from './ledger.js';

function apply(job,op,name,n) {
  if (op==='withdraw') add(job.in_transit,name,n);
  else {
    add(job.in_transit,name,-n);
    add(job.remaining,name,-n);
    add(job.moved,name,n);
  }
  job.pending=null;
}

// 若进程在服务器收包和本地记账之间中止，重读两端。数量不守恒时禁止盲目重放。
function reconcile(manager,job) {
  const p=job.pending;
  if (!p) return;
  const box=manager.byId(p.box);
  if (!box || !usable(box)) fail('CHEST_MISSING','请恢复待核对箱子 '+p.box);
  const sign=p.op==='withdraw'?1:-1;
  const delta=(countItem(manager.bot,p.name)-p.before)*sign;
  if (delta<0 || delta>p.n || (p.stock-(box.items[p.name]??0))*sign!==delta)
    fail('STOCK_MISMATCH','在途物资与箱子账目不符，请人工核实 '+p.name,{data:job});
  apply(job,p.op,p.name,delta);
  manager.save();
}

export async function migrate(m,{source,destination='auto',categories,resume=true}={}) {
  let job=m.book.migration;
  const {ctx,bot}=m;
  if (m.active) {
    if (!resume || (source && source!==job.source) || (destination!=='auto' && destination!==job.destination) ||
        (categories && [...categories].sort().join()!==[...job.categories].sort().join()))
      fail('MIGRATION_INTERRUPTED','先按原参数续做当前迁移',{data:job,can_resume:true});
    source=job.source;
    destination=job.destination;
  } else {
    source ??= m.book.boxes.find(b=>usable(b) && b.category==='mixed')?.id;
  }
  const from=m.byId(source);
  if (!from || !usable(from)) fail('CHEST_MISSING','未找到可用源箱 '+(source??''));
  if (source===destination) fail('INVALID_ARGUMENT','源箱和目标箱相同');
  if (destination!=='auto' && !usable(m.byId(destination)??{})) fail('CHEST_MISSING','未找到目标箱 '+destination);
  const targets=name=>destination==='auto' ? m.targets(name,{exclude:source,strict:true}):[m.byId(destination)];
  if (!m.active) {
    const selected=categories ?? [...new Set(Object.keys(from.items).map(n=>m.category(n)))].filter(c=>
      destination!=='auto' || m.book.boxes.some(b=>b.id!==source && b.category===c && usable(b)));
    const remaining=Object.fromEntries(Object.entries(from.items).filter(([name])=>selected.includes(m.category(name))));
    if (destination==='auto' && !selected.length && Object.keys(from.items).length)
      fail('NO_STORAGE','没有匹配的分类箱，请先扩容或指定目标箱');
    for (const name in remaining) {
      if (!targets(name).length) fail('NO_STORAGE','缺少 '+m.category(name)+' 分类箱');
    }
    job=m.book.migration={migration_id:randomUUID(),source,destination,categories:selected,
      remaining,moved:{},in_transit:{},pending:null,completed:false};
    m.save();
  }
  Object.assign(ctx.details,{data:job,can_resume:true});
  reconcile(m,job);
  const checkpoint=p=>{
    if (p.op==='withdraw') job.baseline=p.before;
    job.pending=p;
    m.save();
  };
  while (Object.keys(job.remaining).length) {
    throwIfAborted(ctx.signal);
    const name=Object.keys(job.in_transit)[0] ?? Object.keys(job.remaining)[0];
    const to=targets(name).find(b=>capacity(b,name,bot.registry)>0);
    if (!to) fail('STORAGE_FULL','分类箱已满，扩容后继续迁移 '+name,{can_resume:true});
    const carrying=job.in_transit[name] ?? 0;
    const expected=carrying+(job.baseline??0);
    if (carrying && countItem(bot,name)<expected)
      fail('STOCK_MISMATCH','背包中缺少在途物资 '+name,{missing:{[name]:expected-countItem(bot,name)}});
    const op=carrying?'deposit':'withdraw';
    const limit=Math.min(carrying || job.remaining[name],capacity(to,name,bot.registry),bot.registry.itemsByName[name].stackSize);
    if (!carrying && !bot.inventory.emptySlotCount()) fail('INVENTORY_FULL','请为搬运留一个背包空格');
    const n=await m.move(carrying?to:from,op,name,limit,checkpoint);
    if (!n) fail(carrying?'STORAGE_FULL':'STOCK_MISMATCH','物资或箱子容量发生变化 '+name);
    apply(job,op,name,n);
    ctx.details.partial=true;
    m.save();
  }
  job.completed=true;
  ctx.details.can_resume=false;
  m.save();
  return job;
}
