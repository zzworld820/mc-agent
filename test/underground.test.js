import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBasement,down,up } from '../src/autonomy/mining/basement.js';
import { shaftLayout,vec } from '../src/autonomy/mining/survey.js';
import { expedition } from '../src/autonomy/mining/expedition.js';
import { inspectHomeStatus } from '../src/autonomy/homeStore.js';
import { world } from './support/world.js';

test('真实碰撞模拟：双列下井、开挖、封副井和上下通行',async()=>{
  const {ctx,home,bot}=world();
  const result=await buildBasement(ctx,home);
  assert.equal(result.status,'success');
  assert.equal(home.basement.depth,4);
  assert.equal(home.basement.layers,3);
  assert.equal(inspectHomeStatus(bot,home).foundationIntact,true);
  await down(ctx,home);
  assert.equal(bot.entity.position.floored().y,63);
  await up(ctx,home);
  assert.ok(inspectHomeStatus(bot,home).inside);
});

for (const dy of [0,-5,3]) {
  test('物理模拟：从地下室定向采煤并撤回，高差 '+dy,async()=>{
    const {ctx,home,bot,set}=world();
    await buildBasement(ctx,home);
    const pos=shaftLayout(home).b.offset(8,dy-4,1);
    for(let i=0;i<3;i++) set(pos.offset(0,-i,0),'coal_ore');
    ctx.details={};
    const result=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:15});
    assert.equal(result.status,'success');
    assert.equal(ctx.details.progress.collected,3);
    assert.equal(ctx.journal.read().stage,'returned');
    if (dy===-5) {
      const {route}=ctx.journal.read();
      const i=route.findIndex(step=>step.back);
      const cap=vec(route[i-1].pos).minus(vec(route[i].back)).offset(0,-1,0);
      assert.equal(bot.blockAt(cap).boundingBox,'block');
    }
    assert.ok(inspectHomeStatus(bot,home).inside);
  });
}

for (const rotation of [1,2,3]) {
  test('旋转 '+rotation+'，无石层时不挖井',async()=>{
    const {ctx,home,bot}=world(rotation,'dirt');
    await assert.rejects(buildBasement(ctx,home),{reason:'NO_STONE'});
    assert.equal(ctx.details.dug,undefined);
    assert.ok(inspectHomeStatus(bot,home).inside);
  });
}

test('独立打井后可以接着挖地下室',async()=>{
  const {ctx,home}=world();
  await buildBasement(ctx,home,{shaftOnly:true});
  assert.equal(home.basement.depth,4);
  assert.ok(home.basement.hatch);
  const r=await buildBasement(ctx,home);
  assert.equal(r.status,'success');
  assert.ok(home.basement.ready);
});

test('准备期缺梯子或遇水不修改地板',async()=>{
  const {ctx,home,bot,set,inventory}=world();
  inventory.ladder=1;
  await assert.rejects(buildBasement(ctx,home),e=>e.reason==='INSUFFICIENT_LADDER' && e.details.missing.ladder===3);
  set(shaftLayout(home).a.offset(0,-4,0),'water');
  await assert.rejects(buildBasement(ctx,home),{reason:'WATER_DETECTED'});
  assert.ok(inspectHomeStatus(bot,home).foundationIntact);
  assert.equal(ctx.details.dug,undefined);
});

test('取消施工后保留已完成层，续建不会重挖或拆梯',async()=>{
  const {ctx,home}=world();
  const controller=new AbortController();
  ctx.signal=controller.signal;
  ctx.persistHome=()=>{ if(home.basement.layers===2) controller.abort(); };
  await assert.rejects(buildBasement(ctx,home),{name:'AbortError'});
  assert.equal(home.basement.layers,2);
  ctx.signal=new AbortController().signal;
  ctx.persistHome=()=>{};
  await buildBasement(ctx,home);
  assert.equal(home.basement.layers,3);
});

test('分步施工，存档重读后接续开采，逐层返回',async()=>{
  const {ctx,home,set,bot}=world();
  await buildBasement(ctx,home);
  const p=shaftLayout(home).b.offset(9,-4,0);
  for(let i=0;i<4;i++) set(p.offset(0,-i,0),'coal_ore');
  ctx.details={};
  await expedition(ctx,home,'dig_to_target',{resource:'coal',radius:16});
  assert.equal(ctx.journal.read().stage,'at_box');
  const result=await expedition(ctx,home,'excavate_box',{});
  assert.equal(result.status,'success');
  assert.equal(ctx.details.progress.collected,4);
  assert.ok(inspectHomeStatus(bot,home).inside);
});

