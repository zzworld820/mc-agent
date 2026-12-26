// v2 统一调度协调器：
// - 维护唯一世界上下文（world_id + 存档指纹校验）、run_id 防过期回调、P0/P1 安全抢占与玩家急停语义；
// - 驱动 1 秒持久化定时器（熔炉/等待任务到期唤醒或急停态仅发提醒）；
// - 断线重连/重启恢复（recovering 核对现场，绝不盲目重放）；
// - 汇总 Web 面板与上下文所需的全量实时快照。
import { createLogger } from '../logger.js';
import { getDefaultDb } from './db.js';
import {
  clearUnreachableBoxesDb,
  computeWorldId,
  describeHomesAndChests,
  getPrimaryHome,
  getStorageMeta,
  importLegacyJsonToDb,
  isUnreachableBoxDb,
  listChestsByHome,
  listHomes,
  markUnreachableBoxDb,
  resolveWorldContext,
  setPrimaryHome,
  switchWorldArchive,
  syncStorageBookToDb,
  upsertHomeRecord,
} from './worldState.js';
import { createTaskTreeStore, TERMINAL_STATUSES } from './taskTree.js';
import {
  describeEstateForPrompt,
  listBuildings,
  listDueFarms,
  listFarms,
  markFarmInspectionState,
} from './estateState.js';
import {
  DEFAULT_INSPECT_INTERVAL_MS,
  evaluateHarvestPolicy,
  inspectLiveFarm,
} from '../autonomy/farm/manager.js';
import {
  createConfirmation,
  createFeedbackTicket,
  exportTicketsMarkdown,
  listFeedbackTickets,
  listPendingConfirmations,
  listSkillStats,
  recordSkillMetric,
  resolveFeedbackTicket,
  verifyAndResolveConfirmation,
} from './telemetry.js';
import { inspectHomeStatus, loadHome } from '../autonomy/homeStore.js';

const log = createLogger('v2');

export const PRIORITY = {
  P0_EMERGENCY: 0,
  P1_SAFETY: 1,
  P2_PLAYER: 2,
  P3_PRODUCTION: 3,
  P4_IDLE: 4,
};

