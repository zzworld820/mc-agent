import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Vec3 } from 'vec3';
import Registry from 'prismarine-registry';
import { combatActions, setupDefense, executeFight } from '../src/actions/combat.js';
import { shootAt } from '../src/autonomy/skills/archery.js';
import { CombatSession, runFight, activeSession } from '../src/combat/session.js';
import { incoming, isFightable, safeShot, scan, walkable } from '../src/combat/sense.js';
import { choose, ABI, ACTIONS, FEATURES, legal, observe, rule, cooldown } from '../src/combat/tactics.js';
import { loadActor } from '../src/combat/model.js';
import { Arena, allowed, scenarios, rewardFor } from '../training/arena.mjs';
import { planRound, serverProperties } from '../training/fabric.mjs';

const registry = Registry('1.21.11');
function game(name = 'zombie', d = 2) {
  const bot = new EventEmitter(),
    controls = {},
    calls = [];
  const sword = { name: 'iron_sword', count: 1 };
  const items = [
    sword,
    { name: 'shield', count: 1 },
    { name: 'stone_axe', count: 1 },
    { name: 'bread', count: 1 },
    { name: 'bow', count: 1 },
    { name: 'arrow', count: 5 },
  ];
  const enemy = {
    id: 2,
    type: registry.entitiesByName[name].type,
    name,
    position: new Vec3(d + 0.5, 64, 0.5),
    height: 1.8,
    isValid: true,
    health: 20,
    metadata: [],
  };
  Object.assign(bot, {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, height: 1.8, velocity: new Vec3(0, 0, 0) },
    _client: new EventEmitter(),
    registry,
    health: 20,
    food: 18,
    game: { gameMode: 'survival' },
    heldItem: sword,
    quickBarSlot: 0,
    entities: { 2: enemy },
    world: { raycast: () => null },
    inventory: { slots: [], items: () => items },
    blockAt: (p) =>
      p.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    nearestEntity: (f) => Object.values(bot.entities).find(f),
    setControlState: (k, v) => (controls[k] = v),
    async equip(i, dest) {
      if (dest === 'hand') this.heldItem = i;
      else this.inventory.slots[45] = i;
    },
    async lookAt() {},
    setQuickBarSlot(i) {
      this.quickBarSlot = i;
      this.heldItem = sword;
      calls.push('change');
    },
    activateItem(off) {
      calls.push(off ? 'shield' : 'use');
      this.usingHeldItem = true;
    },
    deactivateItem() {
      calls.push('release');
      this.usingHeldItem = false;
    },
    attack() {
      calls.push('attack');
    },
  });
  const c = new AbortController();
  const start = (opts) => new CombatSession(bot, { focus: enemy, signal: c.signal, ...opts });
  return { bot, c, calls, enemy, items, start, controls };
}
function sample(scenario = 'zombie') {
  const a = new Arena();
  a.reset({ seed: 4, scenario });
  return a.state;
}

test('武器冷却分别计时，连续 tick 不连点，盾牌破防立即放下', async () => {
  assert.deepEqual(
    ['iron_sword', 'stone_axe', 'iron_axe', 'diamond_axe'].map(cooldown),
    [650, 1250, 1150, 1000],
  );
  const { start, calls, bot } = game();
  const f = start();
  await f.prepare();
  const strike = f.state();
  assert.ok(observe(strike).every(Number.isFinite));
  assert.equal(rule(strike), 'strike');
  await f.apply(strike, 'strike');
  await f.apply(strike, 'strike');
  assert.deepEqual(calls, ['attack']);
  const guard = f.state();
  assert.equal(rule(guard), 'guard');
  await f.apply(guard, 'guard');
  bot._client.emit('set_cooldown', { cooldownGroup: 'minecraft:shield', cooldownTicks: 100 });
  assert.equal(f.state().shield, false);
  await f.apply(f.state(), 'guard');
  assert.deepEqual(calls, ['attack', 'shield', 'release']);
  f.close();
});

