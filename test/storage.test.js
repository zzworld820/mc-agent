import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './support/world.js';
import { StorageManager } from '../src/autonomy/storage/manager.js';
import { buildBasement,auditRoom } from '../src/autonomy/mining/basement.js';
import { vec,shaftLayout } from '../src/autonomy/mining/survey.js';
import { expedition } from '../src/autonomy/mining/expedition.js';
import { createActionRegistry } from '../src/actions/index.js';
import { describeStorage } from '../src/autonomy/homeContext.js';

async function setup({basement=false,rotation=0,ground=true}={}) {
  const w=world(rotation);
  const {home,ctx,inventory,set,chestAt}=w;
  if (basement) await buildBasement(ctx,home);
  inventory.chest=12;
  const spot=vec(home.slots.chest[0]);
  if (ground) set(spot,'chest',{type:'single',facing:'north'});
  const run=(name,args={})=>{
    ctx.details={};
    return new StorageManager(ctx,home).run(name,args);
  };
  return {...w,run,spot,stock:chestAt(spot),read:()=>ctx.storageStore.read()};
}

test('一级仓库，账本查询不移动，取用前核实玩家修改的数量',async()=>{
  const {run,stock,inventory,closed}=await setup();
  stock.coal=100;
  const report=await run('storage_scan');
  assert.equal(report.stage,1);
  assert.equal(report.total_slots,27);
  assert.equal(report.used_slots,2);
  stock.coal=3;
  assert.equal((await run('storage_query',{item:'coal'})).total,100);
  assert.equal(closed(),1);
  await assert.rejects(run('storage_withdraw',{items:{coal:4}}),{reason:'INSUFFICIENT_STOCK'});
  assert.equal(stock.coal,3);
  await assert.rejects(run('storage_withdraw',{items:{coal:4},allow_partial:true}),
    e=>e.details.data.shortage.coal===1 && e.details.partial);
  assert.equal(inventory.coal,3);
  await run('storage_deposit',{items:{coal:2}});
  assert.equal(inventory.coal,1);
  assert.equal(stock.coal,2);
});

test('未开地下室只建首箱，已有箱子时重复升级不耗材',async()=>{
  const {run,inventory}=await setup({ground:false});
  await assert.rejects(run('storage_upgrade',{target_stage:2}),{reason:'NO_BASEMENT'});
  assert.equal((await run('storage_upgrade',{target_stage:1})).created_chests,1);
  assert.equal((await run('storage_upgrade',{target_stage:1})).created_chests,0);
  assert.equal(inventory.chest,11);
});

for(const rotation of [0,1,2,3]) test('分类升级保留主通道，采矿正常验收，朝向 '+rotation,async()=>{
  const {home,run,bot,inventory,read,stock,chestAt}=await setup({basement:true,rotation});
  Object.assign(stock,{coal:13,cobblestone:140,bread:8});
  const before=inventory.cobblestone;
  const report=await run('storage_upgrade',{target_stage:2});
  assert.equal(report.total_slots,81);
  assert.equal(report.migrated_items,153);
  assert.equal(stock.bread,8);
  assert.equal(inventory.cobblestone,before);
  assert.equal(chestAt(read().boxes.find(b=>b.category==='stone').position).cobblestone,140);
  assert.equal(chestAt(read().boxes.find(b=>b.category==='ore').position).coal,13);
  auditRoom(bot,home);
  const third=await run('storage_upgrade',{target_stage:3});
  assert.equal(third.total_chests,6);
  assert.equal(third.migrated_items,8);
  assert.equal(stock.bread,0);
});

test('规划只读，停工后被占用的箱位不得覆盖',async()=>{
  const {run,set,inventory}=await setup({basement:true});
  const plan=await run('storage_plan',{category:'stone',count:2,location:'basement'});
  assert.equal(plan.container_type,'double_chest');
  assert.equal(inventory.chest,12);
  set(plan.positions[0],'furnace');
  await assert.rejects(run('storage_expand',{plan_id:plan.plan_id}),{reason:'STALE_PLAN'});
  assert.equal(inventory.chest,12);
});

