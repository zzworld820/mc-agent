import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './support/world.js';
import { describeHome } from '../src/autonomy/homeContext.js';
import { shaftLayout } from '../src/autonomy/mining/survey.js';
import { scanRepair, repairHome } from '../src/autonomy/skills/repair.js';
import { closeHatchIfOpen, verifyHome } from '../src/autonomy/skills/shelter.js';
import { inspectHomeStatus, toVec3 } from '../src/autonomy/homeStore.js';
import { isProtectedHomeBlock } from '../src/actions/helpers.js';

test('四个朝向查损只读，保留原坐标和地下室入口',async()=>{
  for (let r=0;r<4;r++) {
    const {home,bot,ctx,set,inventory}=world(r);
    const {a,b}=shaftLayout(home);
    home.basement={started:true,depth:5,hatch:true};
    set(a,'birch_trapdoor',{open:false});
    for(let i=1;i<=5;i++) set(a.offset(0,-i,0),'ladder',{waterlogged:false});
    set(home.blocks[0].pos,'air');
    bot.entity.position=b.offset(0,-5,0);
    assert.match(describeHome(bot,home),/地下室.*井下候梯点.*工作台/);
    const before=JSON.stringify({home,inventory});
    await repairHome(ctx,{dry_run:true},home);
    assert.equal(ctx.details.data.holes.length,1);
    assert.equal(ctx.details.data.conflicts.length,0);
    assert.equal(JSON.stringify({home,inventory}),before);
    assert.ok(bot.entity.position.equals(b.offset(0,-5,0)));
  }
});

test('爆炸缺口先补地基，缺料可续修，重复执行零消耗',async()=>{
  const {home,bot,ctx,set,inventory}=world(1);
  bot.lookAt=()=>{};
  // 在室内中心模拟可达站位，简单模拟器的 goto 会直接跳到缺口上。
  bot.entity.position=toVec3(home.origin).offset(3,0,2.5);
  const floor=toVec3(home.origin).offset(0,-1,0);
  for (const p of [floor,home.blocks[0].pos,home.blocks.find(t=>t.role==='roof').pos]) set(p,'air');
  inventory.dirt=1;
  await assert.rejects(repairHome(ctx,{},home),{reason:'INSUFFICIENT_MATERIAL'});
  assert.equal(bot.blockAt(floor).name,'dirt');
  assert.equal(ctx.details.partial,true);
  inventory.dirt=4;
  await repairHome(ctx,{},home);
  assert.equal(scanRepair(bot,home).intact,true);
  await repairHome(ctx,{},home);
  assert.equal(inventory.dirt,2);
});

test('原门位恢复双格门并验收',async()=>{
  const {home,bot,ctx,set,inventory}=world(2);
  bot.entity.position=home.outsidePos.offset(.5,0,.5);
  inventory.birch_door=1;
  bot.lookAt=()=>{};
  const lower=home.doorPos,upper=lower.offset(0,1,0);
  set(lower,'air');set(upper,'air');
  bot.placeBlock=async (ref,face)=>{
    assert.ok(ref.position.plus(face).equals(lower));
    set(lower,'birch_door',{half:'lower',open:false});
    set(upper,'birch_door',{half:'upper',open:false});
    inventory.birch_door--;
  };
  await repairHome(ctx,{},home);
  assert.equal(inventory.birch_door,0);
  assert.ok(scanRepair(bot,home).intact);
});

test('水、箱子、梯井、残门均不覆盖，低血量停工',async()=>{
  const {home,bot,ctx,set,inventory}=world();
  const {a}=shaftLayout(home);
  home.basement={depth:5,started:true};
  for(let i=2;i<=5;i++) set(a.offset(0,-i,0),'ladder',{waterlogged:false});
  set(a.offset(0,-1,0),'water');
  set(home.doorPos,'air');
  set(home.blocks[0].pos,'chest');
  set(home.blocks[1].pos,'water');
  bot.health=4;
  await assert.rejects(repairHome(ctx,{},home),{reason:'LOW_HEALTH'});
  bot.health=20;
  await assert.rejects(repairHome(ctx,{},home),{reason:'REPAIR_BLOCKED'});
  assert.equal(ctx.details.data.conflicts.length,4);
  assert.equal(inventory.dirt,16);
  assert.equal(bot.blockAt(home.blocks[0].pos).name,'chest');
});

test('未加载的区块不能被当成爆炸缺口',async()=>{
  const {ctx,home,bot}=world();
  const read=bot.blockAt;
  bot.blockAt=p=>p.equals(home.blocks[0].pos)?null:read(p);
  await assert.rejects(repairHome(ctx,{dry_run:true},home),{reason:'UNLOADED'});
  assert.equal(ctx.details.data.holes.length,0);
});

