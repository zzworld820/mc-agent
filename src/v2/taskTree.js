// 树形嵌套任务队列（parent_id，最大深度 4）、派生状态推导、等待期跨树切换、
// 轻量资源预留（熔炉占用锁 + 挂起树物资底线）、可验证完成条件与根任务预算。
import { parseJsonSafe } from './db.js';

export const MAX_TASK_DEPTH = 4;
export const DEFAULT_MAX_LLM_CALLS = 40;
export const DEFAULT_MAX_DURATION_MS = 30 * 60 * 1000;
export const DEFAULT_MAX_NO_PROGRESS = 4;
export const DEFAULT_MAX_NODE_RETRIES = 4;

export const TERMINAL_STATUSES = new Set(['done', 'terminated', 'cancelled']);
export const VALID_STATUSES = new Set(['pending', 'running', 'waiting', 'awaiting_user', 'paused', 'done', 'terminated', 'cancelled']);

function hydrateTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    parentId: row.parent_id,
    rootId: row.root_id ?? row.id,
    depth: row.depth,
    orderIndex: row.order_index,
    owner: row.owner,
    isWhisper: Boolean(row.is_whisper),
    title: row.title,
    detail: row.detail,
    status: row.status,
    phase: row.phase,
    result: row.result,
    reason: row.reason,
    priority: row.priority,
    wakeAt: row.wake_at,
    reminderOnly: Boolean(row.reminder_only),
    retryCount: row.retry_count,
    noProgressCount: row.no_progress_count,
    llmCalls: row.llm_calls,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
    maxLlmCalls: row.max_llm_calls,
    maxDurationMs: row.max_duration_ms,
    maxNoProgress: row.max_no_progress,
    startedAt: row.started_at,
    goalSpec: parseJsonSafe(row.goal_spec_json, null),
    progress: parseJsonSafe(row.progress_json, null),
    reservation: parseJsonSafe(row.reservation_json, null),
    meta: parseJsonSafe(row.meta_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createTaskTreeStore(db) {
  function getTask(id) {
    const row = db.raw.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return hydrateTask(row);
  }

  function listTasks(worldId, { includeTerminal = false } = {}) {
    const sql = includeTerminal
      ? 'SELECT * FROM tasks WHERE world_id = ? ORDER BY priority ASC, order_index ASC, id ASC'
      : `SELECT * FROM tasks WHERE world_id = ? AND status NOT IN ('done','terminated','cancelled') ORDER BY priority ASC, order_index ASC, id ASC`;
    return db.raw.prepare(sql).all(worldId).map(hydrateTask);
  }

  /** 递归列出某节点自身及全部后代节点（WITH RECURSIVE） */
  function getSubtreeIds(rootOrNodeId) {
    const rows = db.raw.prepare(
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM tasks WHERE id = ?
         UNION ALL
         SELECT t.id FROM tasks t JOIN sub s ON t.parent_id = s.id
       )
       SELECT id FROM sub`,
    ).all(rootOrNodeId);
    return rows.map((r) => r.id);
  }

  function getChildren(parentId) {
    return db.raw.prepare('SELECT * FROM tasks WHERE parent_id = ? ORDER BY order_index ASC, id ASC').all(parentId).map(hydrateTask);
  }

  /**
   * 派生状态推导（不落库，每次查询现算，防止与子任务或时间错位）：
   * - ready: status === 'waiting' && wakeAt <= now && !reminderOnly
   * - waitingChildren: 存在至少一个未完成（非 terminal）子节点
   * - remainingSeconds: waiting 剩余秒数
   */
  function enrichDerived(tasks, now = Date.now()) {
    const byId = new Map(tasks.map((t) => [t.id, { ...t, children: [] }]));
    const roots = [];
    for (const node of byId.values()) {
      if (node.parentId != null && byId.has(node.parentId)) {
        byId.get(node.parentId).children.push(node);
      } else {
        roots.push(node);
      }
    }
    for (const node of byId.values()) {
      const unfinishedChildren = node.children.filter((c) => !TERMINAL_STATUSES.has(c.status));
      node.hasUnfinishedChildren = unfinishedChildren.length > 0;
      node.isReady = node.status === 'waiting' && node.wakeAt != null && node.wakeAt <= now && !node.reminderOnly;
      node.remainingSeconds = node.status === 'waiting' && node.wakeAt != null
        ? Math.max(0, Math.ceil((node.wakeAt - now) / 1000))
        : null;
      node.derivedState = node.hasUnfinishedChildren
        ? 'waiting_children'
        : node.isReady
          ? 'ready'
          : node.status;
    }
    return { byId, roots };
  }

  /**
   * 新增根任务或子任务（强制深度 <= 4；支持 waitSeconds / priority / goalSpec / reservation）
   */
  function addTask({
    worldId,
    parentId = null,
    owner = null,
    isWhisper = false,
    title,
    detail = '',
    priority = 3,
    waitSeconds = null,
    goalSpec = null,
    reservation = null,
    meta = null,
    maxLlmCalls = DEFAULT_MAX_LLM_CALLS,
    maxDurationMs = DEFAULT_MAX_DURATION_MS,
    maxNoProgress = DEFAULT_MAX_NO_PROGRESS,
    now = Date.now(),
  }) {
    let depth = 1;
    let rootId = null;
    if (parentId != null) {
      const parent = getTask(parentId);
      if (!parent) throw new Error(`父任务 #${parentId} 不存在`);
      if (parent.worldId !== worldId) throw new Error(`父任务 #${parentId} 不属于当前世界`);
      if (TERMINAL_STATUSES.has(parent.status)) throw new Error(`父任务 #${parentId} 已结束（${parent.status}），无法追加子任务`);
      depth = parent.depth + 1;
      if (depth > MAX_TASK_DEPTH) {
        throw new Error(`任务嵌套深度超过上限（最多 ${MAX_TASK_DEPTH} 层），请合并步骤`);
      }
      rootId = parent.rootId ?? parent.id;
    }

    const orderRow = parentId != null
      ? db.raw.prepare('SELECT COALESCE(MAX(order_index), -1) + 1 AS next_idx FROM tasks WHERE parent_id = ?').get(parentId)
      : db.raw.prepare('SELECT COALESCE(MAX(order_index), -1) + 1 AS next_idx FROM tasks WHERE world_id = ? AND parent_id IS NULL').get(worldId);

    const hasWait = waitSeconds != null && Number(waitSeconds) > 0;
    const status = hasWait ? 'waiting' : 'pending';
    const wakeAt = hasWait ? now + Math.round(Number(waitSeconds) * 1000) : null;
    const cleanPriority = Math.max(0, Math.min(4, Math.round(Number(priority) || 3)));

    return db.transaction(() => {
      const info = db.raw.prepare(
        `INSERT INTO tasks (
           world_id, parent_id, root_id, depth, order_index, owner, is_whisper,
           title, detail, status, priority, wake_at, max_llm_calls, max_duration_ms,
           max_no_progress, goal_spec_json, reservation_json, meta_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        worldId,
        parentId,
        rootId,
        depth,
        orderRow.next_idx,
        owner,
        isWhisper ? 1 : 0,
        String(title || '未命名任务').slice(0, 120),
        String(detail || '').slice(0, 600),
        status,
        cleanPriority,
        wakeAt,
        maxLlmCalls,
        maxDurationMs,
        maxNoProgress,
        goalSpec ? JSON.stringify(goalSpec) : null,
        reservation ? JSON.stringify(reservation) : null,
        meta ? JSON.stringify(meta) : null,
        now,
        now,
      );
      const id = Number(info.lastInsertRowid);
      if (rootId == null) {
        db.raw.prepare('UPDATE tasks SET root_id = ? WHERE id = ?').run(id, id);
      }
      return getTask(id);
    });
  }

  /** AI 意图更新（仅允许改标题、说明、优先级、等待秒数、预留需求或请求暂停/恢复；绝不允许直接写 done） */
  function applyIntentUpdate(id, { title, detail, priority, waitSeconds, reservation, requestAction = null, now = Date.now() } = {}) {
    const node = getTask(id);
    if (!node) throw new Error(`任务 #${id} 不存在`);
    if (TERMINAL_STATUSES.has(node.status)) throw new Error(`任务 #${id} 已结束（${node.status}），不能修改`);

    const updates = [];
    const params = [];
    if (typeof title === 'string' && title.trim()) {
      updates.push('title = ?');
      params.push(title.trim().slice(0, 120));
    }
    if (typeof detail === 'string') {
      updates.push('detail = ?');
      params.push(detail.slice(0, 600));
    }
    if (priority != null && Number.isFinite(Number(priority))) {
      updates.push('priority = ?');
      params.push(Math.max(1, Math.min(4, Math.round(Number(priority)))));
    }
    if (reservation !== undefined) {
      updates.push('reservation_json = ?');
      params.push(reservation ? JSON.stringify(reservation) : null);
    }
    if (waitSeconds != null && Number(waitSeconds) > 0) {
      updates.push(`status = 'waiting'`, 'phase = NULL', 'wake_at = ?', 'reminder_only = 0');
      params.push(now + Math.round(Number(waitSeconds) * 1000));
    } else if (requestAction === 'pause') {
      updates.push(`status = 'paused'`, 'phase = NULL');
    } else if (requestAction === 'resume' && ['paused', 'awaiting_user'].includes(node.status)) {
      updates.push(`status = 'pending'`, 'phase = NULL', 'reminder_only = 0');
    }

    if (!updates.length) return node;
    updates.push('updated_at = ?');
    params.push(now, id);
    db.raw.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    return getTask(id);
  }

  /** 调度器专用状态流转（唯有本地调度器可推进 running / verifying / recovering / done / terminated / cancelled） */
  function transitionTask(id, { status, phase, result, reason, wakeAt, reminderOnly, progress, meta, startedAt, now = Date.now() } = {}) {
    const node = getTask(id);
    if (!node) return null;
    if (status && !VALID_STATUSES.has(status)) throw new Error(`非法任务状态：${status}`);

    const updates = [];
    const params = [];
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
      if (status !== 'running' && phase === undefined) {
        updates.push('phase = NULL');
      }
      if (status === 'running' && !node.startedAt && startedAt === undefined) {
        updates.push('started_at = ?');
        params.push(now);
      }
      if (TERMINAL_STATUSES.has(status)) {
        // 结束任务自动释放该节点的物资底线预留
        updates.push('reservation_json = NULL', 'wake_at = NULL', 'reminder_only = 0');
      }
    }
    if (phase !== undefined) {
      updates.push('phase = ?');
      params.push(phase);
    }
    if (result !== undefined) {
      updates.push('result = ?');
      params.push(result);
    }
    if (reason !== undefined) {
      updates.push('reason = ?');
      params.push(reason);
    }
    if (wakeAt !== undefined) {
      updates.push('wake_at = ?');
      params.push(wakeAt);
    }
    if (reminderOnly !== undefined) {
      updates.push('reminder_only = ?');
      params.push(reminderOnly ? 1 : 0);
    }
    if (progress !== undefined) {
      updates.push('progress_json = ?');
      params.push(progress ? JSON.stringify(progress) : null);
    }
    if (meta !== undefined) {
      updates.push('meta_json = ?');
      params.push(meta ? JSON.stringify(meta) : null);
    }
    if (startedAt !== undefined) {
      updates.push('started_at = ?');
      params.push(startedAt);
    }
    updates.push('updated_at = ?');
    params.push(now, id);
    db.raw.prepare(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    return getTask(id);
  }

  /** 级联取消或终止某节点及其所有未完成子孙节点（自动释放该分支预留与锁） */
  function cascadeClose(id, { status = 'cancelled', reason = '已取消', now = Date.now() } = {}) {
    if (!['cancelled', 'terminated'].includes(status)) throw new Error('cascadeClose 仅支持 cancelled / terminated');
    return db.transaction(() => {
      const ids = getSubtreeIds(id);
      if (!ids.length) return [];
      const placeholders = ids.map(() => '?').join(',');
      db.raw.prepare(
        `UPDATE tasks
         SET status = ?, phase = NULL, result = COALESCE(result, ?), reason = ?,
             wake_at = NULL, reminder_only = 0, reservation_json = NULL, updated_at = ?
         WHERE id IN (${placeholders}) AND status NOT IN ('done','terminated','cancelled')`,
      ).run(status, status === 'terminated' ? 'failed' : 'cancelled', reason, now, ...ids);
      // 仅释放与被终止/取消任务绑定的非烧炼完成态或关联锁（已在炉内烧的铁不销毁物理熔炉，仅解绑 task_id）
      db.raw.prepare(`UPDATE furnace_locks SET task_id = NULL, updated_at = ? WHERE task_id IN (${placeholders})`).run(now, ...ids);
      return ids;
    });
  }

  /** 级联暂停整棵根任务树（玩家急停或 P1 抢占时调用；waiting 的熔炉不销毁，仅置 reminder_only=1） */
  function pauseTree(rootId, { reason = '玩家暂停', markFurnaceReminderOnly = true, now = Date.now() } = {}) {
    return db.transaction(() => {
      const ids = getSubtreeIds(rootId);
      if (!ids.length) return [];
      const placeholders = ids.map(() => '?').join(',');
      db.raw.prepare(
        `UPDATE tasks
         SET status = CASE WHEN status = 'waiting' THEN 'waiting' ELSE 'paused' END,
             reminder_only = CASE WHEN status = 'waiting' THEN 1 ELSE reminder_only END,
             phase = NULL, reason = ?, updated_at = ?
         WHERE id IN (${placeholders}) AND status NOT IN ('done','terminated','cancelled','awaiting_user')`,
      ).run(reason, now, ...ids);
      if (markFurnaceReminderOnly) {
        db.raw.prepare(
          `UPDATE furnace_locks SET reminder_only = 1, updated_at = ? WHERE task_id IN (${placeholders})`,
        ).run(now, ...ids);
      }
      return ids;
    });
  }

  /** 恢复被暂停的根任务树 */
  function resumeTree(rootId, { now = Date.now() } = {}) {
    return db.transaction(() => {
      const ids = getSubtreeIds(rootId);
      if (!ids.length) return [];
      const placeholders = ids.map(() => '?').join(',');
      db.raw.prepare(
        `UPDATE tasks
         SET status = CASE WHEN status = 'paused' THEN 'pending' ELSE status END,
             reminder_only = 0, updated_at = ?
         WHERE id IN (${placeholders}) AND status IN ('paused','waiting')`,
      ).run(now, ...ids);
      db.raw.prepare(
        `UPDATE furnace_locks SET reminder_only = 0, updated_at = ? WHERE task_id IN (${placeholders})`,
      ).run(now, ...ids);
      return ids;
    });
  }

  /**
   * 核心调度选择器（深度优先 + 等待期跨树切换）：
   * - 优先挑有到期 ready 节点的根任务树；
   * - 同一棵树内先找最深的可执行叶子（ready 优先于 pending）；
   * - 若最高优先级树当前所有叶子都在 waiting（未到点）/ awaiting_user / paused，
   *   自动跳过该树，切去执行下一棵可执行的根任务树！
   */
  function pickNextRunnableLeaf(worldId, now = Date.now()) {
    const active = listTasks(worldId, { includeTerminal: false });
    if (!active.length) return null;
    const { roots } = enrichDerived(active, now);

    function findDeepestLeaf(node) {
      if (TERMINAL_STATUSES.has(node.status)) return null;
      if (node.status === 'paused' || node.status === 'awaiting_user') return null;
      if (node.status === 'running') return null;

      const activeChildren = node.children.filter((c) => !TERMINAL_STATUSES.has(c.status));
      if (activeChildren.length > 0) {
        // 先找子孙里的 ready 节点，再找 pending 节点
        const sorted = [...activeChildren].sort((a, b) => a.priority - b.priority || a.orderIndex - b.orderIndex || a.id - b.id);
        let pendingCandidate = null;
        for (const child of sorted) {
          const hit = findDeepestLeaf(child);
          if (!hit) continue;
          if (hit.isReady) return hit;
          if (!pendingCandidate) pendingCandidate = hit;
        }
        return pendingCandidate;
      }

      if (node.isReady) return node;
      if (node.status === 'pending') return node;
      return null;
    }

    const candidates = [];
    for (const root of roots) {
      const leaf = findDeepestLeaf(root);
      if (leaf) candidates.push({ root, leaf });
    }
    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      if (a.leaf.isReady !== b.leaf.isReady) return a.leaf.isReady ? -1 : 1;
      if (a.root.priority !== b.root.priority) return a.root.priority - b.root.priority;
      if (a.leaf.priority !== b.leaf.priority) return a.leaf.priority - b.leaf.priority;
      return a.root.orderIndex - b.root.orderIndex || a.root.id - b.root.id;
    });
    return candidates[0];
  }

  /** 查找当前已到期但尚未执行的 waiting 任务节点 */
  function listDueWaitingTasks(worldId, now = Date.now()) {
    const rows = db.raw.prepare(
      `SELECT * FROM tasks WHERE world_id = ? AND status = 'waiting' AND wake_at IS NOT NULL AND wake_at <= ? ORDER BY priority ASC, wake_at ASC`,
    ).all(worldId, now);
    return rows.map(hydrateTask);
  }

  // ============================================================
  // 根任务预算与进度追踪（默认 40 次 LLM、30 分钟、连续 4 次无进展终止）
  // ============================================================

  function recordRootLlmUsage(rootId, { promptTokens = 0, completionTokens = 0, now = Date.now() } = {}) {
    if (!rootId) return null;
    const node = getTask(rootId);
    if (!node) return null;
    const actualRootId = node.rootId ?? node.id;
    db.raw.prepare(
      `UPDATE tasks
       SET llm_calls = llm_calls + 1,
           prompt_tokens = prompt_tokens + ?,
           completion_tokens = completion_tokens + ?,
           started_at = COALESCE(started_at, ?),
           updated_at = ?
       WHERE id = ?`,
    ).run(Math.max(0, Number(promptTokens) || 0), Math.max(0, Number(completionTokens) || 0), now, now, actualRootId);
    return getTask(actualRootId);
  }

  function recordExecutionOutcome(nodeId, { ok, progressed = false, reason = null, result = null, now = Date.now() } = {}) {
    const node = getTask(nodeId);
    if (!node) return null;
    const rootId = node.rootId ?? node.id;
    const nextRetry = ok ? 0 : (node.retryCount ?? 0) + 1;

    db.transaction(() => {
      db.raw.prepare(
        `UPDATE tasks SET retry_count = ?, result = ?, reason = ?, updated_at = ? WHERE id = ?`,
      ).run(nextRetry, result ?? (ok ? 'success' : 'failed'), reason, now, nodeId);

      if (progressed || ok) {
        db.raw.prepare('UPDATE tasks SET no_progress_count = 0, updated_at = ? WHERE id = ?').run(now, rootId);
      } else {
        db.raw.prepare('UPDATE tasks SET no_progress_count = no_progress_count + 1, updated_at = ? WHERE id = ?').run(now, rootId);
      }
    });
    return { node: getTask(nodeId), root: getTask(rootId), budget: checkBudget(nodeId, now) };
  }

  function checkBudget(nodeId, now = Date.now()) {
    const node = getTask(nodeId);
    if (!node) return { exceeded: false };
    const root = node.rootId && node.rootId !== node.id ? getTask(node.rootId) : node;
    if (!root) return { exceeded: false };

    if (node.retryCount >= DEFAULT_MAX_NODE_RETRIES) {
      return { exceeded: true, kind: 'NODE_RETRIES', message: `子任务「${node.title}」连续失败 ${node.retryCount} 次，触发单节点熔断`, root, node };
    }
    if (root.noProgressCount >= root.maxNoProgress) {
      return { exceeded: true, kind: 'NO_PROGRESS', message: `根任务「${root.title}」连续 ${root.noProgressCount} 次无实质进展，触发根任务熔断`, root, node };
    }
    if (root.llmCalls >= root.maxLlmCalls) {
      return { exceeded: true, kind: 'LLM_BUDGET', message: `根任务「${root.title}」已达模型调用上限（${root.llmCalls}/${root.maxLlmCalls} 次）`, root, node };
    }
    const elapsed = root.startedAt ? now - root.startedAt : 0;
    if (root.startedAt && elapsed >= root.maxDurationMs) {
      const mins = Math.round(elapsed / 60000);
      return { exceeded: true, kind: 'TIME_BUDGET', message: `根任务「${root.title}」已运行 ${mins} 分钟，超过 ${Math.round(root.maxDurationMs / 60000)} 分钟上限`, root, node };
    }
    return { exceeded: false, root, node };
  }

  // ============================================================
  // 轻量资源预留：1) 熔炉占用锁  2) 挂起树物资底线
  // ============================================================

  function lockFurnace(worldId, { pos, taskId = null, owner = null, isWhisper = false, input = null, output, count = 1, wakeAt, reminderOnly = false, now = Date.now() }) {
    const p = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    const posKey = `${p.x},${p.y},${p.z}`;
    db.raw.prepare(
      `INSERT INTO furnace_locks (
         world_id, pos_key, pos_json, task_id, owner, is_whisper,
         input_item, output_item, count, started_at, wake_at, reminder_only, status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'smelting', ?)
       ON CONFLICT(world_id, pos_key) DO UPDATE SET
         task_id = excluded.task_id,
         owner = excluded.owner,
         is_whisper = excluded.is_whisper,
         input_item = excluded.input_item,
         output_item = excluded.output_item,
         count = excluded.count,
         started_at = excluded.started_at,
         wake_at = excluded.wake_at,
         reminder_only = excluded.reminder_only,
         status = 'smelting',
         updated_at = excluded.updated_at`,
    ).run(worldId, posKey, JSON.stringify(p), taskId, owner, isWhisper ? 1 : 0, input, output, count, now, wakeAt, reminderOnly ? 1 : 0, now);
    return getFurnaceLock(worldId, p);
  }

  function hydrateFurnaceLock(row) {
    if (!row) return null;
    return {
      worldId: row.world_id,
      posKey: row.pos_key,
      pos: parseJsonSafe(row.pos_json, null),
      taskId: row.task_id,
      owner: row.owner,
      isWhisper: Boolean(row.is_whisper),
      input: row.input_item,
      output: row.output_item,
      count: row.count,
      startedAt: row.started_at,
      wakeAt: row.wake_at,
      reminderOnly: Boolean(row.reminder_only),
      status: row.status,
      remainingSeconds: Math.max(0, Math.ceil((row.wake_at - Date.now()) / 1000)),
      ready: row.wake_at <= Date.now(),
      updatedAt: row.updated_at,
    };
  }

  function getFurnaceLock(worldId, pos) {
    const posKey = typeof pos === 'string' ? pos : `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    return hydrateFurnaceLock(db.raw.prepare('SELECT * FROM furnace_locks WHERE world_id = ? AND pos_key = ?').get(worldId, posKey));
  }

  function listFurnaceLocks(worldId) {
    return db.raw.prepare('SELECT * FROM furnace_locks WHERE world_id = ? ORDER BY wake_at ASC').all(worldId).map(hydrateFurnaceLock);
  }

  function releaseFurnaceLock(worldId, pos) {
    const posKey = typeof pos === 'string' ? pos : `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    db.raw.prepare('DELETE FROM furnace_locks WHERE world_id = ? AND pos_key = ?').run(worldId, posKey);
  }

  function checkFurnaceAccess(worldId, pos, requesterTaskId = null) {
    const lock = getFurnaceLock(worldId, pos);
    if (!lock) return { allowed: true, lock: null };
    if (lock.taskId == null || requesterTaskId == null || lock.taskId === requesterTaskId) {
      return { allowed: true, lock };
    }
    const ownerTask = getTask(lock.taskId);
    if (!ownerTask || TERMINAL_STATUSES.has(ownerTask.status)) return { allowed: true, lock };
    return {
      allowed: false,
      lock,
      reason: `熔炉 (${lock.posKey}) 正被任务 #${lock.taskId}（${ownerTask.title}，烧炼 ${lock.output}×${lock.count}）占用`,
    };
  }

  /** 计算其他活跃/挂起根任务树的物资底线预留总量（排除当前正在取料的根任务） */
  function getReservedItemTotals(worldId, { excludeRootId = null } = {}) {
    const rows = db.raw.prepare(
      `SELECT id, root_id, status, reservation_json FROM tasks
       WHERE world_id = ? AND reservation_json IS NOT NULL
         AND status NOT IN ('done','terminated','cancelled')`,
    ).all(worldId);
    const totals = {};
    for (const row of rows) {
      const rId = row.root_id ?? row.id;
      if (excludeRootId != null && rId === excludeRootId) continue;
      const map = parseJsonSafe(row.reservation_json, {});
      for (const [item, count] of Object.entries(map ?? {})) {
        const n = Math.max(0, Number(count) || 0);
        if (n > 0) totals[item] = (totals[item] ?? 0) + n;
      }
    }
    return totals;
  }

  /** 校验出库申请是否会跌破其他挂起树的物资底线 */
  function checkWithdrawalAgainstFloor(worldId, { excludeRootId = null, storageItems = {}, requestedItems = {} }) {
    const reserved = getReservedItemTotals(worldId, { excludeRootId });
    const conflicts = [];
    for (const [item, want] of Object.entries(requestedItems ?? {})) {
      const floor = reserved[item] ?? 0;
      if (floor <= 0) continue;
      const avail = Math.max(0, (storageItems[item] ?? 0) - floor);
      if (want > avail) {
        conflicts.push({ item, requested: want, availableAfterReserve: avail, reservedByOthers: floor, totalInStorage: storageItems[item] ?? 0 });
      }
    }
    return { ok: conflicts.length === 0, reserved, conflicts };
  }

  // ============================================================
  // 可验证完成条件核对（ensure_stock vs mine_and_store）
  // ============================================================

  function verifyGoal(node, { inventoryCounts = {}, storageCounts = {}, verifiedDeposits = null } = {}) {
    const spec = node?.goalSpec;
    if (!spec || !spec.type) return { passed: true, remaining: 0, summary: '无额外数值验收条件' };

    if (spec.type === 'ensure_stock') {
      const item = spec.item;
      const target = Math.max(1, Number(spec.target) || 1);
      const total = (inventoryCounts[item] ?? 0) + (storageCounts[item] ?? 0);
      const remaining = Math.max(0, target - total);
      return {
        passed: remaining === 0,
        remaining,
        actual: total,
        target,
        summary: `库存目标 ${item} ≥ ${target}，当前背包+仓库共 ${total}（还差 ${remaining}）`,
      };
    }

    if (spec.type === 'mine_and_store') {
      const item = spec.item;
      const target = Math.max(1, Number(spec.target) || 1);
      const prevProgress = node.progress ?? {};
      const deposited = verifiedDeposits != null
        ? verifiedDeposits
        : (prevProgress.deposited_verified ?? 0);
      const inBag = prevProgress.mined_and_picked_up != null
        ? Math.max(0, prevProgress.mined_and_picked_up - deposited)
        : 0;
      const remainingToDeposit = Math.max(0, target - deposited);
      const remainingToMine = Math.max(0, remainingToDeposit - inBag);
      return {
        passed: remainingToDeposit === 0,
        remaining: remainingToDeposit,
        remainingToMine,
        depositedVerified: deposited,
        inBagFromTask: inBag,
        target,
        summary: `净采存入库目标 ${item} ×${target}：已核实入库 ${deposited}，背包待存 ${inBag}，还需入库 ${remainingToDeposit}（还需新采 ${remainingToMine}）`,
      };
    }

    return { passed: true, remaining: 0, summary: '已通过基础验收' };
  }

  /** 记录 mine_and_store 任务的核实增量（绝不把旧库存误算作本任务新增成果） */
  function recordVerifiedDeposit(taskId, { minedDelta = 0, depositedDelta = 0, now = Date.now() } = {}) {
    const node = getTask(taskId);
    if (!node) return null;
    const prev = node.progress ?? { mined_and_picked_up: 0, deposited_verified: 0 };
    const next = {
      ...prev,
      mined_and_picked_up: (prev.mined_and_picked_up ?? 0) + Math.max(0, Number(minedDelta) || 0),
      deposited_verified: (prev.deposited_verified ?? 0) + Math.max(0, Number(depositedDelta) || 0),
    };
    const target = node.goalSpec?.target ?? 0;
    if (target > 0) {
      next.remaining_to_deposit = Math.max(0, target - next.deposited_verified);
    }
    return transitionTask(taskId, { progress: next, now });
  }

  /** 渲染极简缩进任务树（用于注入 describeWorld，严格控制字符上限防 Token 爆炸） */
  function renderTaskTreeForPrompt(worldId, { maxChars = 420, now = Date.now() } = {}) {
    const active = listTasks(worldId, { includeTerminal: false });
    if (!active.length) return '';
    const { roots } = enrichDerived(active, now);

    const stateTag = (n) => {
      if (n.derivedState === 'waiting_children') return '等子任务';
      if (n.derivedState === 'ready') return '已到点待执行';
      if (n.status === 'running') return n.phase === 'recovering' ? '恢复核对中' : n.phase === 'verifying' ? '验收中' : '执行中';
      if (n.status === 'waiting') return n.reminderOnly ? `倒计时${n.remainingSeconds}s/仅提醒` : `倒计时${n.remainingSeconds}s`;
      if (n.status === 'awaiting_user') return '待玩家确认';
      if (n.status === 'paused') return '已暂停';
      return '排队';
    };

    const lines = [];
    const walk = (node, indent) => {
      const budget = node.parentId == null && node.llmCalls > 0 ? `(${node.llmCalls}/${node.maxLlmCalls}轮)` : '';
      const goalHint = node.goalSpec?.target && node.progress?.deposited_verified != null
        ? `[${node.progress.deposited_verified}/${node.goalSpec.target}]`
        : '';
      lines.push(`${'  '.repeat(indent)}- #${node.id}[${stateTag(node)}] ${node.title}${goalHint}${budget}`);
      for (const child of node.children) {
        if (!TERMINAL_STATUSES.has(child.status)) walk(child, indent + 1);
      }
    };
    for (const root of roots) walk(root, 0);

    const out = `任务树：\n${lines.join('\n')}`;
    if (out.length <= maxChars) return out;
    return out.slice(0, Math.max(0, maxChars - 16)) + '…(余项略)';
  }

  return {
    getTask,
    listTasks,
    getSubtreeIds,
    getChildren,
    enrichDerived,
    addTask,
    applyIntentUpdate,
    transitionTask,
    cascadeClose,
    pauseTree,
    resumeTree,
    pickNextRunnableLeaf,
    listDueWaitingTasks,
    recordRootLlmUsage,
    recordExecutionOutcome,
    checkBudget,
    lockFurnace,
    getFurnaceLock,
    listFurnaceLocks,
    releaseFurnaceLock,
    checkFurnaceAccess,
    getReservedItemTotals,
    checkWithdrawalAgainstFloor,
    verifyGoal,
    recordVerifiedDeposit,
    renderTaskTreeForPrompt,
  };
}
