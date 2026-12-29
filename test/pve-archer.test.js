import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Arena, rewardFor} from '../training/arena.mjs';
const config={seed:17,course:'sword',level:2,field:'flat',fieldSeed:11,scenario:'skeleton'};
test('archer lessons reject held-out seeds and incompatible scenarios',()=>{
  const arena=new Arena();
  arena.version=5;
  for (const opts of [{seed:3861000000},{scenario:'zombie'},{scenario:'mixed'},{seed:3974000000}])
    assert.throws(()=>arena.reset({...config,...opts,archer:1}),/training-only/);
});
test('silent archers never signal a shot and normal health resumes after S1',()=>{
  const a=new Arena();
  a.version=5;
  for(const archer of [1,2,3,6,0]){
    a.reset({...config,archer,seed:10});
    assert.equal(a.enemies[0].hp,archer===1?6:20);
    for(let i=0;i<10;i++){
      if(archer>0 && archer<4) assert.equal(a.state.foes[0].windup,false);
      a.step('wait');
    }
  }
});
test('melee progress counts actual hits once and keeps normal combat rewards',()=>{
  const run=archer=>{
    const a=new Arena();
    a.version=5;
    a.reset({...config,archer});
    const e=a.enemies[0];
    e.x=a.me.x+2; e.z=a.me.z;
    a.state=a.view(a.me,a.enemies);
    const hit=a.step('strike');
    assert.equal(a.meleeHit,1);
    assert.equal(a.contact,1);
    const wait=a.step('wait');
    return [hit.reward,wait.reward];
  };
  const plain=run(0), drill=run(1);
  assert.ok(Math.abs(drill[0]-plain[0]-1.5)<1e-6);
  assert.equal(drill[1],plain[1]);
});

test('v56 timeout scales negatively by weighted enemy hp and nudges idle stalls',()=>{
  const base={success:false,failure:false,timeout:true,escape:false,lost:0,dealt:0,fired:0,progress:0};
  // Default v55 stays flat -4.02 regardless of progress
  assert.ok(Math.abs(rewardFor(base)-(-4.02))<1e-6);
  // v56: 0% dealt = -12, 50% dealt = -7.5, 100% dealt = -3 (all strictly negative)
  const r0=rewardFor({...base,rewardMode:'v56',timeoutProgress:0,idleSteps:0});
  const r50=rewardFor({...base,rewardMode:'v56',timeoutProgress:0.5,idleSteps:0});
  const r100=rewardFor({...base,rewardMode:'v56',timeoutProgress:1,idleSteps:0});
  assert.ok(Math.abs(r0-(-12.02))<1e-6);
  assert.ok(Math.abs(r50-(-7.52))<1e-6);
  assert.ok(Math.abs(r100-(-3.02))<1e-6);
  assert.ok(r0 < r50 && r50 < r100 && r100 < 0);
  // Idle > 25 steps adds extra -0.03/step
  const idle=rewardFor({...base,timeout:false,rewardMode:'v56',idleSteps:30});
  assert.ok(Math.abs(idle-(-0.05))<1e-6);
});

test('v56 creeper blast separates shielded survival (0) from hurt blast (-6) and kill (+12)',()=>{
  const runBlast=(guarding)=>{
    const a=new Arena();
    a.version=5;
    a.reset({seed:21,course:'arsenal',level:2,field:'flat',fieldSeed:11,scenario:'creeper',rewardMode:'v56'});
    const e=a.enemies[0];
    a.me.hp=20; a.me.armor=0;
    e.x=a.me.x+1.5; e.z=a.me.z; e.fuse=1.4;
    if(guarding){ a.me.guard=0.5; a.me.facing={x:1,z:0}; }
    else { a.me.guard=0; }
    a.state=a.view(a.me,a.enemies);
    return a.step(guarding ? 'guard' : 'wait');
  };
  const shielded=runBlast(true);
  assert.equal(shielded.terminated,true);
  assert.equal(shielded.info.success,false);
  assert.ok(Math.abs(shielded.reward-(-0.02))<1e-6);
  const hurt=runBlast(false);
  assert.equal(hurt.terminated,true);
  assert.equal(hurt.info.success,false);
  assert.ok(hurt.reward < -10);
});

test('changing gear is free in PvE but takes a tick and resets cooldown',()=>{
  for(const rewardMode of [null,'v56','v57']){
    const a=new Arena();
    a.version=5;
    a.reset({...config,scenario:'zombie',course:'arsenal',rewardMode});
    assert.notEqual(a.me.held,'sword');
    const tick=a.step('equip_sword');
    assert.equal(a.me.held,'sword');
    assert.equal(tick.info.switches,1);
    assert.ok(a.me.cd>0);
    assert.equal(tick.reward,-0.02);
  }
});

test('v57 extra stall cost only applies to stalled combat, never escape',()=>{
  const args={success:false,failure:false,lost:0,dealt:0,fired:0,progress:0,rewardMode:'v57',idleSteps:41};
  assert.equal(rewardFor(args),-0.05);
  assert.equal(rewardFor({...args,stalled:true}),-0.09);
  assert.equal(rewardFor({...args,stalled:true,escape:true}),-0.02);
});

test('v57 dry archer approach is bounded and never rewards retracing a step',()=>{
  const a=new Arena();a.version=5;
  a.reset({...config,rewardMode:'v57'});
  const tick=range=>{
    const e=a.enemies[0];
    e.x=a.me.x+range;e.z=a.me.z;e.cd=50;
    a.state=a.view(a.me,a.enemies);
    return a.step('wait').reward;
  };
  assert.equal(tick(7),-0.02);
  assert.ok(tick(5)>0);
  assert.equal(tick(7),-0.02);
  assert.equal(tick(5),-0.02);
  a.me.hp=5;
  assert.equal(tick(4),-0.02);
  assert.throws(()=>a.reset({...config,rewardMode:'v58'}),/Invalid reward/);
});

test('v57 discourages rapid low-ammo switching only, leaving an empty bow is free',()=>{
  const a=new Arena();a.version=5;
  for(const rewardMode of ['v57','v56',null]){
    a.reset({...config,seed:10,course:'arsenal',rewardMode});
    a.enemies[0].cd=50;
    assert.equal(a.step('equip_axe').reward,-.02);
    assert.ok(Math.abs(a.step('equip_sword').reward-(rewardMode==='v57'?-.14:-.02))<1e-8);
    a.me.held='bow';a.me.arrows=0;
    assert.equal(a.step('equip_sword').reward,-.02);
    a.me.arrows=32;
    assert.equal(a.step('equip_axe').reward,-.02);
  }
});