test('大箱仅记一次，箱盖被封或箱子消失不重复计入库存',async()=>{
  const {run,home,set,stock,spot}=await setup();
  const other=vec(home.slots.chest[1]);
  set(spot,'chest',{type:'left',facing:'east'});
  set(other,'chest',{type:'right',facing:'east'});
  stock.raw_iron=64;
  const r=await run('storage_check');
  assert.equal(r.chest_count,1);
  assert.equal(r.total_slots,54);
  assert.equal(r.items.raw_iron,64);
  set(other.offset(0,1,0),'stone');
  assert.equal((await run('storage_check')).blocked_chests.length,1);
  assert.equal((await run('storage_query',{item:'raw_iron'})).storage,0);
  set(spot,'air');set(other,'air');
  assert.equal((await run('storage_check')).missing_chests.length,1);
});

test('中断后恢复搬运，保留同类随身物品，不重复取货',async()=>{
  const {run,read,ctx,bot,stock,inventory}=await setup({basement:true});
  stock.coal=100;
  inventory.coal=6;
  await run('storage_upgrade',{auto_migrate:false});
  const ctrl=new AbortController();
  ctx.signal=ctrl.signal;
  const open=bot.openContainer;
  bot.openContainer=async b=>{
    const w=await open(b);
    const close=w.close;
    w.close=()=>{close(); if (inventory.coal>6) ctrl.abort();};
    return w;
  };
  await assert.rejects(run('storage_migrate',{source:'chest_001',categories:['ore']}),{name:'AbortError'});
  assert.equal(read().migration.in_transit.coal,64);
  assert.equal(stock.coal,36);
  ctx.signal=new AbortController().signal;
  await assert.rejects(run('storage_deposit',{mode:'all'}),{reason:'MIGRATION_INTERRUPTED'});
  const job=await run('storage_migrate');
  assert.equal(job.moved.coal,100);
  assert.equal(inventory.coal,6);
  assert.deepEqual(job.in_transit,{});
  assert.equal(stock.coal,0);
});

test('背包模板只保留指定物资并从仓库补货',async()=>{
  const {run,stock,inventory}=await setup();
  stock.coal=12;
  const r=await run('organize_inventory',{profile:'custom',keep:{coal:8,food:4}});
  assert.equal(r.ready,true);
  assert.equal(inventory.coal,8);
  assert.equal(inventory.bread,4);
  assert.equal(stock.bread,4);
  assert.equal(stock.coal,4);
});

test('满箱预警与部分堆叠入库，仅保留溢出量',async()=>{
  const {run,stock,inventory}=await setup();
  stock.coal=27*64-3;
  inventory.coal=12;
  assert.ok((await run('storage_check')).need_expand);
  await assert.rejects(run('storage_deposit',{items:{coal:8}}),e=>e.reason==='STORAGE_FULL' && e.details.data.remaining.coal===5);
  assert.equal(stock.coal,27*64);
  assert.equal(inventory.coal,9);
});

test('实际采矿调用分类仓库，煤和建材分别进地下箱',async()=>{
  const {run,ctx,home,set,read,stock}=await setup({basement:true});
  await run('storage_upgrade');
  ctx.details={};
  set(shaftLayout(home).b.offset(9,-4,0),'coal_ore');
  const r=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:16,count:1});
  assert.equal(r.storage,'chest');
  assert.equal(read().boxes.find(b=>b.category==='ore').items.coal,1);
  assert.ok(read().boxes.find(b=>b.category==='stone').items.cobblestone>0);
  assert.equal(stock.coal,undefined);
});