test('矿区出现岩浆，保留原矿且原路返回',async()=>{
  const {ctx,home,set,bot}=world();
  await buildBasement(ctx,home);
  const p=shaftLayout(home).b.offset(9,-4,0);
  set(p,'coal_ore');
  ctx.details={};
  await expedition(ctx,home,'dig_to_target',{resource:'coal',radius:16});
  set(p.offset(0,1,0),'lava');
  await assert.rejects(expedition(ctx,home,'excavate_box',{}),{reason:'LAVA_DETECTED'});
  assert.equal(bot.blockAt(p).name,'coal_ore');
  assert.equal(ctx.details.safe,true);
  assert.ok(inspectHomeStatus(bot,home).inside);
});

test('12 格矿脉一次全挖完；超 16 格长矿脉按 16 格切片，剩余可再次调用挖完',async()=>{
  const {ctx,home,set}=world();
  await buildBasement(ctx,home);
  const p=shaftLayout(home).b.offset(6,-4,0);
  for(let i=0;i<12;i++) set(p.offset(i,0,0),'coal_ore');
  ctx.details={};
  const r1=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:24});
  assert.equal(r1.status,'success');
  assert.equal(ctx.details.progress.collected,12);

  // 再放一条 20 格长矿脉：单次最多切 16 格，第二次调用挖完剩下 4 格
  const p2=shaftLayout(home).b.offset(6,-4,2);
  for(let i=0;i<20;i++) set(p2.offset(i,0,0),'coal_ore');
  ctx.details={};
  const r2=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:32});
  assert.equal(r2.status,'success');
  assert.equal(ctx.details.progress.collected,16);
  ctx.details={};
  const r3=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:32});
  assert.equal(r3.status,'success');
  assert.equal(ctx.details.progress.collected,4);
});

test('恰好四块圆石也挖完整层，三层后无需继续向下',async()=>{
  const {ctx,home,bot,set}=world(0,'dirt');
  for (let i=0;i<4;i++) set(vec(home.origin).offset(i,-3,0),'stone');
  const result=await buildBasement(ctx,home);
  assert.equal(result.status,'success');
  assert.equal(home.basement.layers,3);
  assert.equal(home.basement.stone,4);
  assert.equal(bot.blockAt(vec(home.origin).offset(4,-4,5)).name,'air');
});

test('深井开挖中止后，可沿已装好的梯子撤回',async()=>{
  const {ctx,home,bot,set}=world();
  await buildBasement(ctx,home);
  const p=shaftLayout(home).b.offset(9,-17,1);
  set(p,'coal_ore');
  const ctrl=new AbortController();
  ctx.signal=ctrl.signal;
  const wait=ctx.wait;
  ctx.wait=async ms=>{
    await wait(ms);
    if(bot.entity.position.y<57) ctrl.abort();
  };
  await assert.rejects(expedition(ctx,home,'dig_to_target',{resource:'coal',radius:20}),{name:'AbortError'});
  assert.equal(ctx.journal.read().stage,'tunnel');
  ctx.signal=new AbortController().signal;
  ctx.wait=wait;
  const dug=ctx.details.dug;
  await expedition(ctx,home,'return_to_base',{});
  assert.equal(ctx.details.dug,dug);
  assert.ok(inspectHomeStatus(bot,home).inside);
});

test('有箱子时存新增矿物和所有超过一组的圆石',async()=>{
  const {ctx,home,set,bot,inventory,closed}=world();
  await buildBasement(ctx,home);
  set(vec(home.slots.chest[0]),'chest');
  inventory.coal=8;
  assert.ok(inventory.cobblestone>64);
  set(shaftLayout(home).b.offset(9,-4,0),'coal_ore');
  const result=await expedition(ctx,home,'mine_resource',{resource:'coal',radius:16});
  assert.equal(result.storage,'chest');
  assert.equal(result.stored.coal,1);
  assert.ok(result.stored.cobblestone>0 && closed()>0);
  assert.equal(inventory.coal,8);
  assert.equal(inventory.cobblestone,64);
});

test('连续石层按小矿区采圆石，不破坏地下室或梯井',async()=>{
  const {ctx,home,bot}=world();
  await buildBasement(ctx,home);
  bot.world.getColumn=()=>({sections:Array(24).fill({palette:[bot.registry.blocksByName.stone.defaultState]})});
  const result=await expedition(ctx,home,'mine_resource',{resource:'cobblestone',radius:12});
  assert.equal(result.status,'success');
  assert.ok(ctx.details.progress.collected>=4);
  assert.equal(inspectHomeStatus(bot,home).foundationIntact,true);
  await down(ctx,home);
  await up(ctx,home);
});
