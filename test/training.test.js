import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Registry from 'prismarine-registry';
import { Arena, allowed } from '../training/arena.mjs';
import { loadout, courses } from '../training/loadout.mjs';
import { arenaSSH, serverProperties, station } from '../training/fabric.mjs';
import { ACTIONS, FEATURES, LEGACY_ABI, observe, rule } from '../src/combat/tactics.js';
import { loadActor } from '../src/combat/model.js';

const legal = (a, action) => allowed(a.state)[ACTIONS.indexOf(action)];
const registry = Registry('1.21.11');

test('单武器课限制可用装备，全部等级对应真实物品，动作及观测向量完整', () => {
  for (const course of courses) {
    for (let level = 0; level < 5; level++) {
      const gear = loadout(course, 'zombie', level, 1);
      for (const item of gear.items) assert.ok(item === 'fist' || registry.itemsByName[item], item);
      const a = new Arena();
      a.reset({ course, level, seed: 1, scenario: 'zombie' });
      assert.equal(observe(a.state).length, FEATURES.length);
      if (course !== 'arsenal') {
        assert.equal(a.state.held, course);
        assert.equal(ACTIONS.some((k) => k.startsWith('equip_') && legal(a, k)), false);
      }
      for (let i = 0; i < 450; i++) {
        const action = rule(a.state);
        assert.ok(legal(a, action), course + ' ' + action);
        const r = a.step(action);
        if (r.terminated || r.truncated) break;
        assert.ok(i < 449);
      }
    }
  }
  for (const bad of ['diamond_sword', 'axe\nstop', 'unknown']) {
    assert.throws(() => loadout(bad, 'zombie'));
  }
  assert.throws(() => loadout('bow', 'zombie', 5));
});

test('多武器同场切换实际改变动作掩码、冷却、弹药，弩装填后仍须发射', () => {
  const a = new Arena();
  a.reset({ scenario: 'zombie', course: 'arsenal', level: 1, seed: 2 });
  const enemy = a.enemies[0];
  Object.assign(enemy, { x: 11, z: 10 });
  a.state = a.view(a.me, a.enemies);
  assert.equal(a.state.held, 'bow');
  assert.ok(legal(a, 'equip_crossbow'));
  a.step('equip_crossbow');
  assert.ok(!legal(a, 'equip_crossbow'));
  assert.ok(legal(a, 'shoot'));
  a.step('shoot');
  for (let i = 0; i < 7; i++) a.step('wait');
  assert.equal(a.me.arrows, 0);
  assert.ok(a.state.loaded);
  assert.ok(legal(a, 'shoot'));
  a.step('shoot');
  assert.equal(a.state.loaded, false);
  assert.ok(!legal(a, 'shoot'));
  assert.ok(!legal(a, 'equip_bow'));
  assert.ok(legal(a, 'equip_axe'));
  const r = a.step('equip_axe');
  assert.equal(a.state.held, 'axe');
  assert.equal(a.state.delay, 1250);
  assert.ok(a.state.charge < 1);
  assert.equal(r.info.switches, 2);
});

test('连续波次保留自身血量和消耗品，末波前不统计获胜', () => {
  const a = new Arena();
  a.reset({ course: 'sword', seed: 12, scenario: 'zombie', level: 4 });
  a.me.hp = 13;
  a.me.meals = 1;
  for (let wave = 1; wave <= 3; wave++) {
    a.enemies[0].hp = 0;
    const r = a.step('wait');
    assert.equal(r.info.success, wave === 3);
    assert.equal(r.info.hp, 13);
    assert.equal(a.me.meals, 1);
    assert.equal(r.info.wave, Math.min(3, wave + 1));
  }
});

test('四个 Fabric 场地名字独立，清场半径不重叠，拒绝越界', () => {
  assert.match(serverProperties(4), /max-players=8/);
  assert.match(serverProperties(4), /server-ip=127\.0\.0\.1/);
  assert.match(serverProperties(4), /gamemode=spectator\nforce-gamemode=true/);
  assert.throws(() => serverProperties(1, '0.0.0.0'));
  const stations = Array.from({length:4}, (_, i) => station(i));
  assert.equal(new Set(stations.map(s => s.username)).size, 4);
  for (let i = 1; i < 4; i++) assert.ok(stations[i].x - stations[i-1].x > 96);
  for (const n of [0, 2.5, 5]) assert.throws(() => serverProperties(n));
});