test('丛林木井盖开启只读查损，施工先关井盖再补墙，保留梯子',async()=>{
  const {home,bot,ctx,set}=world();
  home.basement={started:true,depth:5,hatch:true};
  const {a}=shaftLayout(home);
  const ladder=a.offset(0,-1,0);
  for(let i=1;i<=5;i++) set(a.offset(0,-i,0),'ladder',{waterlogged:false});
  set(a,'jungle_trapdoor',{open:true,powered:false});
  bot.lookAt=()=>{};
  const wall=home.blocks.find(t=>t.role==='wall' && t.pos.distanceTo(home.insidePos)===2);
  set(wall.pos,'air');
  assert.match(await repairHome(ctx,{dry_run:true},home),/木井盖开启/);
  assert.equal(ctx.details.data.conflicts.length,0);
  assert.equal(bot.blockAt(a).getProperties().open,true);
  const place=bot.placeBlock;
  bot.placeBlock=async(...args)=>{
    assert.equal(bot.blockAt(a).getProperties().open,false);
    await place(...args);
  };
  await repairHome(ctx,{},home);
  assert.ok(scanRepair(bot,home).intact);
  assert.equal(bot.blockAt(ladder).name,'ladder');
  assert.equal(bot.blockAt(a).name,'jungle_trapdoor');
});

test('地下室木井盖开启不触发地基缺口或安全验收失败，发现开了可顺手关上',async()=>{
  const {home,bot,ctx,set}=world();
  home.basement={started:true,depth:5,hatch:true};
  const {a}=shaftLayout(home);
  for(let i=1;i<=5;i++) set(a.offset(0,-i,0),'ladder',{waterlogged:false});
  set(a,'spruce_trapdoor',{open:true,powered:false});
  assert.equal(inspectHomeStatus(bot,home).foundationIntact,true);
  assert.doesNotThrow(()=>verifyHome(bot,home));
  assert.equal(await closeHatchIfOpen(ctx,home),true);
  assert.equal(bot.blockAt(a).getProperties().open,false);
});

test('修复家自动清碎目标槽位干扰方块、将堵在屋中间的黑床归位靠北墙，并顺手补齐背包熔炉',async()=>{
  const {home,bot,ctx,set,inventory}=world(0);
  bot.lookAt=()=>{};
  const bedSlot=home.slots.bed[0];
  const foot=toVec3(bedSlot.foot), head=toVec3(bedSlot.head);
  const mid1=home.insidePos.offset(0,0,-1), mid2=home.insidePos.offset(0,0,-2);

  // 1) 屋中间横放一张黑床，目标靠北墙床位还堆了一块干扰圆石，背包现成有一个熔炉
  set(mid1,'black_bed');
  set(mid2,'black_bed');
  set(foot,'cobblestone');
  inventory.furnace=1;

  // 模拟真实放床：锁定 yaw 朝向 head 时，服务端会同时生成床尾与床头两格
  const rawPlace=bot.placeBlock;
  bot._placeBlockWithOptions=async (ref,face,opts)=>{
    assert.equal(opts.forceLook,'ignore');
    const expectedYaw=Math.atan2(-(head.x-foot.x),-(head.z-foot.z));
    assert.ok(Math.abs(bot.entity.yaw-expectedYaw)<0.01,'放床时必须保持锁定在 foot->head 朝向');
    await rawPlace(ref,face);
    if (bot.heldItem?.name?.endsWith('_bed')) {
      set(head,bot.heldItem.name);
    }
  };

  const dry=scanRepair(bot,home);
  assert.equal(dry.intact,false);
  assert.match(dry.message,/屋内待清理\/归位/);

  await repairHome(ctx,{furnish_missing:true},home);
  assert.equal(bot.blockAt(mid1).name,'air');
  assert.equal(bot.blockAt(mid2).name,'air');
  assert.equal(bot.blockAt(foot).name,'black_bed');
  assert.equal(bot.blockAt(head).name,'black_bed');
  assert.equal(bot.blockAt(toVec3(home.slots.furnace[0])).name,'furnace');
  assert.equal(scanRepair(bot,home).intact,true);

  // 2) 校验基地保护区：不同旋转下地上主体与地下一圈外壁均受保护，不误伤屋外远处草地
  for (const rot of [0,1,2,3]) {
    const w2=world(rot);
    w2.home.basement={depth:8};
    const ox=w2.home.origin.x, oy=w2.home.origin.y, oz=w2.home.origin.z;
    assert.equal(isProtectedHomeBlock(w2.home,{x:ox,y:oy,z:oz}),true);
    assert.equal(isProtectedHomeBlock(w2.home,{x:ox-1,y:oy-2,z:oz+w2.home.footprint.depth}),true);
    assert.equal(isProtectedHomeBlock(w2.home,{x:ox+20,y:oy,z:oz}),false);
  }
});
