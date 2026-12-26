import test from 'node:test';
import assert from 'node:assert/strict';
import {landscape} from '../training/ground.mjs';
import {lethal,setupRescue} from '../src/combat/rescue.js';
import {EventEmitter} from 'node:events';
import {Vec3} from 'vec3';

test('progressive maps are repeatable, bounded, and reserve safe pads',()=>{
  const seen=new Set();
  for(let seed=1;seed<=45;seed++) {
    assert.equal(landscape(seed,1).type,'flat');
    const map=landscape(seed,12);
    assert.deepEqual(map.commands(0),landscape(seed,12).commands(0));
    seen.add(map.type);
    map.reserve([{x:5,z:6}]);
    for(const [x,z] of [[0,0],[5,6]]) assert.equal(map.surface(x,z).height,0);
    assert.equal(landscape(seed,12,true).type,'flat');
  }
  assert.equal(seen.size,5);
});

test('lethal landing preempts without a combat model, excludes Nether and records unrecovered water',async()=>{
  assert(!lethal({known:true,allowed:true,damage:10,bucket:true},12,-1));
  const b=new EventEmitter(), ground=new Vec3(0,0,0);
  let interrupts=0,placed=false,uses=0;
  Object.assign(b,{health:4,food:20,entity:{position:new Vec3(.5,12,.5),velocity:new Vec3(0,-1,0)},
    game:{dimension:'the_nether'},inventory:{items:()=>[{name:placed?'bucket':'water_bucket'}]},
    entities:{},clearControlStates(){},equip(i){b.heldItem=i;},lookAt(){},
    blockAtCursor:()=>({face:1,position:ground}),activateItem(){uses++;placed=true;},
    blockAt:p=>p.y===0?{name:'stone',boundingBox:'block'}:{name:placed?'water':'air',boundingBox:'empty'}});
  const g=setupRescue(b,()=>interrupts++);
  const tick=async()=>{b.emit('physicsTick');await new Promise(r=>setImmediate(r));};
  await tick(); assert.equal(interrupts,0);
  b.game.dimension='overworld';await tick();assert.equal(interrupts,1);
  b.entity.position.y=3;await tick();assert(placed);
  b.entity.isInWater=true;await tick();
  assert.equal(g.stats.success,1);assert.equal(g.stats.pending.length,1);
  assert.equal(uses,1,'an empty bucket without an ownership record must not authorize collection');
  b.emit('end');
});