test('装备偏好和救命图腾，不替换已穿鞘翅', async () => {
  const { start, bot, items } = game();
  bot.inventory.slots[6] = { name: 'elytra' };
  bot.health = 7;
  items.push({ name: 'totem_of_undying' }, { name: 'diamond_chestplate' });
  const f = start({ weapon: 'axe' });
  await f.prepare();
  assert.equal(bot.heldItem.name, 'stone_axe');
  assert.equal(bot.inventory.slots[6].name, 'elytra');
  assert.ok(f.state().totem);
  f.close();
});

test('安全距离才进食，确认饱食度上升', async () => {
  const { start, bot } = game('zombie', 10);
  bot.food = 12;
  const f = start();
  await f.prepare();
  assert.equal(rule(f.state()), 'eat');
  await f.apply(f.state(), 'eat');
  assert.equal(f.use, 'eat');
  bot.food = 17;
  await f.apply(f.state(), 'wait');
  assert.equal(f.stats.meals, 1);
  f.close();
});

test('禁止自动锁定玩家、中立怪、Boss，拒绝未知策略', () => {
  const { bot } = game();
  const attack = combatActions.find((a) => a.name === 'attack_mob');
  for (const name of ['player', 'villager', 'zombified_piglin', 'enderman', 'wither', 'warden']) {
    assert.equal(isFightable({ name, type: registry.entitiesByName[name].type }), false);
    assert.throws(() => attack.run({ bot }, { mob: name }), { reason: 'DISABLED' });
  }
  assert.throws(() => attack.run({ bot }, { objective: 'boss' }), { reason: 'INVALID_ARGUMENT' });
  assert.throws(() => attack.run({ bot }, { strategy: 'anything' }), { reason: 'INVALID_ARGUMENT' });
  assert.throws(() => attack.run({ bot }, { objective: 'boss', mob: 'player' }), {
    reason: 'INVALID_ARGUMENT',
  });
});

test('真实确认死亡才完成；消失、超时、本人死亡均不能报胜', async () => {
  for (const event of ['entityDead', 'lost', 'timeout', 'death']) {
    const { bot, enemy, start } = game();
    const f = start({ goal: 'xp' });
    bot.attack = () => {
      if (event === 'entityDead') bot.emit('entityDead', enemy);
      if (event === 'lost') delete bot.entities[enemy.id];
      if (event === 'death') bot.health = 0;
    };
    const result = runFight(f, { timeout: event === 'timeout' ? 20 : 1000 });
    if (event === 'entityDead') assert.match(await result, /确认/);
    else
      await assert.rejects(result, {
        reason: { lost: 'TARGET_LOST', timeout: 'TIMEOUT', death: 'DEAD' }[event],
      });
    assert.equal(activeSession(bot), undefined);
    assert.equal(bot.listenerCount('entityDead'), 0);
  }
});

test('危险目标优先；不会对墙后目标出刀、不走向缺口和岩浆', async () => {
  const { bot, start, enemy, calls } = game();
  bot.entities[3] = { ...enemy, id: 3, name: 'creeper', position: new Vec3(4, 64, 0.5) };
  assert.equal(scan(bot, enemy).foes[0].entity.name, 'creeper');
  delete bot.entities[3];
  const f = start();
  bot.world.raycast = () => ({ position: enemy.position });
  assert.ok(!f.state().foes[0].visible);
  await f.apply(f.state(), 'strike');
  assert.ok(!calls.includes('attack'));
  for (const ground of [
    null,
    { name: 'air', boundingBox: 'empty' },
    { name: 'magma_block', boundingBox: 'block' },
  ]) {
    bot.blockAt = (p) => (p.y < 64 ? ground : { name: 'air', boundingBox: 'empty' });
    assert.equal(walkable(bot, 1, 0), false);
    assert.equal(f.state().safe.back, false);
  }
  f.close();
});

test('飞箭由远及近才有威胁，充足时间举盾，迫近横移', async () => {
  const { bot, start } = game();
  const f = start();
  await f.prepare();
  const arrow = {
    name: 'arrow',
    position: new Vec3(8.5, 66.5, 0.5),
    velocity: new Vec3(-1, 0, 0),
    height: 0.25,
  };
  bot.entities[4] = arrow;
  assert.equal(rule(f.state()), 'guard');
  arrow.position = new Vec3(2.5, 65, 0.5);
  assert.ok(['left', 'right'].includes(rule(f.state())));
  arrow.velocity = new Vec3(1, 0, 0);
  assert.equal(incoming(bot, [arrow]), undefined);
  f.close();
});