test('10 个技能向模型和网页提供参数定义，拒绝非法输入',async()=>{
  const registry=createActionRegistry({allowSkills:true});
  const entries=registry.listActions().filter(a=>a.category==='storage');
  assert.equal(entries.length,10);
  assert.ok(entries.every(a=>a.enabledForLLM && a.group==='skills'));
  const {storageActions}=await import('../src/actions/storage.js');
  const {bot}=world();
  for (const [name,args] of [['storage_plan',{count:5}],['storage_deposit',{items:{coal:-1}}],
    ['storage_withdraw',{items:'string'}],['storage_expand',{position:[0,0,0]}],['storage_migrate',{categories:['bad']}],
    ['storage_query',{item:'__proto__'}],['organize_inventory',{profile:'custom'}]]) {
    assert.throws(()=>storageActions.find(a=>a.name===name).run({bot},args),{reason:'INVALID_ARGUMENT'});
  }
});

test('中断在服务端取货后、落账前，恢复时先核对数量',async()=>{
  const {run,bot,stock,inventory,read}=await setup({basement:true});
  await run('storage_upgrade',{auto_migrate:false});
  stock.coal=72;
  inventory.coal=10;
  const open=bot.openContainer;
  let disconnect=true;
  bot.openContainer=async b=>{
    const w=await open(b);
    const close=w.close;
    w.close=()=>{
      close();
      if (disconnect && inventory.coal>10) {
        disconnect=false;
        throw Error('模拟关箱时掉线');
      }
    };
    return w;
  };
  await assert.rejects(run('storage_migrate',{categories:['ore']}),/模拟关箱时掉线/);
  assert.equal(read().migration.pending.n,64);
  assert.equal(stock.coal,8);
  inventory.coal-=1;
  await assert.rejects(run('storage_migrate'),{reason:'STOCK_MISMATCH'});
  assert.equal(stock.coal,8);
  inventory.coal+=1;
  const r=await run('storage_migrate');
  assert.equal(r.moved.coal,72);
  assert.equal(inventory.coal,10);
});

test('中途缺箱子，续做升级复用建好的建材箱，完成后不重复搬运',async()=>{
  const {run,stock,inventory,read}=await setup({basement:true});
  stock.coal=8;
  inventory.chest=1;
  await assert.rejects(run('storage_upgrade',{auto_craft:false}),{reason:'INSUFFICIENT_MATERIAL'});
  assert.equal(read().upgrade.created_chests,1);
  assert.equal(read().stage,1);
  assert.equal(stock.coal,8);
  inventory.chest=1;
  const r=await run('storage_upgrade',{auto_craft:false});
  assert.equal(r.created_chests,2);
  assert.equal(r.total_chests,3);
  assert.equal(r.migrated_items,8);
  assert.equal((await run('storage_upgrade')).migrated_items,0);
});

test('新建大箱按一个逻辑容器登记，分散多箱可跨箱取货',async()=>{
  const {bot,home,set,run,chestAt,inventory,read}=await setup({basement:true});
  const build=await run('storage_plan',{category:'ore',count:2,prefer_double:true,location:'basement'});
  const put=bot.placeBlock;
  bot.placeBlock=async (ref,d)=>{
    await put(ref,d);
    const [a,b]=build.positions;
    if (!ref.position.plus(d).equals(b)) return;
    const [left,right]=[a,b].sort((x,y)=>x.x-y.x || x.z-y.z);
    const facing=a.x===b.x?'east':'north';
    set(left,'chest',{type:'left',facing});
    set(right,'chest',{type:'right',facing});
  };
  const result=await run('storage_expand',{plan_id:build.plan_id});
  assert.equal(result.created.length,1);
  assert.equal(result.created[0].capacity,54);
  const first=read().boxes.find(b=>b.category==='ore');
  chestAt(first.position).diamond=8;
  chestAt(home.slots.chest[0]).diamond=2;
  const out=await run('storage_withdraw',{items:{diamond:10}});
  assert.equal(out.used_chests.length,2);
  assert.equal(inventory.diamond,10);
});

test('模板组合具体物品和同类总量，避免重复计数',async()=>{
  const {run,inventory}=await setup();
  await run('organize_inventory',{profile:'custom',keep:{stone_pickaxe:1,pickaxe:1}});
  assert.equal(inventory.stone_pickaxe,1);
  assert.equal(inventory.iron_pickaxe,0);
});

