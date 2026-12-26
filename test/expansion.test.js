import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './support/world.js';
import { buildBasement } from '../src/autonomy/mining/basement.js';
import { expandBasement,planExpansion } from '../src/autonomy/mining/expansion.js';
import { basementArea } from '../src/autonomy/mining/geometry.js';
import { scanRepair } from '../src/autonomy/skills/repair.js';
import { vec,shaftLayout } from '../src/autonomy/mining/survey.js';
import { room } from '../src/autonomy/storage/layout.js';
import { StorageManager } from '../src/autonomy/storage/manager.js';

test('深土层下找到石层，井深随之变化，地面不移动',async()=>{
  const {ctx,home,set}=world(0,'dirt');
  const origin=vec(home.origin);
  for(let d=7;d<=9;d++) for(let x=0;x<5;x++) for(let z=0;z<6;z++) set(origin.offset(x,-d,z),'stone');
  await buildBasement(ctx,home);
  assert.equal(home.basement.depth,9);
  assert.equal(home.basement.layers,3);
  assert.ok(origin.equals(home.origin));
});

test('逐排扩建，按实际库存入地下石材箱，地上与地下边界独立',async()=>{
  const {ctx,home,set,inventory,chestAt,bot}=world();
  await buildBasement(ctx,home);
  const {min}=basementArea(home);
  const pos=min.offset(0,0,1);
  set(pos,'chest',{type:'single'});
  const manager=new StorageManager(ctx,home);
  manager.register([pos],'basement','stone');
  manager.save();
  const before=inventory.cobblestone;
  const plan=planExpansion(ctx,home);
  const r=await expandBasement(ctx,home);
  assert.equal(r.steps.length,1);
  assert.equal(r.gained,plan.blocks);
  assert.equal(inventory.cobblestone,64);
  assert.equal(chestAt(pos).cobblestone,before+r.gained-64);
  assert.equal(home.footprint.width+home.footprint.depth,11);
  assert.equal(basementArea(home).width+basementArea(home).depth,12);
  assert.deepEqual(room(home,'basement').min,plan.bounds.min);
  assert.equal(scanRepair(bot,home).basementHoles.length,0);
  const enough=await expandBasement(ctx,home,{goal:before});
  assert.equal(enough.steps.length,0);
  const again=await expandBasement(ctx,home,{goal:before+r.gained+22});
  assert.equal(again.steps.length,2);
  assert.equal(again.total,64+chestAt(pos).cobblestone);
});

test('避开危险墙、矿道，全部不安全时不动工',async()=>{
  const {ctx,home,set}=world();
  await buildBasement(ctx,home);
  const one=planExpansion(ctx,home);
  home.basement.exits=[one.entry];
  for(let i=0;i<3;i++) {
    const other=planExpansion(ctx,home);
    assert.notEqual(other.direction,one.direction);
    set(other.entry,['water','lava','air'][i]);
  }
  const dug=ctx.details.dug;
  await assert.rejects(expandBasement(ctx,home),{reason:'NO_SAFE_WALL'});
  assert.equal(ctx.details.dug,dug);
});

test('梯井缺支撑不开工',async()=>{
  const {ctx,home,set}=world();
  set(shaftLayout(home).support.offset(0,-3,0),'air');
  await assert.rejects(buildBasement(ctx,home),/梯井|梯背/);
  assert.equal(ctx.details.dug,undefined);
});

test('旧存档深五净四，有两扇矿道门，扩建时仍保留两处出口',async()=>{
  const {ctx,home,bot,set}=world();
  await buildBasement(ctx,home);
  const {a,support}=shaftLayout(home);
  const {min}=basementArea(home);
  const floor=min.offset(0,-1,0);
  for(let x=0;x<5;x++) for(let z=0;z<6;z++) {
    const p=floor.offset(x,0,z);
    if(p.equals(support.offset(0,-5,0))) continue;
    if(p.equals(a.offset(0,-5,0))) set(p,'ladder',{waterlogged:false,facing:'east'});
    else set(p,'air');
  }
  const doors=[floor.offset(2,0,6),floor.offset(-1,0,5)];
  for(const p of doors) {
    set(p,'birch_door',{half:'lower',open:false});
    set(p.offset(0,1,0),'birch_door',{half:'upper',open:false});
  }
  home.basement=JSON.parse(JSON.stringify({...home.basement,depth:5,layers:4,doors}));
  const plan=planExpansion(ctx,home);
  assert.ok(['0,0,-1','1,0,0'].includes(plan.direction));
  const result=await expandBasement(ctx,home);
  assert.equal(result.gained,plan.blocks);
  assert.ok(result.gained===20||result.gained===24);
  for(const p of doors) assert.equal(bot.blockAt(p).name,'birch_door');
  assert.equal(scanRepair(bot,home).basementHoles.length,0);
});