test('射线有玩家时禁止射箭，取消拉弓先切槽再释放', async () => {
  const { bot, start, enemy, c, calls } = game('skeleton', 10);
  const f = start();
  await f.prepare();
  bot.entities[4] = { type: 'player', position: new Vec3(5, 64, 0.5) };
  assert.equal(safeShot(bot, enemy), false);
  bot.entities[4].username = 'visitor';
  bot.players = { visitor: { gamemode: 3 } };
  assert.equal(safeShot(bot, enemy), true);
  bot.players.visitor.gamemode = 0;
  assert.equal(safeShot(bot, enemy), false);
  delete bot.entities[4];
  assert.equal(rule(f.state()), 'shoot');
  await f.apply(f.state(), 'shoot');
  c.abort();
  assert.deepEqual(calls, ['use', 'change', 'release']);
  assert.equal(bot._client.listenerCount('set_cooldown'), 0);
});

test('新旧动作互斥，抢占后未完成的转头不会继续攻击或清除新任务按键', async () => {
  const { bot, c, start, calls } = game();
  const f = start();
  assert.throws(() => start(), { reason: 'BUSY' });
  bot.lookAt = async () => c.abort('stop');
  await assert.rejects(f.apply(f.state(), 'strike'), { name: 'AbortError' });
  assert.deepEqual(calls, []);
  assert.equal(activeSession(bot), undefined);
});

test('忙时普通近怪不抢占，敌怪命中抢占，关闭战斗后不启动', () => {
  const { bot, enemy } = game();
  let active = false,
    starts = 0,
    preempt = 0;
  const tasks = {
    current: { kind: 'skill' },
    start() {
      starts++;
    },
  };
  const v2 = {
    preemptForSafety() {
      preempt++;
    },
  };
  setupDefense(bot, { tasks, v2, isCombatAllowed: () => active });
  bot.emit('physicsTick');
  assert.equal(starts, 0);
  active = true;
  bot.emit('entityHurt', bot.entity, enemy);
  bot.emit('physicsTick');
  assert.equal(preempt, 1);
  assert.equal(starts, 1);
  const quiet = game();
  setupDefense(quiet.bot, { tasks, v2, isCombatAllowed: () => true });
  quiet.bot.emit('physicsTick');
  assert.equal(starts, 1);
});

test('影子只对比，混合保留出刀时机；非法动作或模型超时回退', () => {
  const { start } = game();
  const f = start();
  const s = f.state();
  for (const mode of ['rule', 'shadow', 'hybrid'])
    assert.equal(choose(s, mode, () => 'left').action, 'strike');
  assert.equal(choose(s, 'ml', () => 'left').action, 'left');
  assert.equal(choose(s, 'ml', () => 'shoot').action, 'strike');
  assert.match(choose(s, 'ml', null).fallback, /未部署/);
  assert.match(
    choose(s, 'ml', () => {
      const t = performance.now();
      while (performance.now() - t < 11) {}
      return 'left';
    }).fallback,
    /10ms/,
  );
  f.close();
});

test('低血量、来箭、苦力怕引爆时训练和实战均由模型选招', () => {
  for (const threat of ['hp', 'arrow', 'creeper']) {
    const s = sample();
    Object.assign(s, { hp: threat === 'hp' ? 4 : 20, projectile: threat === 'arrow' ? 0.2 : null,
      held: 'iron_sword', charge: 1, goal: 'kill', shield: true });
    Object.assign(s.foes[0], { visible: true, d: 2.5, explosive: threat === 'creeper', windup: true });
    Object.assign(s.safe, { forward: true, back: true, left: false });
    const mask = allowed(s);
    for (const action of ['strike', 'forward', 'wait']) {
      assert.ok(mask[ACTIONS.indexOf(action)], threat + ' ' + action);
      for (const mode of ['ml', 'hybrid']) {
        const result = choose(s, mode, (_, m) => { assert.deepEqual(m, mask); return action; });
        assert.equal(result.fallback, undefined);
        assert.equal(result.action, action);
      }
    }
    assert.equal(mask[ACTIONS.indexOf('left')], false);
    s.foes[0].d = threat === 'creeper' ? 4.5 : 6;
    assert.equal(allowed(s)[ACTIONS.indexOf('strike')], false);
    Object.assign(s, { held: 'bow', bow: true, arrows: 0, clearShot: true });
    assert.equal(allowed(s)[ACTIONS.indexOf('shoot')], false);
    s.arrows = 1;
    assert.equal(allowed(s)[ACTIONS.indexOf('shoot')], true);
  }
});

