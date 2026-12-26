import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { movementActions } from '../src/actions/movement.js';

function setup(position, ground = 'grass_block') {
  const player = { position };
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    players: { zz: { entity: player } },
    blockAt: () => ({ name: ground }),
    pathfinder: {
      goto(goal) {
        this.goal = goal;
        return new Promise((resolve, reject) => Object.assign(this, { resolve, reject }));
      },
      setGoal(goal) { this.goal = goal; },
    },
  };
  const controller = new AbortController();
  let result;
  const tasks = {
    start(_, work) {
      result = work({ signal: controller.signal, setProgress() {} });
    },
  };
  movementActions.find(action => action.name === 'come_to_player').run({ bot, tasks, player: 'zz' }, { player: 'zz' });
  return { bot, player, controller, pf: bot.pathfinder, result };
}

test('长途连续换段，树冠下方不误报同高度', async () => {
  const { bot, pf, result } = setup(new Vec3(166, 102, 0), 'birch_leaves');
  const goal = pf.goal;
  for (let i = 0; i < 12 && !goal.final; i++) {
    assert.equal(goal.hasChanged(), false);
    bot.entity.position.x += 19;
    assert.equal(goal.hasChanged(), true);
  }
  assert.equal(goal.final, true);
  bot.entity.position = new Vec3(165, 94, 0);
  pf.resolve();
  assert.match(await result, /高差 8 格/);
});

test('普通地面使用三维距离，玩家移动后刷新目标', async () => {
  const { bot, pf, player, result } = setup(new Vec3(12, 68, 0));
  assert.equal(pf.goal.isEnd(new Vec3(12, 64, 0)), false);
  player.position.x = 20;
  assert.equal(pf.goal.hasChanged(), true);
  bot.entity.position = new Vec3(19, 68, 0);
  pf.resolve();
  assert.match(await result, /走到 zz 身边/);
});

test('停止和超时均清理残余路径', async () => {
  for (const reason of ['abort', 'timeout']) {
    const { controller, pf, result } = setup(new Vec3(100, 64, 0));
    if (reason === 'abort') controller.abort();
    else pf.reject(Object.assign(new Error(), { name: 'Timeout' }));
    await assert.rejects(result, reason === 'abort' ? { name: 'AbortError' } : /路线太复杂/);
    assert.equal(pf.goal, null);
  }
});

test('走动和空中不重算，原地停顿只快速重算三次', async () => {
  const { bot, pf, controller, result } = setup(new Vec3(100, 64, 0));
  pf.isMoving = () => true;
  const tick = () => pf.goal.hasChanged();
  for (let i = 0; i < 15; i++) assert.equal(tick(), false);
  bot.entity.onGround = true;
  for (let i = 0; i < 30; i++) {
    bot.entity.position.x += 0.1;
    assert.equal(tick(), false);
  }
  const retries = Array.from({ length: 60 }, tick).filter(Boolean);
  assert.equal(retries.length, 3);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});
