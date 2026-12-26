// 双层复盘本 + 零 Token 技能客观统计 + 现场绑定待确认管理（confirmations / feedback_tickets / skill_stats）。
import { parseJsonSafe } from './db.js';

const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const REPEAT_FAIL_ALERT_THRESHOLD = 3;

function stableArgsKey(skill, args, reason) {
  let clean = '';
  try {
    const entries = Object.entries(args ?? {}).sort(([a], [b]) => a.localeCompare(b));
    clean = JSON.stringify(Object.fromEntries(entries));
  } catch {
    clean = String(args ?? '');
  }
  return `${skill}|${clean}|${reason ?? 'FAILED'}`;
}

/**
 * 第一层：零 Token 客观技能统计（记录调用次数、成功率、耗时、失败原因分布，并自动捕获同参数连续失败死循环）
 */
export function recordSkillMetric(db, { worldId, skill, args = {}, status, reason = null, durationMs = 0, taskId = null } = {}) {
  if (!db || !worldId || !skill) return null;
  const now = Date.now();
  const isOk = status === 'success';
  const isPartial = status === 'partial';
  const isFail = !isOk && !isPartial && status !== 'cancelled';

  const row = db.raw.prepare('SELECT * FROM skill_stats WHERE world_id = ? AND skill = ?').get(worldId, skill);
  const reasons = parseJsonSafe(row?.reasons_json, {});
  if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;

  const argsKey = (isFail || isPartial) ? stableArgsKey(skill, args, reason) : null;
  let repeatFailCount = 0;
  let repeatAlertCount = row?.repeat_alert_count ?? 0;
  let triggeredRepeatAlert = false;

  if (argsKey) {
    repeatFailCount = row?.last_failed_args_key === argsKey ? (row.repeat_fail_count ?? 0) + 1 : 1;
    if (repeatFailCount === REPEAT_FAIL_ALERT_THRESHOLD) {
      repeatAlertCount += 1;
      triggeredRepeatAlert = true;
    }
  } else if (isOk) {
    repeatFailCount = 0;
  } else {
    repeatFailCount = row?.repeat_fail_count ?? 0;
  }

  db.raw.prepare(
    `INSERT INTO skill_stats (
       world_id, skill, calls, successes, partials, failures, total_duration_ms,
       reasons_json, last_failed_args_key, repeat_fail_count, repeat_alert_count, updated_at
     ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(world_id, skill) DO UPDATE SET
       calls = skill_stats.calls + 1,
       successes = skill_stats.successes + excluded.successes,
       partials = skill_stats.partials + excluded.partials,
       failures = skill_stats.failures + excluded.failures,
       total_duration_ms = skill_stats.total_duration_ms + excluded.total_duration_ms,
       reasons_json = excluded.reasons_json,
       last_failed_args_key = excluded.last_failed_args_key,
       repeat_fail_count = excluded.repeat_fail_count,
       repeat_alert_count = excluded.repeat_alert_count,
       updated_at = excluded.updated_at`,
  ).run(
    worldId,
    skill,
    isOk ? 1 : 0,
    isPartial ? 1 : 0,
    isFail ? 1 : 0,
    Math.max(0, Math.round(Number(durationMs) || 0)),
    JSON.stringify(reasons),
    argsKey,
    repeatFailCount,
    repeatAlertCount,
    now,
  );

  // 同技能 + 同参数 + 同错误连续失败达到阈值 → 自动写一条零 Token 客观系统告警单
  if (triggeredRepeatAlert) {
    createFeedbackTicket(db, {
      worldId,
      type: 'skill_review',
      taskId,
      skill,
      rating: 1,
      category: 'loop_stuck',
      summary: `自动统计告警：${skill} 使用相同参数连续失败 ${repeatFailCount} 次（${reason ?? 'FAILED'}）`,
      reason: `同参数重复失败：${argsKey}`,
      suggestion: '建议检查该技能的失败反馈是否足够清晰、是否需要缓存黑名单或改进前置校验，避免模型反复重试空耗 Token。',
      stateSnapshot: { autoDetected: true, args, reason, repeatFailCount },
    });
  }

  return { repeatFailCount, triggeredRepeatAlert };
}