test('固定权重格式检查维度和动作顺序；策略输出必须遵守掩码', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgcombat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actor.json');
  const dims = [862, 128, 128, ACTIONS.length];
  const embedding = Array(ABI.blocks.length * ABI.grid.width).fill(0);
  const layers = dims
    .slice(1)
    .map((n, i) => ({ bias: Array(n).fill(0), weight: Array(n * dims[i]).fill(0) }));
  layers[2].bias[4] = 12;
  const write = (abi) => fs.writeFileSync(file, JSON.stringify({ abi, layers, embedding }));
  write({ ...ABI, actions: [...ACTIONS].reverse() });
  assert.throws(() => loadActor(file));
  write(ABI);
  const actor = loadActor(file);
  const s = sample();
  assert.equal(actor(observe(s), legal(s)), 'forward');
  layers[0].weight.pop();
  write(ABI);
  assert.throws(() => loadActor(file));
});

test('训练状态无随机漂移，每帧动作合法，模拟器能终止；模拟对弈不需要真人', () => {
  for (const scenario of scenarios) {
    const a = new Arena(),
      b = new Arena();
    for (const arena of [a, b]) arena.reset({ seed: 42, scenario });
    for (let i = 0; i < 150; i++) {
      const s = a.state;
      assert.deepEqual(observe(s), observe(b.state));
      assert.equal(observe(s).length, FEATURES.length);
      assert.ok(observe(s).every(Number.isFinite));
      const action = rule(s);
      assert.ok(allowed(s)[ACTIONS.indexOf(action)], scenario + ': ' + action);
      const r = a.step(action);
      assert.deepEqual(r, b.step(action));
      if (r.terminated || r.truncated) break;
      assert.ok(i < 149);
    }
  }
  const r = { success: false, failure: false, escape: true, lost: 0, dealt: 0, fired: 0, progress: 0 };
  assert.ok(rewardFor({ ...r, success: true }) > rewardFor({ ...r, failure: true }));
  assert.equal(rewardFor(r), rewardFor({ ...r, dealt: 100 }));
});

test('真实服启动参数仅限独立本机端口，生成位置不越界，不接收任意指令', () => {
  const config = serverProperties();
  assert.match(config, /server-ip=127\.0\.0\.1/);
  assert.doesNotMatch(config, /25565/);
  assert.match(config, /level-name=mg_training/);
  assert.throws(() => planRound('wrong', 1));
  assert.throws(() => planRound('duel', 1));
  for (const e of planRound('mixed', 313)) assert.ok(Math.abs(e.x) < 12 && Math.abs(e.z) < 12);
});

test('撤退成功需持续脱险，不用攻击玩家或中立生物', async () => {
  const { bot, enemy, c, calls } = game();
  enemy.type = 'player';
  enemy.name = 'player';
  const result = await executeFight(bot, { goal: 'escape', mode: 'rule' }, { signal: c.signal });
  assert.match(result, /脱离/);
  assert.deepEqual(calls, []);
});

