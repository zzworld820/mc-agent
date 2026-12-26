import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { loadBlueprint, instantiateBlueprint } from '../src/autonomy/blueprints.js';
import { inspectHomeStatus } from '../src/autonomy/homeStore.js';
import { buildShelter, crossDoor, verifyHome } from '../src/autonomy/skills/shelter.js';
import { ApproachGoal } from '../src/actions/movement.js';
import pathfinder from 'mineflayer-pathfinder';

function scene(rotation = 0) {
  const plan = instantiateBlueprint(loadBlueprint(), new Vec3(-8, 64, -8), rotation);
  const blocks = new Map(plan.blocks.map(b => [b.pos.toString(), 'stone']));
  let open = false;
  const controller = new AbortController();
  const bot = {
    entity: { position: plan.outsidePos.offset(0.5, 0, 0.5) },
    pathfinder: { setGoal() {} },
    clearControlStates() {},
    blockAt(pos) {
      const half = pos.equals(plan.doorPos) ? 'lower' : pos.equals(plan.doorPos.offset(0, 1, 0)) ? 'upper' : null;
      const name = blocks.get(pos.toString()) ?? (half ? 'oak_door' : pos.y === 63 ? 'stone' : 'air');
      return { name, boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({ open, half }) };
    },
    async lookAt() {},
    async activateBlock() { open = !open; },
    async look(yaw) { this.direction = new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw)); },
    setControlState(key, value) {
      assert.equal(key, 'forward');
      this.forward = value;
      if (value) {
        assert.ok(open);
        this.entity.position = this.entity.position.plus(this.direction.scaled(0.22));
      }
    },
  };
  return { bot, plan, blocks, controller, ctx: { bot, signal: controller.signal, log() {} } };
}

for (let rot = 0; rot < 4; rot++) {
  test('双向穿门与关门 ' + rot * 90 + '°', async () => {
    const { bot, ctx, plan } = scene(rot);
    await crossDoor(ctx, plan, true);
    assert.ok(verifyHome(bot, plan).doorClosed);
    await crossDoor(ctx, plan, false);
    assert.ok(inspectHomeStatus(bot, plan).doorClosed);
    assert.equal(bot.forward, false);
  });
}

test('逐格破坏墙顶、地基或门上半部都无法通过验收', () => {
  const { bot, plan, blocks } = scene();
  bot.entity.position = plan.insidePos.offset(0.5, 0, 0.5);
  for (const pos of [...plan.blocks.map(b => b.pos), plan.doorPos.offset(0, 1, 0), plan.insidePos.offset(0, -1, 0)]) {
    const key = pos.toString();
    const old = blocks.get(key);
    blocks.set(key, 'air');
    assert.throws(() => verifyHome(bot, plan), /安全/);
    if (old) blocks.set(key, old);
    else blocks.delete(key);
  }
  assert.ok(verifyHome(bot, plan).inside);
});

test('开门失败不移动', async () => {
  const { bot, ctx, plan } = scene();
  bot.activateBlock = async () => {};
  await assert.rejects(crossDoor(ctx, plan, true), /无法打开/);
  assert.equal(bot.forward, false);
  assert.ok(bot.entity.position.floored().equals(plan.outsidePos));
});

test('关门失败不能报安全', async () => {
  const { bot, ctx, plan } = scene();
  const activate = bot.activateBlock;
  bot.activateBlock = async () => { if (bot.forward === undefined) await activate(); };
  await assert.rejects(crossDoor(ctx, plan, true), /确认关门/);
  assert.throws(() => verifyHome(bot, plan), /未关好/);
});

test('中途取消立即松键，并尝试关门', async () => {
  const { bot, ctx, plan, controller } = scene();
  bot.setControlState = (_, value) => { bot.forward = value; if (value) controller.abort(); };
  await assert.rejects(crossDoor(ctx, plan, true), { name: 'AbortError' });
  assert.equal(bot.forward, false);
  assert.ok(inspectHomeStatus(bot, plan).doorClosed);
});

test('远程回家最后一段必须精确到门外', () => {
  const { bot, plan } = scene();
  const position = plan.outsidePos;
  bot.entity.position = position.offset(70, 0, 0);
  const goal = new ApproachGoal(bot, { position }, () => {}, new pathfinder.goals.GoalBlock(position.x, position.y, position.z));
  for (let i = 0; i < 4 && !goal.final; i++) {
    bot.entity.position.x -= 19;
    assert.ok(goal.hasChanged());
  }
  assert.ok(goal.final && goal.isEnd(position));
  assert.ok(!goal.isEnd(plan.doorPos));
});

test('采集后缺料则在整地之前停止', async () => {
  const { bot, ctx } = scene();
  bot.blockAt = p => p.y <= 63 ? {name:'stone', boundingBox:'block'} : {name:'air', boundingBox:'empty'};
  bot.registry = { blocksByName: { dirt: {id: 1}, grass_block: {id: 2} } };
  bot.inventory = { items: () => [{name:'crafting_table', count:1}, {name:'oak_door', count:1}] };
  bot.entities = {};
  bot.findBlocks = () => [];
  await assert.rejects(buildShelter(ctx, { origin: new Vec3(0,64,0) }), /采集后结构材料仍不足/);
});