test('扩建中断，存档重读后只完成原来的一排',async()=>{
  const {ctx,home,bot,set}=world();
  await buildBasement(ctx,home);
  set(vec(home.slots.chest[0]),'chest');
  const original=planExpansion(ctx,home);
  bot.stopDigging=()=>{};
  const dig=bot.dig;
  const ctrl=new AbortController();
  ctx.signal=ctrl.signal;
  let n=0;
  bot.dig=async block=>{await dig(block); if(++n===4) ctrl.abort();};
  await assert.rejects(expandBasement(ctx,home),{name:'AbortError'});
  assert.equal(home.basement.expanding.direction,original.direction);
  assert.equal(home.basement.bounds,undefined);
  bot.dig=dig;
  ctx.signal=new AbortController().signal;
  home.basement=JSON.parse(JSON.stringify(home.basement));
  const r=await expandBasement(ctx,home);
  assert.equal(r.gained,original.blocks-4);
  assert.deepEqual(home.basement.bounds,original.bounds);
  assert.equal(home.basement.expanding,null);
});

test('固体墙背后有空腔或岩浆，不破壁',async()=>{
  const {ctx,home,set}=world();
  await buildBasement(ctx,home);
  const plan=planExpansion(ctx,home);
  const [x,,z]=plan.direction.split(',').map(Number);
  for(const name of ['air','lava']) {
    set(plan.entry.offset(x,1,z),name);
    assert.notEqual(planExpansion(ctx,home).direction,plan.direction);
  }
});

test('背包没有够用的镐，动地面前反馈耐久缺口',async()=>{
  const {ctx,home,inventory}=world();
  delete inventory.iron_pickaxe;
  delete inventory.stone_pickaxe;
  inventory.wooden_pickaxe=1;
  await assert.rejects(buildBasement(ctx,home),e=>e.reason==='INSUFFICIENT_TOOL' && e.details.missing.pick_uses>0);
  assert.equal(ctx.details.dug,undefined);
});

test('在途矿道任务与仓库迁移时禁止扩建',async()=>{
  const {ctx,home}=world();
  await buildBasement(ctx,home);
  const before=ctx.details.dug;
  ctx.journal.write({stage:'tunnel'});
  await assert.rejects(expandBasement(ctx,home),{reason:'EXPEDITION_ACTIVE'});
  ctx.journal.write({stage:'returned'});
  const manager=new StorageManager(ctx,home);
  manager.book.migration={completed:false};
  manager.save();
  await assert.rejects(expandBasement(ctx,home),{reason:'MIGRATION_INTERRUPTED'});
  assert.equal(ctx.details.dug,before);
});

test('装有木门也不在新矿道装门，出口在原址修复中保留',async()=>{
  const {ctx,home,set,bot,inventory}=world();
  await buildBasement(ctx,home);
  inventory.birch_door=2;
  set(shaftLayout(home).b.offset(9,-4,0),'coal_ore');
  const { expedition }=await import('../src/autonomy/mining/expedition.js');
  await expedition(ctx,home,'mine_resource',{resource:'coal',radius:15});
  assert.equal(inventory.birch_door,2);
  assert.ok(home.basement.exits?.length);
  assert.equal(scanRepair(bot,home).basementHoles.length,0);
});

test('地下室已挖完但上次验收中断，可原地复核，不再尝试挖已有房间',async()=>{
  const {ctx,home,set}=world();
  await buildBasement(ctx,home);
  home.basement.ready=false;
  set(basementArea(home).min,'chest');
  const dug=ctx.details.dug;
  await buildBasement(ctx,home);
  assert.ok(home.basement.ready);
  assert.equal(ctx.details.dug,dug);
});