test('更换和回滚模型原子生效，损坏文件不会覆盖原来的模型', async (t) => {
  const { install } = await import('../training/model.mjs');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mgdeploy-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dims = [862, 128, 128, ACTIONS.length];
  const embedding = Array(ABI.blocks.length * ABI.grid.width).fill(0);
  const layers = dims
    .slice(1)
    .map((n, i) => ({ bias: Array(n).fill(0), weight: Array(n * dims[i]).fill(0) }));
  const f = path.join(folder, 'input');
  const file = path.join(folder, 'active.json');
  const pick = () =>
    loadActor(file)(
      FEATURES.map(() => 0),
      ACTIONS.map(() => true),
    );
  fs.writeFileSync(f, JSON.stringify({ abi: ABI, layers, embedding }));
  install(folder, 'install', f);
  assert.equal(pick(), 'forward');
  layers[2].bias[1] = 9;
  fs.writeFileSync(f, JSON.stringify({ abi: ABI, layers, embedding }));
  install(folder, 'install', f);
  assert.equal(pick(), 'back');
  fs.writeFileSync(f, '{}');
  assert.throws(() => install(folder, 'install', f));
  assert.equal(pick(), 'back');
  install(folder, 'rollback');
  assert.equal(pick(), 'forward');
});

test('模拟无盾无箭、低血、撤退、危险地面各种组合均能选合法动作', () => {
  const s = sample();
  for (const goal of ['kill', 'xp', 'boss', 'defend', 'escape'])
    for (const hp of [4, 20])
      for (const d of [1, 3, 5, 10])
        for (const bits of Array.from({ length: 64 }, (_, i) => i)) {
          const safe = { forward: !!(bits & 1), back: !!(bits & 2), left: !!(bits & 4), right: !!(bits & 8) };
          const q = {
            ...s,
            goal,
            hp,
            safe,
            shield: !!(bits & 16),
            meal: false,
            foes: [{ ...s.foes[0], d, explosive: !!(bits & 32) }],
          };
          assert.ok(legal(q)[ACTIONS.indexOf(rule(q))], JSON.stringify({ goal, hp, d, bits }));
        }
});

test('拉弓时不重复开始，无威胁时确认满弓才发射', async () => {
  const { start, calls } = game('skeleton', 9);
  const f = start();
  await f.prepare();
  await f.apply(f.state(), 'shoot');
  await f.apply(f.state(), 'shoot');
  assert.equal(f.stats.shots, 0);
  f.startedUse -= 1200;
  await f.apply(f.state(), 'wait');
  assert.equal(f.stats.shots, 1);
  assert.deepEqual(calls, ['use', 'release']);
  f.close();
});

test('两种模式通过同一战斗环境，模型异常后本场只用规则', async () => {
  const { start } = game('zombie', 2);
  let n = 0;
  const f = start({
    mode: 'ml',
    actor: () => {
      n++;
      throw Error('bad policy');
    },
  });
  assert.equal(f.decide(f.state()).action, 'strike');
  assert.equal(f.decide(f.state()).action, 'strike');
  assert.equal(n, 1);
  assert.equal(f.mode, 'rule');
  assert.equal(f.stats.fallback, 'bad policy');
  f.close();
});

test('旧射箭技能在途中取消或有人进入射线时，不会直接松弦', async () => {
  for (const interrupt of ['abort', 'bystander', 'lost']) {
    const { bot, enemy, c, calls } = game('skeleton', 10);
    bot.lookAt = async () => {
      if (interrupt === 'abort') c.abort();
      if (interrupt === 'lost') delete bot.entities[enemy.id];
      if (interrupt === 'bystander') bot.entities[4] = { type: 'player', position: new Vec3(5, 64, 0.5) };
    };
    const result = shootAt({ bot, signal: c.signal }, enemy);
    if (interrupt === 'abort') await assert.rejects(result, { name: 'AbortError' });
    else assert.equal(await result, false);
    assert.deepEqual(calls, ['use', 'change', 'release']);
  }
});

test('自适应模式切换斧后移动不被默认剑覆盖，固定武器不可切换', async () => {
  const { start, bot } = game('zombie', 6);
  const f = start({ adaptive: true });
  await f.prepare();
  const original = f.state();
  assert.equal(original.held, 'sword');
  await f.apply(original, 'equip_axe');
  assert.equal(f.state().held, 'axe');
  assert.equal(f.state().delay, 1250);
  await f.apply(f.state(), 'left');
  assert.equal(bot.heldItem.name, 'stone_axe');
  f.close();
  const fixed = start({ weapon: 'sword' });
  await fixed.prepare();
  await fixed.apply(fixed.state(), 'equip_axe');
  assert.equal(bot.heldItem.name, 'iron_sword');
  fixed.close();
});