export function createV2Coordinator({ db = null, taskManager = null, autoImportLegacy = false } = {}) {
  const conn = db ?? getDefaultDb();
  const tree = createTaskTreeStore(conn);

  let bot = null;
  let worldContext = {
    worldId: computeWorldId(),
    serverKey: 'localhost:25565',
    dimension: 'overworld',
    home: null,
    status: null,
    confidence: 'cached',
    suspectedArchiveMismatch: false,
    mismatchReason: null,
  };

  let activeTaskNodeId = null;
  let currentRunId = 0;
  let activePhysicalRunId = null;
  let emergencyPaused = false;
  let timerHandle = null;

  const wakeListeners = new Set();
  const reminderListeners = new Set();
  const changeListeners = new Set();
  const notifiedReminders = new Set();

  if (autoImportLegacy) {
    try {
      const r = importLegacyJsonToDb(conn);
      if (r.homesImported || r.chestsImported) {
        log.info(`已幂等导入旧账本：基地 ${r.homesImported}，箱子 ${r.chestsImported}，未完迁移 ${r.migrationsPreserved}`);
      }
    } catch (err) {
      log.warn('旧 JSON 账本导入跳过：', err.message);
    }
  }

  function emitChange() {
    for (const fn of changeListeners) {
      try { fn(getOverviewSnapshot()); } catch {}
    }
  }

  function nextRunId() {
    currentRunId += 1;
    activePhysicalRunId = currentRunId;
    return currentRunId;
  }

  function isCurrentRun(runId) {
    return runId != null && runId === activePhysicalRunId;
  }

  function clearActiveRun(runId = null) {
    if (runId == null || runId === activePhysicalRunId) {
      activePhysicalRunId = null;
    }
  }

  /** 进服 / 重连时绑定 bot，核验世界指纹并进入 recovering 现场核对，绝不盲目重放旧动作 */
  function attachBot(newBot) {
    bot = newBot;
    worldContext = resolveWorldContext(conn, bot);
    const { worldId, home, status, suspectedArchiveMismatch, mismatchReason } = worldContext;

    if (home?.origin) {
      upsertHomeRecord(conn, worldId, home, { status, confidence: worldContext.confidence });
    }

    const recoveryReport = {
      worldId,
      suspectedArchiveMismatch,
      mismatchReason,
      recoveredNodes: [],
      pausedNodes: [],
      activeMineExpedition: conn.getKv(`legacy_mine::${worldId}`, null),
      pendingMigration: null,
    };

    if (suspectedArchiveMismatch) {
      log.warn(`⚠️ ${mismatchReason}`);
      // 暂停所有旧世界遗留的活跃任务，绝不擅自恢复执行
      const active = tree.listTasks(worldId, { includeTerminal: false });
      for (const n of active) {
        if (!['paused', 'awaiting_user'].includes(n.status)) {
          tree.transitionTask(n.id, { status: 'paused', reason: '疑似更换存档，待玩家确认世界档案' });
          recoveryReport.pausedNodes.push(n.id);
        }
      }
      createFeedbackTicket(conn, {
        worldId,
        type: 'confirmation',
        category: 'high_risk',
        summary: '疑似更换存档，已暂停恢复旧任务',
        reason: mismatchReason,
        suggestion: '请在 Web 面板或聊天中确认是否切换至新世界档案，再恢复任务。',
      });
      emitChange();
      return recoveryReport;
    }

    // 重启/重连恢复：把崩溃前停留在 running 的任务转入 recovering 核对现场，再安全回到 pending/paused，绝不盲目重放
    const active = tree.listTasks(worldId, { includeTerminal: false });
    for (const node of active) {
      if (node.status === 'running') {
        tree.transitionTask(node.id, { status: 'running', phase: 'recovering', reason: '重启后核对现场中' });
        const meta = {
          ...(node.meta ?? {}),
          recoveredAt: Date.now(),
          recoveredPos: bot?.entity?.position ? bot.entity.position.floored() : null,
        };
        // 核对完成后切回 pending 等待调度器按现场最新状态决策（绝不直接重放旧物理指令）
        tree.transitionTask(node.id, { status: 'pending', phase: null, meta, reason: '已核对重启现场，待按最新状态续做' });
        recoveryReport.recoveredNodes.push(node.id);
      }
    }

    const primaryHome = getPrimaryHome(conn, worldId);
    if (primaryHome) {
      const storageMeta = getStorageMeta(conn, worldId, primaryHome.id);
      if (storageMeta?.migration && !storageMeta.migration.completed) {
        recoveryReport.pendingMigration = storageMeta.migration;
      }
    }

    // 重启后合并错过的农场巡检：清除上次未完成的 inspect_pending 锁，交由定时器统一复核现场一次
    conn.raw.prepare('UPDATE farms SET inspect_pending = 0 WHERE world_id = ? AND inspect_pending = 1').run(worldId);

    emitChange();
    return recoveryReport;
  }

  /**
   * P0 玩家急停：
   * - 立刻使当前 run_id 失效（拦截迟到回调）并中止当前物理动作；
   * - 暂停当前正在运行的整棵任务树（禁止自动续做）；
   * - 后台炉子里的被动烧炼绝不取消烧炼，但全部标为 reminder_only=1（到点仅提示，绝不偷跑去收）。
   */
  function emergencyStop(reason = '玩家叫停') {
    emergencyPaused = true;
    activePhysicalRunId = null;
    const cancelledPhysical = taskManager
      ? (typeof taskManager.cancelAll === 'function' ? taskManager.cancelAll(reason) : taskManager.cancel(reason))
      : false;

    const worldId = worldContext.worldId;
    const pausedRoots = new Set();
    if (activeTaskNodeId != null) {
      const node = tree.getTask(activeTaskNodeId);
      if (node && !TERMINAL_STATUSES.has(node.status)) {
        tree.pauseTree(node.rootId, { reason, markFurnaceReminderOnly: true });
        pausedRoots.add(node.rootId);
      }
      activeTaskNodeId = null;
    }
    // 同时把任何仍处于 running 的树也暂停，并把该世界所有熔炉锁设为仅提醒
    for (const t of tree.listTasks(worldId, { includeTerminal: false })) {
      if (t.status === 'running' && !pausedRoots.has(t.rootId)) {
        tree.pauseTree(t.rootId, { reason, markFurnaceReminderOnly: true });
        pausedRoots.add(t.rootId);
      }
    }
    conn.raw.prepare('UPDATE furnace_locks SET reminder_only = 1, updated_at = ? WHERE world_id = ?').run(Date.now(), worldId);
    emitChange();
    return { cancelledPhysical, pausedRoots: [...pausedRoots] };
  }

  /** P0/P1 本地安全本能抢占（溺水/岩浆/濒死/脱战）：不等待模型回复立刻中止并暂停普通任务 */
  function preemptForSafety(reason = '安全本能抢占', priority = PRIORITY.P1_SAFETY) {
    activePhysicalRunId = null;
    const cancelledPhysical = taskManager ? taskManager.cancel(reason) : false;
    if (activeTaskNodeId != null) {
      const node = tree.getTask(activeTaskNodeId);
      if (node && !TERMINAL_STATUSES.has(node.status)) {
        tree.transitionTask(node.id, { status: 'paused', phase: null, reason });
      }
      activeTaskNodeId = null;
    }
    if (priority === PRIORITY.P0_EMERGENCY) {
      emergencyPaused = true;
    }
    emitChange();
    return { cancelledPhysical, priority };
  }

  /** 玩家下达新指令或恢复指令时，解除急停锁 */
  function clearEmergencyPause() {
    if (!emergencyPaused) return;
    emergencyPaused = false;
    conn.raw.prepare('UPDATE furnace_locks SET reminder_only = 0, updated_at = ? WHERE world_id = ?').run(Date.now(), worldContext.worldId);
    emitChange();
  }

  /** 1 秒定时巡检：检查到期的 waiting 任务节点与持久化熔炉锁 */
  function tickTimers(now = Date.now()) {
    const worldId = worldContext.worldId;
    if (worldContext.suspectedArchiveMismatch) return [];
    const actionsTriggered = [];
    const busy = Boolean(taskManager?.current);

    // 1) 检查熔炉锁到期
    const locks = tree.listFurnaceLocks(worldId);
    for (const lock of locks) {
      if (lock.wakeAt > now) continue;
      const reminderKey = `furnace:${lock.posKey}:${lock.wakeAt}`;
      if (lock.reminderOnly || emergencyPaused) {
        if (!notifiedReminders.has(reminderKey)) {
          notifiedReminders.add(reminderKey);
          const payload = { kind: 'furnace_reminder', lock, message: `顺便提醒一下，熔炉里的 ${lock.output} ×${lock.count} 已经烧好了，等你让我继续我再去取。` };
          for (const fn of reminderListeners) { try { fn(payload); } catch {} }
          actionsTriggered.push(payload);
        }
        continue;
      }
      if (!busy && !notifiedReminders.has(`wake:${reminderKey}`)) {
        notifiedReminders.add(`wake:${reminderKey}`);
        const payload = { kind: 'furnace_ready', lock, worldId };
        for (const fn of wakeListeners) { try { fn(payload); } catch {} }
        actionsTriggered.push(payload);
        return actionsTriggered; // 每次空闲只唤醒一个最高优先项
      }
    }

    // 2) 检查树中到期的 waiting 节点
    const dueNodes = tree.listDueWaitingTasks(worldId, now);
    for (const node of dueNodes) {
      const key = `task:${node.id}:${node.wakeAt}`;
      if (node.reminderOnly || emergencyPaused) {
        if (!notifiedReminders.has(key)) {
          notifiedReminders.add(key);
          const payload = { kind: 'task_reminder', task: node, message: `提醒：任务「${node.title}」倒计时已到，当前处于暂停状态，等你喊继续我再处理。` };
          for (const fn of reminderListeners) { try { fn(payload); } catch {} }
          actionsTriggered.push(payload);
        }
        continue;
      }
      if (!busy && !notifiedReminders.has(`wake:${key}`)) {
        notifiedReminders.add(`wake:${key}`);
        const payload = { kind: 'task_ready', task: node, worldId };
        for (const fn of wakeListeners) { try { fn(payload); } catch {} }
        actionsTriggered.push(payload);
        return actionsTriggered;
      }
    }

    // 3) 检查 FarmManager 到期农场巡检（零 Token 先复核现场：未加载延后、未熟顺延、达标且无同类任务才唤醒收割）
    const dueFarms = listDueFarms(conn, worldId, now);
    for (const farm of dueFarms) {
      const fKey = `farm:${farm.id}:${farm.nextInspectAt}`;
      if (emergencyPaused) {
        if (!notifiedReminders.has(fKey)) {
          notifiedReminders.add(fKey);
          const payload = {
            kind: 'farm_reminder',
            farm,
            message: `顺便提醒一下，农场「${farm.name}」到了巡检时间，当前处于急停暂停状态，等你让我继续我再去查看。`,
          };
          for (const fn of reminderListeners) { try { fn(payload); } catch {} }
          actionsTriggered.push(payload);
        }
        continue;
      }
      if (busy) continue;

      const hasActiveFarmJob = tree.listTasks(worldId, { includeTerminal: false }).some((t) =>
        /农场|收割|播种|harvest_wheat|plant_wheat/.test(t.title ?? ''),
      );
      if (hasActiveFarmJob) continue;

      if (!bot?.blockAt) continue;
      const live = inspectLiveFarm(bot, farm, { db: conn, worldId, persist: true });
      if (!live.chunkLoaded) {
        // inspectLiveFarm 已标记 confidence='unknown' 并延后 next_inspect_at
        continue;
      }
      const activeHome = loadHome(bot) ?? worldContext.home;
      const policy = evaluateHarvestPolicy(bot, activeHome, live);
      if (!policy.shouldHarvest) {
        const nextWait = live.plantedCount === 0
          ? null
          : now + Math.max(120 * 1000, Math.round((1 - live.maturityRatio) * DEFAULT_INSPECT_INTERVAL_MS));
        markFarmInspectionState(conn, farm.id, { inspectPending: false, nextInspectAt: nextWait, confidence: 'verified' });
        continue;
      }

      if (!notifiedReminders.has(`wake:${fKey}`)) {
        notifiedReminders.add(`wake:${fKey}`);
        markFarmInspectionState(conn, farm.id, { inspectPending: true });
        const payload = { kind: 'farm_harvest_ready', farm, report: live, policy, worldId };
        for (const fn of wakeListeners) { try { fn(payload); } catch {} }
        actionsTriggered.push(payload);
        return actionsTriggered;
      }
    }

    return actionsTriggered;
  }

  function startTimerLoop(intervalMs = 1000) {
    if (timerHandle) return;
    timerHandle = setInterval(() => {
      try { tickTimers(); } catch (err) { log.warn('定时巡检异常：', err.message); }
    }, intervalMs);
    timerHandle.unref?.();
  }

  function stopTimerLoop() {
    if (timerHandle) {
      clearInterval(timerHandle);
      timerHandle = null;
    }
  }

  /** 构造当前现场紧凑快照（写入终止工单/复盘本） */
  function buildStateSnapshot() {
    const pos = bot?.entity?.position ? bot.entity.position.floored() : null;
    return {
      worldId: worldContext.worldId,
      pos: pos ? { x: pos.x, y: pos.y, z: pos.z } : null,
      health: bot?.health ?? null,
      food: bot?.food ?? null,
      dimension: bot?.game?.dimension ?? worldContext.dimension,
      activeTaskNodeId,
      currentPhysical: taskManager?.getCurrentSummary?.() ?? null,
      at: Date.now(),
    };
  }

  /** 生成 Web 全景面板快照（/api/v2/overview） */
  function getOverviewSnapshot(now = Date.now()) {
    const worldId = worldContext.worldId;
    const homes = listHomes(conn, worldId);
    const primary = homes.find((h) => h.isPrimary) ?? homes[0] ?? null;
    const chests = listChestsByHome(conn, worldId, primary?.id ?? null);
    const activeTasks = tree.listTasks(worldId, { includeTerminal: false });
    const allRecentTasks = tree.listTasks(worldId, { includeTerminal: true }).slice(-40);
    const { roots } = tree.enrichDerived(activeTasks, now);
    const furnaceLocks = tree.listFurnaceLocks(worldId);
    const reservations = tree.getReservedItemTotals(worldId);
    const confirmations = listPendingConfirmations(conn, worldId, { now });
    const skillStats = listSkillStats(conn, worldId);
    const tickets = listFeedbackTickets(conn, worldId, { includeResolved: true, limit: 80 });
    const storageMeta = primary ? getStorageMeta(conn, worldId, primary.id) : null;

    return {
      ts: now,
      world: {
        id: worldId,
        serverKey: worldContext.serverKey,
        dimension: worldContext.dimension,
        confidence: worldContext.confidence,
        suspectedArchiveMismatch: worldContext.suspectedArchiveMismatch,
        mismatchReason: worldContext.mismatchReason,
        emergencyPaused,
      },
      homes,
      primaryHomeId: primary?.id ?? null,
      buildings: listBuildings(conn, worldId),
      farms: listFarms(conn, worldId),
      chests: {
        ground: chests.filter((c) => c.location === 'ground'),
        basement: chests.filter((c) => c.location === 'basement'),
        granary: chests.filter((c) => c.location === 'granary'),
        all: chests,
        migration: storageMeta?.migration ?? null,
      },
      tasks: {
        activeNodeId: activeTaskNodeId,
        roots,
        flatActive: activeTasks,
        recent: allRecentTasks,
        nextRunnable: tree.pickNextRunnableLeaf(worldId, now),
      },
      furnaceLocks,
      reservations,
      confirmations,
      skillStats,
      tickets,
    };
  }

  /** 面向大模型的受控上下文片段（含多基地/地上地下分箱、任务树、待确认、熔炉锁） */
  function describeForPrompt(currentBot, { maxChars = 900 } = {}) {
    const b = currentBot ?? bot;
    const worldId = worldContext.worldId;
    const parts = [];
    if (worldContext.suspectedArchiveMismatch) {
      parts.push(`⚠️ 存档警告：${worldContext.mismatchReason}`);
    }
    const reserved = tree.getReservedItemTotals(worldId);
    const homeAndChests = describeHomesAndChests(b, {
      db: conn,
      worldId,
      home: b ? loadHome(b) : worldContext.home,
      maxChars: Math.round(maxChars * 0.48),
      reservedTotals: reserved,
    });
    if (homeAndChests) parts.push(homeAndChests);

    const estateSummary = describeEstateForPrompt(conn, worldId);
    if (estateSummary) parts.push(estateSummary);

    const taskTreeText = tree.renderTaskTreeForPrompt(worldId, { maxChars: Math.round(maxChars * 0.32) });
    if (taskTreeText) parts.push(taskTreeText);

    const pendingConfs = listPendingConfirmations(conn, worldId);
    if (pendingConfs.length) {
      const cText = pendingConfs.slice(0, 2).map((c) => `#${c.id}(${c.question.slice(0, 36)})`).join('；');
      parts.push(`待玩家确认：${cText}`);
    }

    const joined = parts.join('；');
    if (joined.length <= maxChars) return joined;
    return joined.slice(0, Math.max(0, maxChars - 14)) + '…(略)';
  }

  return {
    db: conn,
    tree,
    get worldId() { return worldContext.worldId; },
    get worldContext() { return worldContext; },
    get activeTaskNodeId() { return activeTaskNodeId; },
    set activeTaskNodeId(id) { activeTaskNodeId = id; emitChange(); },
    get emergencyPaused() { return emergencyPaused; },

    attachBot,
    nextRunId,
    isCurrentRun,
    clearActiveRun,
    emergencyStop,
    preemptForSafety,
    clearEmergencyPause,
    tickTimers,
    startTimerLoop,
    stopTimerLoop,
    buildStateSnapshot,
    getOverviewSnapshot,
    describeForPrompt,

    // 便捷透传接口
    syncHome: (home, status) => {
      const rec = upsertHomeRecord(conn, worldContext.worldId, home, { status });
      emitChange();
      return rec;
    },
    syncStorageBook: (home, book, opts) => {
      const res = syncStorageBookToDb(conn, worldContext.worldId, home, book, opts);
      emitChange();
      return res;
    },
    setPrimaryHome: (homeId) => {
      const res = setPrimaryHome(conn, worldContext.worldId, homeId);
      emitChange();
      return res;
    },
    switchArchive: (archiveTag) => {
      const newId = switchWorldArchive(conn, { dimension: worldContext.dimension, archiveTag });
      worldContext = { ...worldContext, worldId: newId, suspectedArchiveMismatch: false, mismatchReason: null };
      emitChange();
      return newId;
    },
    recordSkillMetric: (payload) => recordSkillMetric(conn, { worldId: worldContext.worldId, ...payload }),
    createTicket: (payload) => {
      const t = createFeedbackTicket(conn, { worldId: worldContext.worldId, stateSnapshot: buildStateSnapshot(), ...payload });
      emitChange();
      return t;
    },
    resolveTicket: (id, resolved = true) => {
      const t = resolveFeedbackTicket(conn, id, resolved);
      emitChange();
      return t;
    },
    exportTicketsMarkdown: () => exportTicketsMarkdown(conn, worldContext.worldId),
    createConfirmation: (payload) => {
      const c = createConfirmation(conn, { worldId: worldContext.worldId, dimension: worldContext.dimension, ...payload });
      emitChange();
      return c;
    },
    resolveConfirmation: (payload) => {
      const r = verifyAndResolveConfirmation(conn, { bot, ...payload });
      emitChange();
      return r;
    },
    markUnreachableBox: (baseKey, boxId, reason) => markUnreachableBoxDb(conn, worldContext.worldId, baseKey, boxId, reason),
    isUnreachableBox: (baseKey, boxId) => isUnreachableBoxDb(conn, worldContext.worldId, baseKey, boxId),
    clearUnreachableBoxes: (baseKey) => clearUnreachableBoxesDb(conn, worldContext.worldId, baseKey),

    onWake(fn) { wakeListeners.add(fn); return () => wakeListeners.delete(fn); },
    onReminder(fn) { reminderListeners.add(fn); return () => reminderListeners.delete(fn); },
    onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
  };
}

let activeV2 = null;
export function getActiveV2() { return activeV2; }
export function setActiveV2(coordinator) { activeV2 = coordinator; return coordinator; }