export function listSkillStats(db, worldId) {
  const rows = db.raw.prepare(
    'SELECT * FROM skill_stats WHERE world_id = ? ORDER BY failures DESC, calls DESC, skill ASC',
  ).all(worldId);
  return rows.map((r) => {
    const calls = r.calls || 0;
    return {
      skill: r.skill,
      calls,
      successes: r.successes,
      partials: r.partials,
      failures: r.failures,
      successRate: calls ? Math.round((r.successes / calls) * 1000) / 10 : 0,
      avgDurationMs: calls ? Math.round(r.total_duration_ms / calls) : 0,
      reasons: parseJsonSafe(r.reasons_json, {}),
      repeatFailCount: r.repeat_fail_count,
      repeatAlertCount: r.repeat_alert_count,
      updatedAt: r.updated_at,
    };
  });
}

/**
 * 第二层：结构化工单与 AI 复盘本（termination / confirmation / skill_review）
 * 相同 worldId + type + skill + category + reason 自动合并计数，不刷屏。
 */
export function createFeedbackTicket(
  db,
  {
    worldId,
    type = 'skill_review',
    taskId = null,
    skill = null,
    rating = null,
    category = 'bad_design',
    summary,
    reason,
    suggestion = '',
    stateSnapshot = null,
  },
) {
  const now = Date.now();
  const cleanType = ['termination', 'confirmation', 'skill_review'].includes(type) ? type : 'skill_review';
  const cleanCategory = String(category || 'bad_design').slice(0, 48);
  const cleanReason = String(reason || summary || '未说明原因').slice(0, 400);
  const cleanSummary = String(summary || cleanReason).slice(0, 200);
  const dedupKey = `${cleanType}|${skill ?? ''}|${cleanCategory}|${cleanReason.slice(0, 100)}`;

  const existing = db.raw.prepare(
    'SELECT * FROM feedback_tickets WHERE world_id = ? AND dedup_key = ? AND resolved = 0 ORDER BY id DESC LIMIT 1',
  ).get(worldId, dedupKey);

  if (existing) {
    db.raw.prepare(
      `UPDATE feedback_tickets
       SET occurrences = occurrences + 1,
           task_id = COALESCE(?, task_id),
           rating = COALESCE(?, rating),
           suggestion = CASE WHEN length(?) > length(suggestion) THEN ? ELSE suggestion END,
           state_snapshot_json = COALESCE(?, state_snapshot_json),
           updated_at = ?
       WHERE id = ?`,
    ).run(
      taskId,
      rating,
      suggestion,
      suggestion,
      stateSnapshot ? JSON.stringify(stateSnapshot) : null,
      now,
      existing.id,
    );
    return hydrateTicket(db.raw.prepare('SELECT * FROM feedback_tickets WHERE id = ?').get(existing.id));
  }

  const info = db.raw.prepare(
    `INSERT INTO feedback_tickets (
       world_id, type, task_id, skill, rating, category, dedup_key, occurrences,
       summary, reason, suggestion, state_snapshot_json, resolved, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    worldId,
    cleanType,
    taskId,
    skill,
    rating != null ? Math.max(1, Math.min(5, Math.round(Number(rating)))) : null,
    cleanCategory,
    dedupKey,
    cleanSummary,
    cleanReason,
    String(suggestion || '').slice(0, 600),
    stateSnapshot ? JSON.stringify(stateSnapshot) : null,
    now,
    now,
  );
  return hydrateTicket(db.raw.prepare('SELECT * FROM feedback_tickets WHERE id = ?').get(info.lastInsertRowid));
}

function hydrateTicket(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    type: row.type,
    taskId: row.task_id,
    skill: row.skill,
    rating: row.rating,
    category: row.category,
    occurrences: row.occurrences,
    summary: row.summary,
    reason: row.reason,
    suggestion: row.suggestion,
    stateSnapshot: parseJsonSafe(row.state_snapshot_json, null),
    resolved: Boolean(row.resolved),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listFeedbackTickets(db, worldId, { type = null, includeResolved = true, limit = 100 } = {}) {
  const clauses = ['world_id = ?'];
  const params = [worldId];
  if (type) {
    clauses.push('type = ?');
    params.push(type);
  }
  if (!includeResolved) clauses.push('resolved = 0');
  params.push(limit);
  const rows = db.raw.prepare(
    `SELECT * FROM feedback_tickets WHERE ${clauses.join(' AND ')} ORDER BY resolved ASC, updated_at DESC LIMIT ?`,
  ).all(...params);
  return rows.map(hydrateTicket);
}

export function resolveFeedbackTicket(db, ticketId, resolved = true) {
  db.raw.prepare('UPDATE feedback_tickets SET resolved = ?, updated_at = ? WHERE id = ?').run(resolved ? 1 : 0, Date.now(), ticketId);
  return hydrateTicket(db.raw.prepare('SELECT * FROM feedback_tickets WHERE id = ?').get(ticketId));
}

/** 一键导出 Markdown 复盘报告（客观技能统计 + AI 工单与建议） */
export function exportTicketsMarkdown(db, worldId) {
  const stats = listSkillStats(db, worldId);
  const tickets = listFeedbackTickets(db, worldId, { includeResolved: true, limit: 200 });
  const lines = [
    `# McAgent 技能客观统计与 AI 复盘工单`,
    `- 世界档案：\`${worldId}\``,
    `- 导出时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
    '',
    '## 一、客观技能统计（自动采集，零 Token）',
    '| 技能 | 调用 | 成功 | 部分 | 失败 | 成功率 | 平均耗时 | 重复失败告警 | 主要失败原因 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ];
  if (!stats.length) {
    lines.push('| （暂无调用记录） | 0 | 0 | 0 | 0 | - | - | 0 | - |');
  } else {
    for (const s of stats) {
      const topReasons = Object.entries(s.reasons)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k}×${v}`)
        .join(', ') || '-';
      lines.push(`| \`${s.skill}\` | ${s.calls} | ${s.successes} | ${s.partials} | ${s.failures} | ${s.successRate}% | ${s.avgDurationMs}ms | ${s.repeatAlertCount} | ${topReasons} |`);
    }
  }

  lines.push('', '## 二、AI 终止工单、待确认记录与 Skill 评语');
  if (!tickets.length) {
    lines.push('（暂无工单或复盘记录）');
  } else {
    for (const t of tickets) {
      const statusTag = t.resolved ? '✅已解决' : '🟡待处理';
      const ratingTag = t.rating != null ? `评分 ${t.rating}/5` : '';
      const skillTag = t.skill ? `技能 \`${t.skill}\`` : '';
      lines.push(
        `### #${t.id} [${t.type}] ${statusTag} ${t.summary}（出现 ${t.occurrences} 次）`,
        `- 分类：\`${t.category}\` ${skillTag} ${ratingTag}`.trim(),
        `- 原因：${t.reason}`,
        ...(t.suggestion ? [`- 建议：${t.suggestion}`] : []),
        '',
      );
    }
  }
  return lines.join('\n');
}