test('远程训练场 SSH 命令仅允许白名单别名和路径并启用端口转发', () => {
  const args = arenaSSH('n100', 'mcagent', 2);
  assert.ok(args.includes('-oBatchMode=yes'));
  assert.ok(args.includes('-oStrictHostKeyChecking=yes'));
  assert.ok(args.includes('127.0.0.1:25576:127.0.0.1:25576'));
  assert.equal(args.at(-2), 'n100');
  assert.equal(args.at(-1), 'cd mcagent && exec python3 -u training/arena_host.py 2');
  const wild = arenaSSH('n100', '/srv/mcagent', 1, 99);
  assert.equal(wild.at(-1), 'cd /srv/mcagent && exec python3 -u training/arena_host.py 1 99');
  for (const bad of [
    ['-oProxyCommand=id', 'mcagent', 1],
    ['n100', '../etc', 1],
    ['n100', 'mcagent;rm -rf /', 1],
    ['n100', 'mcagent', 2, 99],
  ]) assert.throws(() => arenaSSH(...bad));
});

test('旧 ABI 只读原特征且不会预测新动作', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(),'mg-v1-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const dims = [102,64,64,9];
  const layers = dims.slice(1).map((n, i)=>({weight:Array(n*dims[i]).fill(0),bias:Array(n).fill(0)}));
  layers[2].bias[8] = 4;
  const file = path.join(folder,'old.json');
  fs.writeFileSync(file,JSON.stringify({abi:LEGACY_ABI,layers}));
  const actor = loadActor(file);
  assert.equal(actor.version, 1);
  assert.equal(actor(FEATURES.map(()=>1),ACTIONS.map(()=>true)),'wait');
});

test('观战地址仅绑定本机内网，排除容器网卡并允许手动指定', async () => {
  const { endpoint } = await import('../training/endpoint.mjs');
  const devices = {docker0:[{address:'172.17.0.1'}],eth0:[{address:'192.168.1.25'}],eth1:[{address:'10.0.0.2'}]};
  assert.deepEqual(endpoint(undefined, devices), {host:'192.168.1.25',port:25576,spectatorSlots:4});
  assert.equal(endpoint('10.0.0.2',devices).host,'10.0.0.2');
  assert.equal(endpoint(undefined,{}).host,'127.0.0.1');
  assert.throws(()=>endpoint('192.168.1.26', devices));
});

test('v4 输入和嵌入尺寸固定，半砖、低顶、深坑与未加载列分别编码', async () => {
  const {column, code, cells} = await import('../src/combat/terrain.js');
  const {ABI} = await import('../src/combat/tactics.js');
  assert.equal(ABI.features.length,601);
  assert.equal(new Set(ABI.features).size,601);
  assert.equal(ABI.actions.length,32);
  assert.equal(cells.length,29);
  const air={name:'air',boundingBox:'empty',shapes:[]};
  const stone={name:'stone',boundingBox:'block',shapes:[[0,0,0,1,1,1]]};
  const slab={name:'stone_slab',boundingBox:'block',shapes:[[0,0,0,1,0.5,1]]};
  const read=blocks=>column(y=>blocks[y] ?? air,64);
  assert.equal(read({64:slab})[0],code('slab'));
  assert.equal(read({64:slab})[3]*12,0.5);
  assert.equal(read({63:slab})[3]*12,-0.5);
  assert.equal(read({63:stone,66:stone})[4]*4,2);
  assert.equal(read({61:stone,62:{name:'water',shapes:[]}})[1],code('water'));
  assert.equal(read({})[0],code('void'));
  assert.equal(column(()=>null,64)[0],code('unknown'));
});

test('v3 地形和落地水模拟可以独立复现，跳跃经历上升和落地', () => {
  const arena=new Arena();
  arena.reset({seed:541,scenario:'terrain',course:'sword'});
  assert.equal(arena.state.terrain.length,232);
  assert.ok(legal(arena,'jump'));
  arena.step('jump');
  assert.ok(arena.state.motion.up>0);
  assert.ok(!legal(arena,'jump'));
  for (let i=0;i<4;i++) arena.step('wait');
  assert.equal(arena.state.motion.ground,true);
  for (const save of [false,true]) {
    arena.reset({seed:22,scenario:'clutch'});
    assert.ok(legal(arena,'water_clutch'));
    let row=arena.step(save?'water_clutch':'wait');
    for(let i=0;i<32 && !row.terminated;i++) row=arena.step('wait');
    assert.ok(row.terminated);
    assert.equal(row.info.success,save);
    assert.equal(row.info.hp>0,save);
  }
});