test('弩只有装好普通单箭且射线无人时才会发射', async () => {
  const { start, bot, items, calls } = game('skeleton', 9);
  const payload = { projectiles: [{ itemId: registry.itemsByName.arrow.id }] };
  items.push({ name: 'crossbow', componentMap: new Map([['charged_projectiles', { data: payload }]]) });
  const f = start({ adaptive: true });
  await f.prepare();
  await f.apply(f.state(), 'equip_crossbow');
  assert.equal(f.state().loaded, true);
  bot.entities[4] = { type: 'player', position: new Vec3(5, 64, 0.5) };
  await f.apply(f.state(), 'shoot');
  assert.equal(f.stats.shots, 0);
  delete bot.entities[4];
  payload.projectiles[0].itemId = registry.itemsByName.firework_rocket.id;
  await f.apply(f.state(), 'shoot');
  assert.equal(f.stats.shots, 0);
  payload.projectiles[0].itemId = registry.itemsByName.arrow.id;
  await f.apply(f.state(), 'shoot');
  assert.equal(f.stats.shots, 1);
  assert.deepEqual(calls, ['use', 'release']);
  f.close();
});

test('v3 战场观察保留玩家保护并区分补给，组合移动在关闭后释放', async () => {
  const {bot,items,start,controls}=game('zombie',10);
  bot.players={ guest:{gamemode:0} };
  bot.entities[8]={type:'player', username:'guest',position:new Vec3(5,64,5)};
  const session=start({modern:true,adaptive:true});
  const read=()=>observe(session.state());
  const val=(x,k)=>x[FEATURES.indexOf(k)];
  let x=read();
  assert.equal(x.length,601);
  assert.ok(x.every(Number.isFinite));
  assert.equal(val(x,'supply.count'),1/64);
  assert.equal(val(x,'player.0.present'),1);
  bot.players.guest.gamemode=3;
  items.splice(items.findIndex(i=>i.name==='bread'),1);
  items.push({name:'rotten_flesh',count:10});
  x=read();
  assert.equal(val(x,'supply.available'),0);
  assert.equal(val(x,'player.0.present'),0);
  items.push({name:'golden_apple',count:2});
  assert.equal(val(read(),'supply.gold'),2/8);
  assert.equal(session.state().meal,false);
  await session.apply(session.state(),'sprint_jump');
  assert.ok(controls.sprint && controls.forward && controls.jump);
  session.close();
  assert.ok(!controls.sprint && !controls.forward && !controls.jump);
});

test('v3 落地水必须有权限、足够落差和有效指向，关闭时取消监听', async () => {
  const {bot,items,start,calls}=game();
  items.push({name:'water_bucket',count:1});
  bot.entity.position.y=72;
  bot.entity.onGround=false;
  bot.entity.velocity.y=-0.45;
  const f=start({modern:true,adaptive:true,allowClutch:false});
  const can=()=>legal(f.state())[ACTIONS.indexOf('water_clutch')];
  assert.equal(can(),false);
  f.allowClutch=true;
  bot.game.dimension='the_nether';
  assert.equal(can(),false);
  bot.game.dimension='overworld';
  assert.ok(can());
  await f.apply(f.state(),'water_clutch');
  assert.equal(bot.listenerCount('physicsTick'),1);
  bot.entity.position.y=66;
  bot.blockAtCursor=()=>({face:1,position:new Vec3(0,63,0)});
  bot.emit('physicsTick');
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['use']);
  f.close();
  assert.equal(bot.listenerCount('physicsTick'),0);
});

test('监守者只在挑战场显式登记后才可攻击，玩家始终受到保护',async()=>{
  const {start,enemy,calls}=game('warden');
  const session=start({focus:null});
  try {
    assert.equal(isFightable(enemy),false);
    assert.equal(session.state().foes.length,0);
    session.arenaTargets=new WeakSet([enemy]);
    const state=session.state();
    assert.equal(state.foes[0].entity,enemy);
    await session.apply(state,'strike');
    assert.deepEqual(calls,['attack']);
    enemy.type='player';
    enemy.username='Viewer';
    assert.equal(session.state().foes.length,0);
  } finally { session.close(); }
});

