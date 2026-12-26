import { feedback } from './result.js';
import { inventorySnapshot, throwIfAborted } from './helpers.js';
// 任务管理：让 NPC 能“在后台干活”，同时嘴上还能继续聊天。
// v2 升级：
//   - 每次执行分配独立递增 runId，严格拦截取消或替换后迟到的旧回调；
//   - 支持 mode: 'replace'（兼容旧直接调用）| 'enqueue'（默认排进物理等待队列不打断当前任务）| 'urgent'（紧急抢占）；
//   - 额外维护等待队列、当前任务详情、最近任务历史与变更订阅，供调度器与 Web 控制台实时展示。
import { createLogger } from '../logger.js';

const log = createLogger('task');

const REPORT_MODES = new Set(['always', 'failure', 'never']);
const MAX_HISTORY = 30;

export function createTaskManager({ onCancel } = {}) {
  let current = null;
  let nextId = 1;
  let nextRunId = 1;
  let activeRunId = null;
  const pendingQueue = [];
  const finishListeners = new Set();
  const changeListeners = new Set();
  const history = [];

  function serializeTask(task) {
    if (!task) return null;
    return {
      id: task.id,
      runId: task.runId,
      skill: task.skill,
      label: task.label,
      kind: task.kind,
      owner: task.owner,
      progress: task.progress,
      startedAt: task.startedAt,
      elapsedMs: Date.now() - task.startedAt,
      queued: Boolean(task.queued),
      v2NodeId: task.v2NodeId ?? null,
    };
  }

  function notifyChange() {
    const snapshot = {
      current: serializeTask(current),
      queue: pendingQueue.map((item) => ({
        id: item.task.id,
        skill: item.task.skill,
        label: item.task.label,
        kind: item.task.kind,
        owner: item.task.owner,
        v2NodeId: item.task.v2NodeId ?? null,
      })),
      history: history.slice(-15).reverse(),
    };
    for (const listener of changeListeners) {
      try {
        listener(snapshot);
      } catch {
        // 忽略监听器错误
      }
    }
  }

  function recordHistory(task, status, result) {
    history.push({
      id: task.id,
      runId: task.runId,
      skill: task.skill,
      label: task.label,
      kind: task.kind,
      owner: task.owner,
      status,
      feedback: task.feedback,
      result,
      startedAt: task.startedAt,
      endedAt: Date.now(),
      durationMs: Date.now() - task.startedAt,
    });
    if (history.length > MAX_HISTORY) history.shift();
  }

  function launchTask(task, work) {
    task.queued = false;
    task.runId = nextRunId++;
    task.startedAt = Date.now();
    task.before = task.bot?.inventory ? inventorySnapshot(task.bot) : null;
    current = task;
    activeRunId = task.runId;
    log.info(`开始任务 #${task.id}：${task.label}`);
    notifyChange();

    const setProgress = (text) => {
      if (current !== task || activeRunId !== task.runId) return;
      task.progress = text;
      notifyChange();
    };

    // 放到下一个微任务再开始，保证 start() 先把“已开始”返回给大模型
    task.finished = Promise.resolve()
      .then(() => {
        throwIfAborted(task.controller.signal);
        return work({ signal: task.controller.signal, setProgress, details: task.details, runId: task.runId });
      })
      .then((value) => finish(task, { value }), (error) => finish(task, { error }));
  }

  function drainNext() {
    if (current || !pendingQueue.length) return;
    const next = pendingQueue.shift();
    if (!next || next.task.controller.signal.aborted) {
      drainNext();
      return;
    }
    launchTask(next.task, next.work);
  }

  /**
   * 开始或入队一个后台任务。
   * mode:
   *  - 'replace'（默认，保持对既有单测和显式替换语义的兼容）
   *  - 'enqueue'（若已有任务在跑则排进等待队列，绝不打断当前任务）
   *  - 'urgent'（紧急抢占：立即中止当前任务并清空队列，优先执行）
   */
  function start(
    { skill, bot, label, kind = 'work', owner = null, isWhisper = false, report = 'always', mode = 'replace', args = null, v2NodeId = null },
    work,
  ) {
    if (!REPORT_MODES.has(report)) throw new Error(`未知的 report 模式：${report}`);
    const controller = new AbortController();
    const task = {
      id: nextId++,
      runId: null,
      skill: skill ?? kind,
      args,
      v2NodeId,
      bot,
      details: {},
      before: null,
      label,
      kind,
      owner,
      isWhisper,
      report,
      controller,
      progress: '',
      startedAt: Date.now(),
      queued: false,
    };

    if (mode === 'enqueue' && current) {
      task.queued = true;
      pendingQueue.push({ task, work });
      log.info(`任务 #${task.id} 已入队等待：${label}（队列位置 ${pendingQueue.length}）`);
      notifyChange();
      return task;
    }

    if (mode === 'urgent') {
      cancelAll(`被紧急任务「${label}」抢占`);
    } else if (current) {
      cancel(`被新任务「${label}」替换`);
    }

    launchTask(task, work);
    return task;
  }

  function finish(task, outcome) {
    const isCurrent = current === task && activeRunId === task.runId;
    if (isCurrent) {
      current = null;
      activeRunId = null;
    }
    const aborted = task.controller.signal.aborted;
    const durationMs = Math.max(0, Date.now() - task.startedAt);
    task.feedback = feedback(task.skill, task.bot, {
      ...outcome,
      details: task.details,
      before: task.before,
      progress: task.progress,
      cancelled: aborted ? task.controller.signal.reason ?? '已取消' : null,
    });
    task.feedback.task_id = task.id;
    const { status: state, message, reason } = task.feedback;
    const status = { success: 'done', cancelled: 'aborted', partial: 'partial' }[state] ?? 'failed';
    const resultPayload = { ok: state === 'success', result: message, feedback: task.feedback, runId: task.runId, durationMs };
    log.info(`任务 #${task.id} ${state}${reason ? ' [' + reason + ']' : ''}：${message}`);
    recordHistory(task, status, resultPayload.result);
    notifyChange();

    // 取消或过期 runId 的迟到回调绝不推进后续步骤
    if (aborted || !isCurrent) {
      if (!current) drainNext();
      return;
    }
    if (task.report !== 'never' && !(task.report === 'failure' && resultPayload.ok)) {
      for (const listener of finishListeners) {
        try {
          listener({ task, ...resultPayload });
        } catch (err) {
          log.error('任务结果监听器出错：', err.message);
        }
      }
    }
    drainNext();
  }

  /** 取消当前任务（没有任务时返回 false） */
  function cancel(reason = '被叫停') {
    if (!current) return false;
    const task = current;
    current = null;
    activeRunId = null;
    task.controller.abort(reason);
    onCancel?.();
    notifyChange();
    return true;
  }

  /** 急停：取消当前任务并清空所有排队中的任务 */
  function cancelAll(reason = '玩家紧急停止') {
    let count = 0;
    while (pendingQueue.length) {
      const queued = pendingQueue.shift();
      queued.task.controller.abort(reason);
      count++;
    }
    if (cancel(reason)) count++;
    else if (count > 0) notifyChange();
    return count > 0;
  }

  return {
    start,
    cancel,
    cancelAll,

    /** 当前任务（没有为 null） */
    get current() {
      return current;
    },

    /** 当前活跃执行令牌（供调度器拦截过期回调） */
    get activeRunId() {
      return activeRunId;
    },

    /** 排队等待中的物理任务数 */
    get queueLength() {
      return pendingQueue.length;
    },

    /** 当前任务的可序列化状态 */
    getCurrentSummary() {
      return serializeTask(current);
    },

    /** 等待队列快照 */
    getQueueSummary() {
      return pendingQueue.map((item) => serializeTask(item.task));
    },

    /** 最近任务历史（倒序，最新的在前） */
    getHistory(limit = 20) {
      return history.slice(-limit).reverse();
    },

    /** 当前在做什么，写进 prompt 让 NPC 知道自己在忙什么 */
    describe() {
      if (!current) return '空闲';
      const base = current.progress ? `${current.label}（进度：${current.progress}）` : current.label;
      return pendingQueue.length ? `${base}（另有 ${pendingQueue.length} 项排队）` : base;
    },

    /** 订阅任务结果：listener({ task, runId, ok, result, feedback, durationMs }) */
    onFinish(listener) {
      finishListeners.add(listener);
      return () => finishListeners.delete(listener);
    },

    /** 订阅任务状态变更（开始、进度、完成/取消） */
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
  };
}
