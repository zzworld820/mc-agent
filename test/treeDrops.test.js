import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { collectTreeDrops } from '../src/autonomy/skills/treeDrops.js';

const center = new Vec3(-572,67,19);
function fixture() {
  const wood = {name:'birch_log',count:2,stackSize:64};
  const visits = [];
  const entities = {};
  function drop(id,dx,name,count) {
    entities[id] = {id,name:'item',position:center.offset(dx+0.7,0,0.8),getDroppedItem:()=>({name,count})};
  }
  const bot = {
    entities, entity:{position:center.clone()},
    inventory:{items:()=>[wood],emptySlotCount:()=>0},
    pathfinder:{async goto(goal) {
      visits.push(goal.x-center.x);
      const e = Object.values(entities).find(e=>goal.isEnd(e.position.floored()));
      assert.ok(e);
      assert.equal(goal.isEnd(e.position.floored().offset(1,0,0)),false);
      if (e.id===9) throw Error('不可达');
      bot.entity.position=e.position.clone();
      if (e.getDroppedItem().name===wood.name) wood.count+=e.getDroppedItem().count;
      delete entities[e.id];
    }},
  };
  const ctx={bot,signal:new AbortController().signal,log(){}};
  return {drop,bot,visits,run:()=>collectTreeDrops(ctx,center,wood.name,0,6)};
}

test('已入包两块，优先回收远处合并的四块原木，再捡脚边树苗',async()=>{
  const {drop,bot,visits,run}=fixture();
  bot.inventory.emptySlotCount=()=>1;
  drop(1,0,'birch_sapling',1);
  drop(2,9,'birch_log',4);
  assert.equal((await run()).missing,0);
  assert.deepEqual(visits,[9,0]);
});

test('无空槽可叠加，跳过不可达目标并反馈剩余原木',async()=>{
  const {drop,visits,run}=fixture();
  drop(9,1,'birch_log',1);
  drop(2,3,'birch_log',3);
  const result=await run();
  assert.deepEqual(visits,[1,3,1]);
  assert.equal(result.missing,1);
  assert.deepEqual(result.remaining,[{position:center.offset(1,0,0),count:1}]);
});