test('游戏端按实际交战时长计时，准备时间与上一波不带入',()=>{
  const {start,bot,enemy}=game();
  const s=start({modern:true});
  try {
    delete bot.entities[enemy.id];
    assert.equal(s.state(0).waveSeconds,0);
    bot.entities[enemy.id]=enemy;
    assert.equal(s.state(10000).waveSeconds,0);
    assert.equal(observe(s.state(20000))[FEATURES.indexOf('time.wave')],0.5);
    s.beginWave(25000);
    assert.equal(s.state(25200).waveSeconds,0.2);
  } finally {s.close();}
});

test('射击取消后换回弓，不向瞄准期间闯入的玩家发射',async()=>{
  const {bot,start,items,calls}=game('skeleton',9);
  const bow=items.find(i=>i.name==='bow');
  bot.inventory.slots[36]=bot.heldItem=bow;
  bot.setQuickBarSlot=slot=>{
    calls.push('slot'+slot);
    bot.quickBarSlot=slot;
    bot.heldItem=bot.inventory.slots[36+slot];
  };
  const f=start({adaptive:true});
  await f.prepare();
  await f.apply(f.state(),'shoot');
  f.startedUse-=1300;
  bot.waitForTicks=async()=>{bot.entities[9]={type:'player',position:new Vec3(4,64,.5)};};
  await f.apply(f.state(),'wait');
  assert.equal(bot.heldItem,bow);
  assert.equal(f.stats.shots,0);
  assert.equal(f.ranged.cancelled.blocked,1);
  assert.deepEqual(calls,['use','slot1','release','slot0']);
  f.close();
});

test('单弓在三至五格可起手，多敌人、遮挡与来箭仍会拦截',()=>{
  const s=sample('skeleton');
  Object.assign(s,{held:'bow',kit:['bow'],bow:true,arrows:32,clearShot:true,hp:20});
  const foe=s.foes[0];
  Object.assign(foe,{d:4,visible:true});
  const can=()=>legal(s)[ACTIONS.indexOf('shoot')];
  assert(can());
  s.projectile=.3;
  assert(!can());
  s.projectile=null;
  s.foes.push({...foe});
  assert(!can());
  s.foes.pop();
  s.clearShot=false;
  assert(!can());
  s.clearShot=true;
  foe.d=2.9;
  assert(!can());
});

test('单远程敌人可持盾安全推进，遇险停步，近身攻击就绪时不无限举盾',async()=>{
  const {start,enemy,controls}=game('skeleton',7);
  const f=start({adaptive:true});
  await f.prepare();
  const s=f.state();
  await f.apply(s,'guard');
  assert.equal(controls.forward,true);
  await f.apply({...s,safe:{...s.safe,forward:false}},'guard');
  assert.equal(controls.forward,false);
  assert.equal(controls.left,true);
  await f.apply({...s,safe:{forward:false,left:false,right:false}},'guard');
  assert.equal(controls.left,false);
  assert(!controls.right);
  await f.apply({...s,goal:'escape'},'guard');
  assert.equal(controls.forward,false);
  enemy.position.x=2.9;
  const near={...f.state(),charge:1};
  assert(legal(near)[ACTIONS.indexOf('strike')]);
  assert(!legal(near)[ACTIONS.indexOf('guard')]);
  assert(legal({...near,projectile:.1})[ACTIONS.indexOf('guard')]);
  f.close();
});

test('松弦前一刻敌人冲进三格内，取消发射', async () => {
  const {bot, start, items, enemy} = game('skeleton', 8);
  bot.inventory.slots[36] = bot.heldItem = items.find(i => i.name === 'bow');
  const session = start({ adaptive:true });
  try {
    await session.prepare();
    await session.apply(session.state(), 'shoot');
    session.startedUse -= 1400;
    bot.waitForTicks = async () => { enemy.position.x = 2; };
    await session.apply(session.state(), 'wait');
    assert.equal(session.stats.shots, 0);
    assert.equal(session.ranged.cancelled.blocked, 1);
  } finally {
    session.close();
  }
});
