import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import Registry from 'prismarine-registry';
import Block from 'prismarine-block';
import pathfinder from 'mineflayer-pathfinder';
import AStar from 'mineflayer-pathfinder/lib/astar.js';
import Move from 'mineflayer-pathfinder/lib/move.js';
import { useMovementProfile, goTo } from '../src/actions/helpers.js';

const registry = Registry('1.21.11');
const B = Block(registry);
const { goals } = pathfinder;
const start = new Move(-33, 60, -18, 0, 0);
const goal = new goals.GoalNear(-32, 64, -12, 3);

function slope() {
  const bot = Object.assign(new EventEmitter(), {
    registry, game:{minY:55}, entities:{}, inventory:{items:()=>[]},
    entity:{position:new Vec3(-32.3,60.4,-17.6)},
    pathfinder:{
      setMovements(m){ this.movements = m; },
      setGoal(g){ this.goal = g; bot.emit('goal_updated',g); },
      goto(g){ this.setGoal(g); return new Promise(resolve=>{this.done=resolve;}); },
    },
    blockAt(pos){
      const {x,y,z} = pos;
      // 屋东侧 -33 为一格宽通道。东侧高两格，往北一格才能跳上第一级。
      const height = x < -32 ? 59 : z <= -19 ? 60 : z <= -17 ? 61 : 62;
      let name = y <= height ? 'grass_block' : 'air';
      if (x <= -34 && z >= -18 && z <= -13 && y>=60 && y<=62) name='spruce_planks';
      if (x >= -32 && y===height+1 && z>=-17) name='snow';
      if (x===-32 && z===-12 && y>=64) name='spruce_log';
      const type = registry.blocksByName[name];
      const b = B.fromStateId(name==='snow'?type.minStateId:type.defaultState,0);
      b.position=pos;
      return b;
    },
  });
  useMovementProfile(bot,'safe');
  return bot;
}

test('1.21.11 屋旁两格坡：绕到北侧台阶，经过单层雪，全程不挖不搭',()=>{
  const bot=slope(), moves=bot.pathfinder.movements;
  const diagonal = new Vec3(-32,61,-19);
  const hasCorner = m => m.getNeighbors(start).some(step=>step.equals(diagonal));
  const stock = new pathfinder.Movements(bot);
  stock.canDig=false;
  stock.allowParkour=false;
  assert.equal(hasCorner(stock),true);
  assert.equal(hasCorner(moves),false);
  const result=new AStar(start,moves,goal,1000,1000,25).compute();
  assert.equal(result.status,'success');
  assert.ok(result.path[0].equals(new Vec3(-33,60,-19)));
  assert.ok(result.path.some(p=>bot.blockAt(p).name==='snow'));
  assert.ok(result.path.every(p=>!p.toBreak.length && !p.toPlace.length));
  assert.ok(goal.isEnd(result.path.at(-1)));
});

test('重复回弹先慢行再绕开失败的步子，到达后恢复原配置',async()=>{
  const bot=slope(), pf=bot.pathfinder, original=pf.movements;
  const work=goTo(bot,goal);
  const corrections = n => {for(let i=0;i<n;i++) bot.emit('forcedMove');};
  corrections(2);
  assert.equal(pf.movements, original);
  corrections(1);
  assert.equal(pf.movements.allowSprinting,false);
  const step = new Vec3(-33,60,-19);
  assert.ok(pf.movements.getNeighbors(start).some(n=>n.equals(step)));
  bot.emit('path_update',{path:[step.offset(0.5,0,0.5)]});
  corrections(3);
  assert.ok(!pf.movements.getNeighbors(start).some(n=>n.equals(step)));
  bot.entity.position=new Vec3(-32,63,-14);
  pf.done();
  await work;
  assert.equal(pf.movements,original);
  assert.equal(bot.listenerCount('forcedMove'),0);
  assert.equal(bot.listenerCount('path_update'),0);
});

test('异地传送不累计回弹，重试耗尽停止并明确报告坐标',async()=>{
  const bot=slope(), pf=bot.pathfinder, original=pf.movements;
  const work=goTo(bot,goal);
  for(let i=0;i<4;i++){bot.entity.position.x+=3; bot.emit('forcedMove');}
  assert.equal(pf.movements,original);
  bot.entity.position=new Vec3(-32.3,60.4,-17.6);
  for(let i=0;i<9;i++) bot.emit('forcedMove');
  await assert.rejects(work,/拉回 .*33, 60, -18.*两次绕行/);
  assert.equal(pf.goal,null);
  assert.equal(pf.movements,original);
});

test('绕行时更换目标立即恢复走法，取消旧任务不影响新目标', async () => {
  const bot = slope(), pf = bot.pathfinder, original = pf.movements;
  const controller = new AbortController();
  const work = goTo(bot, goal, { signal: controller.signal });
  for (let i = 0; i < 3; i++) bot.emit('forcedMove');
  assert.notEqual(pf.movements, original);
  const newGoal = new goals.GoalBlock(-33, 60, -19);
  pf.setGoal(newGoal);
  assert.equal(pf.movements, original);
  controller.abort();
  await assert.rejects(work, { name: 'AbortError' });
  assert.equal(pf.goal, newGoal);
  for (const event of ['goal_updated', 'path_update', 'forcedMove']) {
    assert.equal(bot.listenerCount(event), 0);
  }
});