test('v2 JSON 仍可读取，v3 新动作不会改变旧权重的决策', async t=>{
  const {V2_ABI}=await import('../src/combat/tactics.js');
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'mg-v2-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const dims=[125,64,64,19];
  const layers=dims.slice(1).map((n,i)=>({weight:Array(n*dims[i]).fill(0),bias:Array(n).fill(0)}));
  layers[2].bias[10]=1;
  const file=path.join(folder,'model.json');
  fs.writeFileSync(file,JSON.stringify({abi:V2_ABI,layers}));
  assert.equal(loadActor(file)(FEATURES.map(()=>0),ACTIONS.map(()=>true)),'equip_axe');
});

test('每波计时从零开始，换目标不重置，清掉本波后用旧计时结算', async () => {
  const { rewardFor } = await import('../training/arena.mjs');
  const timer = FEATURES.indexOf('time.wave');
  const a = new Arena();
  a.reset({seed:7,scenario:'zombie',course:'sword',level:4});
  assert.equal(observe(a.state)[timer],0);
  a.step('wait');
  assert.equal(a.state.waveSeconds,0.2);
  assert.ok(observe(a.state)[timer] > 0);
  assert.equal(observe({...a.state,waveSeconds:10})[timer],0.5);
  a.enemies[0].hp=0;
  const result=a.step('wait');
  assert.equal(a.wave,2);
  assert.equal(observe(a.state)[timer],0);
  const expected=rewardFor({success:false,failure:false,escape:false,lost:0,dealt:0,fired:0,
    cleared:true,waveSeconds:0.4});
  assert.equal(result.reward,expected);
  a.reset({seed:8,scenario:'pack'});
  a.step('wait');
  a.state.foes[0].entity.hp=0;
  a.step('wait');
  assert.equal(a.state.waveSeconds,0.4);
  a.reset({seed:9,scenario:'zombie'});
  assert.equal(a.state.waveSeconds,0);
});

test('仅成功清怪时奖励速度，扣血代价、撤离和失败不随速度变化', async () => {
  const { rewardFor } = await import('../training/arena.mjs');
  const score=(waveSeconds,overrides={})=>rewardFor({success:true,failure:false,escape:false,
    lost:0,dealt:0,fired:0,progress:0,waveSeconds,...overrides});
  assert.ok(score(5)>score(20));
  assert.ok(score(5,{lost:1})<score(20));
  for (const opts of [{escape:true},{success:false},{success:false,failure:true,cleared:true}])
    assert.equal(score(5,opts),score(20,opts));
});

test('V3 模型跳过新计时字段，地形嵌入保持原位', async t=>{
  const { ABI,V3_ABI }=await import('../src/combat/tactics.js');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mg-v3-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'v3.json');
  const dims=[861,128,128,32];
  const layers=dims.slice(1).map((n,i)=>({bias:Array(n).fill(0),weight:Array(n*dims[i]).fill(0)}));
  const embedding=Array(V3_ABI.blocks.length*4).fill(0);
  embedding[4]=1;
  layers[0].weight[V3_ABI.grid.offset]=1;
  layers[1].weight[0]=1;
  layers[2].weight[128]=1;
  fs.writeFileSync(file,JSON.stringify({abi:V3_ABI,layers,embedding}));
  const actor=loadActor(file);
  const x=FEATURES.map(()=>0), mask=ACTIONS.map(()=>true);
  x[FEATURES.indexOf('time.wave')]=0.123;
  x[ABI.grid.offset]=1/64;
  assert.equal(actor(x,mask),'back');
  x[ABI.grid.offset]=0;
  assert.equal(actor(x,mask),'forward');
});

test('V5 模拟与实战共用分级敌人，三波车轮战保留上一波的生命和物资', async () => {
  const { formations }=await import('../training/encounters.mjs');
  const { planRound }=await import('../training/fabric.mjs');
  const a=new Arena();
  for(const scenario of Object.keys(formations)) {
    for(let seed=0;seed<3;seed++){
      a.reset({course:'sword',scenario,level:3,seed});
      assert.deepEqual(a.enemies.map(e=>e.name),planRound(scenario,seed).map(e=>e.name));
      assert.ok(a.enemies.every(e=>registry.entitiesByName[e.name]));
      assert.equal(observe(a.state).length,601);
    }
  }
  a.me.hp=14;
  a.me.gold=2;
  for(let wave=1;wave<=3;wave++) {
    assert.deepEqual(a.enemies.map(e=>e.name),planRound('siege',2,wave).map(e=>e.name));
    for(const e of a.enemies)e.hp=0;
    const r=a.step('wait');
    assert.equal(r.info.success,wave===3);
    assert.equal(a.me.hp,14);
    assert.equal(a.me.gold,2);
  }
});