test('机器人离线时控制台显示结构未知', () => {
  const { plan } = scene();
  assert.equal(inspectHomeStatus(null, plan).roofIntact, null);
});

import { leaveHomeIfInside, clearDoorway } from '../src/autonomy/skills/homeDoor.js';
import { feedbackHint } from '../src/chat/effort.js';

test('砍树出门先走到内侧，穿门关门，屋外不重复开门', async () => {
  const { bot, ctx, plan } = scene();
  bot.entity.position = plan.insidePos.offset(0.5, 0, -0.5);
  let walks = 0;
  bot.pathfinder.goto = async goal => {
    assert.ok(goal.isEnd(plan.insidePos));
    bot.entity.position = plan.insidePos.offset(0.5, 0, 0.5);
    walks++;
  };
  assert.equal(await leaveHomeIfInside(ctx, plan), true);
  assert.ok(bot.entity.position.floored().equals(plan.outsidePos));
  assert.equal(bot.blockAt(plan.doorPos).getProperties().open, false);
  assert.equal(await leaveHomeIfInside(ctx, plan), false);
  assert.equal(walks, 1);
});

test('门外落空或被堵时不开门', async () => {
  const { bot, ctx, plan, blocks } = scene();
  bot.entity.position = plan.insidePos.offset(0.5, 0, 0.5);
  bot.activateBlock = async () => assert.fail('不应操作门');
  const floor = plan.outsidePos.offset(0,-1,0).toString();
  blocks.set(floor, 'air');
  await assert.rejects(leaveHomeIfInside(ctx, plan), { reason:'HOME_UNSAFE' });
  blocks.set(floor, 'stone');
  blocks.set(plan.outsidePos.offset(0,1,0).toString(), 'stone');
  await assert.rejects(
    leaveHomeIfInside(ctx, plan),
    (err) => err.reason === 'EXIT_BLOCKED' && err.details?.block === 'stone',
  );
});

test('clearDoorway 在获得授权后开门清掉门外圆石并自动关门，支持清完直接出门', async () => {
  const { bot, ctx, plan, blocks } = scene();
  bot.entity.position = plan.insidePos.offset(0.5, 0, 0.5);
  const pickaxe = { name: 'stone_pickaxe', type: 700 };
  bot.heldItem = null;
  bot.pathfinder.bestHarvestTool = () => pickaxe;
  bot.equip = async (item) => { bot.heldItem = item; };
  const dug = [];
  const origBlockAt = bot.blockAt.bind(bot);
  bot.blockAt = (pos) => {
    const b = origBlockAt(pos);
    return { ...b, position: pos, canHarvest: (toolType) => b.name !== 'cobblestone' || toolType === 700 };
  };
  bot.dig = async (block) => {
    assert.equal(bot.blockAt(plan.doorPos).getProperties().open, true, '清门外障碍时应先开门');
    dug.push(block.name);
    blocks.set(block.position.toString(), 'air');
  };
  bot.stopDigging = () => {};

  blocks.set(plan.outsidePos.toString(), 'cobblestone');
  const msg = await clearDoorway(ctx, { home: plan, exitAfter: false });
  assert.match(msg, /cobblestone x1/);
  assert.deepEqual(dug, ['cobblestone']);
  assert.equal(bot.blockAt(plan.doorPos).getProperties().open, false, '清完应关门');
  assert.ok(bot.entity.position.floored().equals(plan.insidePos));

  blocks.set(plan.outsidePos.toString(), 'dirt');
  const exitMsg = await clearDoorway(ctx, { home: plan, exitAfter: true });
  assert.match(exitMsg, /并已出门关好门/);
  assert.ok(bot.entity.position.floored().equals(plan.outsidePos));
  assert.equal(bot.blockAt(plan.doorPos).getProperties().open, false);
});

test('clearDoorway 拒绝受保护方块、流体和缺工具情况，且不擅自开门', async () => {
  const { bot, ctx, plan, blocks } = scene();
  bot.entity.position = plan.insidePos.offset(0.5, 0, 0.5);
  bot.activateBlock = async () => assert.fail('被拒绝时不应开门');
  const origBlockAt = bot.blockAt.bind(bot);
  bot.blockAt = (pos) => {
    const b = origBlockAt(pos);
    return { ...b, position: pos, canHarvest: (toolType) => b.name !== 'stone' || toolType === 700 };
  };

  blocks.set(plan.outsidePos.toString(), 'chest');
  await assert.rejects(clearDoorway(ctx, { home: plan }), { reason: 'PROTECTED_BLOCK' });

  blocks.set(plan.outsidePos.toString(), 'lava');
  await assert.rejects(clearDoorway(ctx, { home: plan }), { reason: 'DOORWAY_HAZARD' });

  blocks.set(plan.outsidePos.toString(), 'stone');
  await assert.rejects(clearDoorway(ctx, { home: plan }), { reason: 'MISSING_TOOL' });

  const hint = feedbackHint('come_to_player', { status: 'failed', reason: 'EXIT_BLOCKED' });
  assert.match(hint, /clear_doorway/);
});