test('箱子缺料时报告缺口，有木板时在工作台合成并验收',async()=>{
  const {bot,inventory,run}=await setup({ground:false});
  inventory.chest=0;
  await assert.rejects(run('storage_upgrade',{target_stage:1}),e=>e.details.missing.planks===8);
  inventory.oak_planks=8;
  bot.recipesFor=(id,meta,n,table)=>table?.name==='crafting_table' && id===bot.registry.itemsByName.chest.id?[{result:{count:1}}]:[];
  bot.craft=async()=>{inventory.oak_planks-=8;inventory.chest++;};
  assert.equal((await run('storage_upgrade',{target_stage:1})).total_slots,27);
  assert.equal(inventory.oak_planks,0);
  assert.equal(inventory.chest,0);
});

test('大箱子北半截被屋内方块堵住时，仍可走到南半截邻位正常开箱盘点与取货',async()=>{
  const {home,run,set,chestAt,inventory}=await setup({ground:false});
  const [northHalf,southHalf]=home.slots.chest.map(vec);
  // 两个西向大箱格拼成 54 格大箱：朝西时北半为 right、南半为 left
  set(northHalf,'chest',{type:'right',facing:'west'});
  set(southHalf,'chest',{type:'left',facing:'west'});
  // 模拟屋中间横着一张黑床，堵死通往大箱北半截 (-35,60,-16) 的路，但南半截邻位 (-35,60,-14) 仍可达
  set(home.insidePos.offset(0,0,-1),'black_bed');
  set(home.insidePos.offset(0,0,-2),'black_bed');
  chestAt(northHalf).ladder=5;

  const report=await run('storage_scan');
  assert.equal(report.chest_count,1);
  assert.equal(report.total_slots,54);
  const out=await run('storage_withdraw',{items:{ladder:3}});
  assert.equal(out.withdrawn.ladder,3);
  assert.equal(inventory.ladder,67);
});

test('残血在安全屋地面内允许正常开箱取食物回血，不报 LOW_HEALTH 死锁',async()=>{
  const {bot,run,stock,inventory}=await setup();
  bot.health=6;
  bot.food=10;
  stock.bread=5;
  const report=await run('storage_scan');
  assert.equal(report.chest_count,1);
  const out=await run('storage_withdraw',{items:{bread:2}});
  assert.equal(out.withdrawn.bread,2);
  assert.equal(inventory.bread,10);
});

test('describeStorage 展示基地仓库已知及待核实缓存，且临时中断不损坏箱子 ok 状态',async()=>{
  const {bot,home,ctx,run,stock,read}=await setup();
  Object.assign(stock,{cobblestone:228,oak_log:54,coal:13});
  await run('storage_scan');

  // 正常盘点后直接展示仓库库存摘要
  const summaryOk=describeStorage(bot,home,ctx.storageStore);
  assert.match(summaryOk,/cobblestone x228/);
  assert.match(summaryOk,/oak_log x54/);
  assert.match(summaryOk,/coal x13/);

  // 若开箱前发生临时中断（例如任务被取消），不把原 ok 箱子写坏为 unknown
  const ac=new AbortController();
  ac.abort();
  const prevSignal=ctx.signal;
  ctx.signal=ac.signal;
  await assert.rejects(run('storage_scan'),e=>e.name==='AbortError');
  ctx.signal=prevSignal;
  assert.equal(read().boxes[0].status,'ok');

  // 即使历史账本曾因旧版低血量标记为 unknown，describeStorage 仍透出缓存库存供 AI 决策取用
  const book=read();
  book.boxes[0].status='unknown';
  book.boxes[0].reason='LOW_HEALTH';
  ctx.storageStore.write(book);
  const summaryStale=describeStorage(bot,home,ctx.storageStore);
  assert.match(summaryStale,/待核实.*cobblestone x228/);
});