test('随机世界只删除本进程拥有的临时目录，保留存档和标记不匹配的现场',async t=>{
  const { createWorld,invasion }=await import('../training/wilderness.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mg-wild-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  assert.throws(()=>createWorld(root));
  fs.writeFileSync(path.join(root,'.mg-arena'),'');
  fs.mkdirSync(path.join(root,'ordinary-world'));
  const first=createWorld(root),other=createWorld(root);
  first.dispose();
  assert.ok(!fs.existsSync(path.join(root,first.name)));
  fs.writeFileSync(path.join(root,other.name,'.mg-owner'),'tampered');
  assert.throws(()=>other.dispose());
  assert.ok(fs.existsSync(path.join(root,'ordinary-world')));
  assert.equal(invasion(1,1).length,1);
  assert.ok(['warden','evoker','ravager'].includes(invasion(2,10)[0].name));
  assert.deepEqual(invasion(1,20),invasion(1,20));
});

test('实战徒手课有口粮时也保持主手为空，食物放入背包', async () => {
  const { provisionCommands } = await import('../training/fabric.mjs');
  const { loadout } = await import('../training/loadout.mjs');
  const gear = loadout('fist', 'escape', 0, 6);
  assert.deepEqual(gear.items, ['fist']);
  assert.deepEqual(provisionCommands('MGTrainer1', gear), [
    'item replace entity MGTrainer1 inventory.0 with minecraft:bread 3',
    'item replace entity MGTrainer1 inventory.1 with minecraft:golden_apple 1',
  ]);
  assert.deepEqual(provisionCommands('MGTrainer', loadout('fist', 'escape', 0, 0)), []);
});

test('随机世界只计当局 MG 的服务端击杀，关闭后不再计分', async () => {
  const { EventEmitter } = await import('node:events');
  const { trackKills } = await import('../training/wilderness.mjs');
  const client = new EventEmitter(), scores = [];
  const close = trackKills(client, 'MGTrainer', n => scores.push(n));
  const emit = (overrides) => client.emit('scoreboard_score', {
    itemName: 'MGTrainer', scoreName: 'mg_wild', value: 1, ...overrides,
  });
  emit({ itemName: 'Spectator' });
  emit({ scoreName: 'other' });
  emit({ value: -1 });
  emit({});
  close();
  emit({ value: 2 });
  assert.deepEqual(scores, [1]);
});

test('训练服骷髅每波显式配弓，超时惩罚介于普通步和死亡之间',async()=>{
  const {summonWave}=await import('../training/fabric.mjs');
  const [s,z]=summonWave([{name:'skeleton',x:1,z:2},{name:'zombie',x:3,z:4}],160);
  assert.match(s,/skeleton 161 100 2 .*mainhand:.*minecraft:bow/);
  assert(!z.includes('equipment'));
  const {rewardFor}=await import('../training/arena.mjs');
  const base={lost:0,dealt:0,fired:0};
  assert(rewardFor({...base,failure:true})<rewardFor({...base,timeout:true}));
  assert(rewardFor({...base,timeout:true})<rewardFor(base));
});

test('实战与模拟在最后一步仍未完成任务时只扣一次超时分', async () => {
  const { FabricArena } = await import('../training/fabric.mjs');
  const fabric = new FabricArena({ commands() {} });
  const enemy = { name: 'skeleton', isValid: true, health: 20 };
  Object.assign(fabric, {
    bot: { registry }, elapsed: 148, wave: 1, waves: 1, targets: [enemy],
    damage: new Map([[enemy, 20]]), ranged: {},
    state: { foes: [{ entity: enemy, d: 8 }], hp: 20, arrows: 0 },
    session: { stats: { shots: 0 }, goal: 'kill', dead: new Set(), close() {} },
    async play() { this.elapsed++; return this.state; },
  });
  const sim = new Arena();
  sim.reset({ scenario:'skeleton', course:'sword', seed:3 });
  sim.elapsed = 148;
  sim.enemies[0].cd = 5;
  sim.me.hp = 20;
  for (const arena of [fabric, sim]) {
    const prev = await arena.step('wait');
    const last = await arena.step('wait');
    assert.equal(prev.truncated, false);
    assert.equal(last.truncated, true);
    assert.equal(last.reward, prev.reward - 4);
  }
});
