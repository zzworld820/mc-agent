import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { Vec3 } from 'vec3';

import { assertNodeSqliteVersion, openAgentDb } from '../src/v2/db.js';
import {
  describeHomesAndChests,
  importLegacyJsonToDb,
  listChestsByHome,
  listHomes,
  resolveWorldContext,
  setPrimaryHome,
  upsertHomeRecord,
} from '../src/v2/worldState.js';
import { createTaskTreeStore } from '../src/v2/taskTree.js';
import { createV2Coordinator, setActiveV2 } from '../src/v2/scheduler.js';
import {
  createFeedbackTicket,
  exportTicketsMarkdown,
  listFeedbackTickets,
  listSkillStats,
  recordSkillMetric,
} from '../src/v2/telemetry.js';
import { createTaskManager } from '../src/actions/taskManager.js';
import { createActionRegistry } from '../src/actions/index.js';
import { describeWorld } from '../src/chat/persona.js';
import { startWebServer } from '../src/web/server.js';
import { config } from '../src/config.js';
import { world } from './support/world.js';

test('v2 SQLite 底座与旧 JSON 幂等导入：不重复计数、保留双箱与在途迁移、同端口旧坐标自动隔离', () => {
  assert.ok(assertNodeSqliteVersion().major >= 22);
  assert.throws(() => assertNodeSqliteVersion('20.18.0'), /22\.13/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcagent-v2-'));
  try {
    const storageDir = path.join(tmpDir, 'storage');
    fs.mkdirSync(storageDir, { recursive: true });
    const homeObj = {
      name: '初级简易安全屋 (5x6)',
      blueprintId: 'shelter_basic',
      dimension: 'overworld',
      origin: { x: -38, y: 60, z: -18 },
      rotation: 0,
      doorPos: { x: -36, y: 60, z: -13 },
      insidePos: { x: -36, y: 60, z: -14 },
      outsidePos: { x: -36, y: 60, z: -12 },
      footprint: { width: 5, depth: 6, height: 4 },
      basement: { depth: 8, ready: true, layers: 3 },
    };
    fs.writeFileSync(path.join(tmpDir, 'home.json'), JSON.stringify({ 'default::overworld': homeObj }));

    const curStorageId = Buffer.from(JSON.stringify(['localhost', 25565, 'overworld', '-38,60,-18', 0])).toString('base64url');
    const oldStorageId = Buffer.from(JSON.stringify(['localhost', 25565, 'overworld', '-571,66,27', 0])).toString('base64url');
    fs.writeFileSync(path.join(storageDir, `${curStorageId}.json`), JSON.stringify({
      version: 1,
      stage: 2,
      next: 3,
      boxes: [
        {
          id: 'chest_001',
          category: 'mixed',
          location: 'ground',
          position: { x: -35, y: 60, z: -16 },
          positions: [{ x: -35, y: 60, z: -16 }, { x: -35, y: 60, z: -15 }],
          type: 'double_chest',
          capacity: 54,
          used: 5,
          items: { cobblestone: 204, oak_log: 46 },
          space: {},
          status: 'ok',
          updated_at: Date.now() - 5000,
        },
        {
          id: 'chest_002',
          category: 'ore',
          location: 'basement',
          position: { x: -35, y: 52, z: -16 },
          positions: [{ x: -35, y: 52, z: -16 }],
          type: 'chest',
          capacity: 27,
          used: 2,
          items: { coal: 32, raw_iron: 12 },
          space: {},
          status: 'ok',
          updated_at: Date.now() - 5000,
        },
      ],
      migration: { completed: false, pending: { coal: 10 }, in_transit: { coal: 4 } },
    }));
    fs.writeFileSync(path.join(storageDir, `${oldStorageId}.json`), JSON.stringify({
      version: 1,
      stage: 1,
      next: 2,
      boxes: [{
        id: 'chest_001', category: 'mixed', location: 'ground',
        position: { x: -571, y: 66, z: 27 }, positions: [{ x: -571, y: 66, z: 27 }],
        type: 'chest', capacity: 27, used: 1, items: { dirt: 99 }, space: {}, status: 'ok',
      }],
    }));
    fs.writeFileSync(path.join(tmpDir, 'mine.json'), JSON.stringify({
      base: 'localhost/25565/overworld/-38,60,-18/0/8',
      stage: 'excavating',
      index: 12,
      route: [{ pos: { x: -35, y: 52, z: -16 } }],
    }));

    const db = openAgentDb({ memory: true });
    const first = importLegacyJsonToDb(db, { dataDir: tmpDir, host: 'localhost', port: 25565 });
    const second = importLegacyJsonToDb(db, { dataDir: tmpDir, host: 'localhost', port: 25565 });
    assert.equal(first.homesImported, 1);
    assert.equal(first.migrationsPreserved, 1);
    assert.equal(first.mineImported, true);
    assert.equal(second.homesImported, 1);

    const curWorldId = 'localhost:25565::overworld';
    const homes = listHomes(db, curWorldId);
    assert.equal(homes.length, 1);
    assert.equal(homes[0].isPrimary, true);

    const chests = listChestsByHome(db, curWorldId, homes[0].id);
    assert.equal(chests.length, 2, '重复导入不得重复计数，且历史旧存档坐标箱子已隔离');
    assert.equal(chests.find((c) => c.chestCode === 'chest_001').positions.length, 2);
    assert.equal(chests.find((c) => c.chestCode === 'chest_001').items.cobblestone, 204);
    assert.equal(chests.find((c) => c.chestCode === 'chest_002').location, 'basement');

    // 验证多基地登记与主基地切换
    const outpost = upsertHomeRecord(db, curWorldId, {
      name: '矿场前哨',
      dimension: 'overworld',
      origin: { x: 100, y: 64, z: 100 },
      rotation: 0,
    });
    assert.equal(listHomes(db, curWorldId).length, 2);
    setPrimaryHome(db, curWorldId, outpost.id);
    assert.equal(listHomes(db, curWorldId)[0].id, outpost.id);
    assert.equal(listHomes(db, curWorldId)[0].isPrimary, true);

    // 验证地上/地下分箱上下文透传
    const mockBot = { game: { dimension: 'overworld' }, blockAt: () => ({ name: 'air' }) };
    const summary = describeHomesAndChests(mockBot, { db, worldId: curWorldId, home: homeObj });
    assert.match(summary, /地上1箱.*chest_001/);
    assert.match(summary, /地下室1箱.*chest_002/);
    assert.match(summary, /cobblestone x?204|cobblestonex204/);

    // 原 JSON 文件必须保持完好
    assert.equal(fs.existsSync(path.join(tmpDir, 'home.json')), true);
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2 树形任务队列：最大深度 4、等待期跨树切换、级联取消、轻量资源预留与可验证目标', () => {
  const db = openAgentDb({ memory: true });
  const tree = createTaskTreeStore(db);
  const worldId = 'localhost:25565::overworld';
  const now = 1_700_000_000_000;

  // 1) 构建 4 层树，第 5 层必须拒绝
  const t1 = tree.addTask({ worldId, title: '做一套铁装备并穿上', priority: 2, now });
  const t2 = tree.addTask({ worldId, parentId: t1.id, title: '挖铁并烧铁', priority: 2, now });
  const t3 = tree.addTask({ worldId, parentId: t2.id, title: '补石镐和梯子', priority: 2, now });
  const t4 = tree.addTask({ worldId, parentId: t3.id, title: '砍树拿原木', priority: 2, now });
  assert.throws(() => tree.addTask({ worldId, parentId: t4.id, title: '第5层超限', now }), /深度超过上限/);

  // 深度优先应先选中最深叶子 t4
  assert.equal(tree.pickNextRunnableLeaf(worldId, now).leaf.id, t4.id);

  // 2) t4/t3 完成后，t2 投炉进入 waiting(80s) 并预留 8 个圆石底线；此时新建顶层任务 t5（砍树囤木）应立即接棒执行！
  tree.transitionTask(t4.id, { status: 'done', now });
  tree.transitionTask(t3.id, { status: 'done', now });
  tree.applyIntentUpdate(t2.id, { waitSeconds: 80, reservation: { cobblestone: 8 }, now });
  const t5 = tree.addTask({ worldId, title: '顺手砍 3 棵云杉树', priority: 3, now });

  // t2 还在倒计时期间 → 自动跨树切换到 t5
  const pickDuringWait = tree.pickNextRunnableLeaf(worldId, now + 10_000);
  assert.equal(pickDuringWait.leaf.id, t5.id);

  // 挂起树 t1 分支预留了 8 个圆石，仓库只有 10 个圆石时，t5 申请取 5 个必须被底线保护拒绝，取 2 个允许
  const conflict = tree.checkWithdrawalAgainstFloor(worldId, {
    excludeRootId: t5.id,
    storageItems: { cobblestone: 10 },
    requestedItems: { cobblestone: 5 },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflicts[0].availableAfterReserve, 2);
  const okTake = tree.checkWithdrawalAgainstFloor(worldId, {
    excludeRootId: t5.id,
    storageItems: { cobblestone: 10 },
    requestedItems: { cobblestone: 2 },
  });
  assert.equal(okTake.ok, true);

  // 熔炉占用锁：t2 占炉后，t5 拒绝访问；释放后放行
  tree.lockFurnace(worldId, { pos: { x: -37, y: 60, z: -14 }, taskId: t2.id, output: 'iron_ingot', count: 8, wakeAt: now + 80_000, now });
  assert.equal(tree.checkFurnaceAccess(worldId, { x: -37, y: 60, z: -14 }, t5.id).allowed, false);
  assert.equal(tree.checkFurnaceAccess(worldId, { x: -37, y: 60, z: -14 }, t2.id).allowed, true);

  // 80s 到点后，t2 派生为 ready，优先级立刻压过 t5 抢回执行权！
  const pickAfterDue = tree.pickNextRunnableLeaf(worldId, now + 85_000);
  assert.equal(pickAfterDue.leaf.id, t2.id);
  assert.equal(pickAfterDue.leaf.isReady, true);

  // 3) 可验证完成条件：区分 ensure_stock 与 mine_and_store 净新增入库
  const tCoal = tree.addTask({
    worldId,
    title: '新采 64 煤并入库',
    goalSpec: { type: 'mine_and_store', item: 'coal', target: 64 },
    now,
  });
  tree.recordVerifiedDeposit(tCoal.id, { minedDelta: 28, depositedDelta: 23, now });
  const verifyMid = tree.verifyGoal(tree.getTask(tCoal.id), { storageCounts: { coal: 200 } });
  assert.equal(verifyMid.passed, false);
  assert.equal(verifyMid.remaining, 41);
  assert.equal(verifyMid.remainingToMine, 36);

  // 4) 级联取消父任务 t1 自动关闭 t2 且释放底线预留
  const closed = tree.cascadeClose(t1.id, { status: 'cancelled', reason: '玩家改主意', now });
  assert.ok(closed.includes(t1.id) && closed.includes(t2.id));
  assert.deepEqual(tree.getReservedItemTotals(worldId), {});

  // 5) 根任务预算检查（连续 4 次无进展 / 40 次 LLM 调用）
  for (let i = 0; i < 4; i++) tree.recordExecutionOutcome(t5.id, { ok: false, progressed: false, reason: 'NO_SAFE_PATH', now });
  const budget = tree.checkBudget(t5.id, now);
  assert.equal(budget.exceeded, true);

  db.close();
});

test('v2 统一调度器：run_id 防过期回调、enqueue 排队、P0 急停仅提醒熔炉与重启 recovering / 换档检测', async () => {
  // 1) taskManager enqueue 排队 + run_id 过期回调拦截
  const tm = createTaskManager();
  const finishes = [];
  tm.onFinish((ev) => finishes.push(ev.task.label));

  let resolveFirst;
  tm.start({ skill: 'chop_tree', label: '任务1', mode: 'enqueue' }, () => new Promise((r) => { resolveFirst = r; }));
  const queued = tm.start({ skill: 'go_home', label: '任务2', mode: 'enqueue' }, async () => '回家成功');
  assert.equal(queued.queued, true);
  assert.equal(tm.queueLength, 1);

  await new Promise((r) => setImmediate(r));
  resolveFirst('砍完');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(finishes, ['任务1', '任务2']);

  // 2) 取消后迟到 resolve 的旧任务绝不触发 onFinish
  let lateResolve;
  const staleFinishes = [];
  const tm2 = createTaskManager();
  tm2.onFinish((ev) => staleFinishes.push(ev.task.id));
  tm2.start({ skill: 'mine_resource', label: '旧任务' }, () => new Promise((r) => { lateResolve = r; }));
  await new Promise((r) => setImmediate(r));
  tm2.cancel('手动取消');
  lateResolve('迟到成功');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(staleFinishes.length, 0);

  // 3) P0 急停：暂停活动树、熔炉锁变 reminder_only=1，到点只发提醒不自动唤醒
  const db = openAgentDb({ memory: true });
  const v2 = createV2Coordinator({ db, taskManager: tm });
  const now = Date.now();
  const root = v2.tree.addTask({ worldId: v2.worldId, title: '做铁装备', now });
  v2.activeTaskNodeId = root.id;
  v2.tree.transitionTask(root.id, { status: 'running', phase: 'executing', now });
  v2.tree.lockFurnace(v2.worldId, {
    pos: { x: -37, y: 60, z: -14 },
    taskId: root.id,
    owner: 'zz',
    output: 'iron_ingot',
    count: 16,
    wakeAt: now + 5000,
    now,
  });

  const wakes = [];
  const reminders = [];
  v2.onWake((e) => wakes.push(e));
  v2.onReminder((e) => reminders.push(e));

  v2.emergencyStop('玩家喊停');
  assert.equal(v2.emergencyPaused, true);
  assert.equal(v2.tree.getTask(root.id).status, 'paused');

  v2.tickTimers(now + 6000);
  assert.equal(wakes.length, 0, '急停期间到期熔炉绝不自动跑去收');
  assert.equal(reminders.length, 1, '急停期间到期熔炉应发出轻量提醒');
  assert.match(reminders[0].message, /iron_ingot/);

  // 4) 重启恢复（recovering → pending）与疑似换档检测
  const crashTask = v2.tree.addTask({ worldId: v2.worldId, title: '重启前中断任务', now });
  v2.tree.transitionTask(crashTask.id, { status: 'running', phase: 'executing', now });
  const { bot, home, set } = world();
  upsertHomeRecord(db, v2.worldId, home);
  const recOk = v2.attachBot(bot);
  assert.equal(recOk.suspectedArchiveMismatch, false);
  assert.ok(recOk.recoveredNodes.includes(crashTask.id));
  assert.equal(v2.tree.getTask(crashTask.id).status, 'pending');
  assert.ok(v2.tree.getTask(crashTask.id).meta?.recoveredAt);

  // 模拟换了存档：原基地门/墙/顶/地基全是空气 → 检出疑似换档并暂停所有活跃任务
  const o = home.origin;
  for (let x = o.x - 1; x <= o.x + 6; x++) {
    for (let z = o.z - 1; z <= o.z + 6; z++) {
      for (let y = o.y - 1; y <= o.y + 4; y++) {
        set(new Vec3(x, y, z), 'air');
      }
    }
  }
  const mismatch = resolveWorldContext(db, bot, { home });
  assert.equal(mismatch.suspectedArchiveMismatch, true);
  assert.equal(mismatch.confidence, 'mismatch');

  db.close();
});

test('v2 双层复盘本、现场绑定确认二次核验、1500字上下文上限与 Web /v2 全景接口', async (t) => {
  const db = openAgentDb({ memory: true });
  const actions = createActionRegistry({ allowDig: true, allowSkills: true, allowCombat: true, db, autoImportLegacy: false });
  const { bot, home, set } = world();
  bot.loadPlugin = () => {};
  bot._client = new EventEmitter();
  bot.on = () => {};
  bot.once = () => {};
  bot.removeListener = () => {};
  bot.pathfinder.setMovements = () => {};
  bot.registry.entitiesByName ??= { player: { metadataKeys: ['flags', 'air_supply'] } };
  setActiveV2(actions.v2);
  actions.attach(bot);
  actions.v2.syncHome(home);

  // 1) 同参数连续失败 3 次自动触发零 Token loop_stuck 告警单，且同类工单合并计数
  for (let i = 0; i < 3; i++) {
    recordSkillMetric(db, {
      worldId: actions.v2.worldId,
      skill: 'mine_resource',
      args: { resource: 'raw_iron', box_id: '-20,42,-12:-19,43,-10' },
      status: 'failed',
      reason: 'NO_SAFE_PATH',
      durationMs: 120,
    });
  }
  const stats = listSkillStats(db, actions.v2.worldId);
  assert.equal(stats[0].skill, 'mine_resource');
  assert.equal(stats[0].repeatAlertCount, 1);

  const ticketsBefore = listFeedbackTickets(db, actions.v2.worldId);
  assert.equal(ticketsBefore.length, 1);
  assert.equal(ticketsBefore[0].category, 'loop_stuck');

  // 重复提交相同 Skill 复盘应合并 occurrences 而不是刷两条
  createFeedbackTicket(db, { worldId: actions.v2.worldId, type: 'skill_review', skill: 'smart_craft', rating: 2, category: 'bad_design', summary: '低耐久石镐 count=1 不新做', reason: 'count 是总数' });
  const merged = createFeedbackTicket(db, { worldId: actions.v2.worldId, type: 'skill_review', skill: 'smart_craft', rating: 2, category: 'bad_design', summary: '低耐久石镐 count=1 不新做', reason: 'count 是总数' });
  assert.equal(merged.occurrences, 2);

  // 2) 现场绑定确认单：若现场方块在批准前发生变化，必须拒绝执行（BLOCK_CHANGED）
  const blockPos = new Vec3(home.outsidePos.x, home.outsidePos.y, home.outsidePos.z);
  set(blockPos, 'cobblestone');
  const askRes = await actions.runDetailed('ask_user_confirmation', {
    question: '门口有圆石挡路，要不要敲开？',
    risk_level: 'medium',
    pos: { x: blockPos.x, y: blockPos.y, z: blockPos.z },
    block_name: 'cobblestone',
  }, { player: 'zz' });
  assert.equal(askRes.status, 'success');
  const confId = askRes.data.confirmation.id;

  // 方块被玩家提前挖走了 → 此时再批准必须报 BLOCK_CHANGED 拒绝误拆
  set(blockPos, 'air');
  const staleApprove = await actions.runDetailed('resolve_confirmation', {
    confirmation_id: confId,
    approved: true,
    reply: '敲掉吧',
  }, { player: 'zz' });
  assert.equal(staleApprove.status, 'failed');
  assert.equal(staleApprove.reason, 'BLOCK_CHANGED');

  // 3) describeWorld 严格遵守 <= 1500 字预算
  for (let i = 0; i < 15; i++) {
    actions.v2.tree.addTask({ worldId: actions.v2.worldId, title: `测试长任务标题编号${i}_${'很长的描述'.repeat(8)}` });
  }
  const promptText = describeWorld(bot, '采矿中');
  assert.ok(promptText.length <= 1500, `describeWorld 超出 1500 字上限（实际 ${promptText.length}）`);

  // 4) Web /v2 页面与全部 API 端到端验证
  const noop = () => () => {};
  let handler;
  t.mock.method(http, 'createServer', (fn) => {
    handler = fn;
    return { listen() {}, on() {}, close() {} };
  });
  const server = startWebServer({
    config,
    actions,
    chat: { onFeed: noop, isThinking: () => false, getHistory: () => [] },
    botHandle: { getBot: () => bot, getStatus: () => ({ connected: true }), onStatusChange: noop },
  });
  t.after(() => server.stop());

  async function req(url, body) {
    const r = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { method: body ? 'POST' : 'GET', url, headers: {} });
    let out;
    await handler(r, {
      setHeader() {},
      writeHead() {},
      end(text) {
        out = (text.startsWith('<') || text.startsWith('#')) ? text : JSON.parse(text);
      },
    });
    return out;
  }

  const page = await req('/v2');
  assert.match(page, /McAgent v2 全景控制台/);
  // 验证 /v2 页面内联 JS 零语法错误
  new Function(page.split('<script>')[1].split('</script>')[0]);

  const overview = await req('/api/v2/overview');
  assert.equal(overview.available, true);
  assert.ok(overview.skillStats.length >= 1);
  assert.ok(overview.tickets.length >= 2);

  const created = await req('/api/v2/tasks', { title: 'Web 创建的测试任务', waitSeconds: 45 });
  assert.equal(created.ok, true);
  assert.equal(created.task.status, 'waiting');

  const md = await req('/api/v2/tickets/export');
  assert.match(md, /客观技能统计/);
  assert.match(md, /mine_resource/);
  assert.match(exportTicketsMarkdown(db, actions.v2.worldId), /smart_craft/);

  db.close();
});