// ============================================================
// 现场绑定待确认请求（player + task_id + dimension + pos + block + expires_at）
// ============================================================

function hydrateConfirmation(row) {
  if (!row) return null;
  return {
    id: row.id,
    worldId: row.world_id,
    taskId: row.task_id,
    player: row.player,
    dimension: row.dimension,
    pos: parseJsonSafe(row.pos_json, null),
    blockName: row.block_name,
    riskLevel: row.risk_level,
    question: row.question,
    status: row.status,
    expiresAt: row.expires_at,
    expired: row.status === 'pending' && row.expires_at <= Date.now(),
    resolvedReply: row.resolved_reply,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createConfirmation(
  db,
  {
    worldId,
    taskId = null,
    player,
    dimension = 'overworld',
    pos = null,
    blockName = null,
    riskLevel = 'medium',
    question,
    ttlMs = DEFAULT_CONFIRMATION_TTL_MS,
  },
) {
  const now = Date.now();
  const expiresAt = now + Math.max(10_000, Number(ttlMs) || DEFAULT_CONFIRMATION_TTL_MS);
  const info = db.raw.prepare(
    `INSERT INTO confirmations (
       world_id, task_id, player, dimension, pos_json, block_name, risk_level,
       question, status, expires_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
  ).run(
    worldId,
    taskId,
    player || '玩家',
    String(dimension).replace(/^minecraft:/, ''),
    pos ? JSON.stringify({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }) : null,
    blockName ?? null,
    riskLevel || 'medium',
    String(question || '存在风险操作，是否继续？'),
    expiresAt,
    now,
    now,
  );
  return hydrateConfirmation(db.raw.prepare('SELECT * FROM confirmations WHERE id = ?').get(info.lastInsertRowid));
}

export function listPendingConfirmations(db, worldId, { now = Date.now() } = {}) {
  // 自动将超时的待确认标为 expired
  db.raw.prepare(
    `UPDATE confirmations SET status = 'expired', updated_at = ? WHERE world_id = ? AND status = 'pending' AND expires_at <= ?`,
  ).run(now, worldId, now);
  const rows = db.raw.prepare(
    `SELECT * FROM confirmations WHERE world_id = ? AND status = 'pending' ORDER BY id DESC`,
  ).all(worldId);
  return rows.map(hydrateConfirmation);
}

/**
 * 核验并兑现一条待确认请求：
 * - 检查是否已过期、玩家是否匹配
 * - 若绑定了维度/坐标/方块名且传入了 bot，执行前再次核对现场方块，防止一句“可以”误批另一件事！
 */
export function verifyAndResolveConfirmation(db, { confirmationId, player = null, approved = true, reply = '', bot = null, now = Date.now() }) {
  const row = db.raw.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmationId);
  if (!row) return { ok: false, reason: 'NOT_FOUND', message: `未找到确认单 #${confirmationId}` };
  const conf = hydrateConfirmation(row);
  if (conf.status !== 'pending') {
    return { ok: false, reason: 'ALREADY_RESOLVED', message: `确认单 #${confirmationId} 已处理（状态：${conf.status}）`, confirmation: conf };
  }
  if (conf.expiresAt <= now) {
    db.raw.prepare(`UPDATE confirmations SET status = 'expired', updated_at = ? WHERE id = ?`).run(now, confirmationId);
    return { ok: false, reason: 'EXPIRED', message: `确认单 #${confirmationId} 已过期，请重新核对现场`, confirmation: { ...conf, status: 'expired' } };
  }
  if (player && conf.player && conf.player !== '玩家' && player !== conf.player) {
    return { ok: false, reason: 'PLAYER_MISMATCH', message: `确认单 #${confirmationId} 绑定玩家 ${conf.player}，不能由 ${player} 代批`, confirmation: conf };
  }

  // 批准执行前二次核对现场维度与方块
  if (approved && bot?.entity) {
    const curDim = String(bot.game?.dimension ?? 'overworld').replace(/^minecraft:/, '');
    if (conf.dimension && curDim !== conf.dimension) {
      return { ok: false, reason: 'DIMENSION_MISMATCH', message: `确认单绑定维度 ${conf.dimension}，当前已在 ${curDim}，拒绝执行`, confirmation: conf };
    }
    if (conf.pos && conf.blockName && typeof bot.blockAt === 'function') {
      const actual = bot.blockAt({ x: conf.pos.x, y: conf.pos.y, z: conf.pos.z, floored: () => conf.pos }) ?? null;
      // 兼容 Vec3 坐标对象
      const liveBlock = actual ?? (bot.entity.position?.constructor ? bot.blockAt(new bot.entity.position.constructor(conf.pos.x, conf.pos.y, conf.pos.z)) : null);
      if (liveBlock && liveBlock.name !== conf.blockName) {
        db.raw.prepare(`UPDATE confirmations SET status = 'stale', resolved_reply = ?, updated_at = ? WHERE id = ?`)
          .run(`现场方块已变为 ${liveBlock.name}`, now, confirmationId);
        return {
          ok: false,
          reason: 'BLOCK_CHANGED',
          message: `现场 (${conf.pos.x},${conf.pos.y},${conf.pos.z}) 原为 ${conf.blockName}，现已变为 ${liveBlock.name}，原确认失效`,
          confirmation: { ...conf, status: 'stale' },
        };
      }
    }
  }

  const nextStatus = approved ? 'approved' : 'rejected';
  db.raw.prepare('UPDATE confirmations SET status = ?, resolved_reply = ?, updated_at = ? WHERE id = ?')
    .run(nextStatus, String(reply || ''), now, confirmationId);
  return {
    ok: true,
    approved,
    confirmation: hydrateConfirmation(db.raw.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmationId)),
  };
}
