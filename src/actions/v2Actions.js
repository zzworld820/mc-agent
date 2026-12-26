// v2 意图式任务树与复盘工具：
// - AI 只提交意图（新增节点、改目标/优先级/等待秒数、申请暂停/恢复/取消、发起现场确认、主动终止并提工单、静默记录低分复盘），
// - 绝不允许 AI 直接将任务改为 done 或解除安全限制（验收与状态流转由本地调度器负责）。
import { fail } from './result.js';
import { getActiveV2 } from '../v2/scheduler.js';

function requireV2(ctx) {
  const v2 = ctx?.v2 ?? getActiveV2();
  if (!v2) fail('V2_UNAVAILABLE', 'v2 任务调度器尚未初始化');
  return v2;
}

/** @type {import('./index.js').Action[]} */
export const v2Actions = [
  {
    name: 'queue_add',
    label: '新增任务或子任务',
    category: 'planner',
    isAsync: false,
    description:
      '向持久化任务树新增一个顶层任务或子任务（支持 parent_id 嵌套，最多 4 层；支持 wait_seconds 精确到秒的定时等待；支持 goal_spec 可验证验收目标与 reservation 挂起物资底线）。瞬间完成，可与第一步技能同轮并发调用。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '简短业务目标标题（如“合成一套铁装备”“烧 16 个铁锭”“补齐石镐和梯子”）' },
        detail: { type: 'string', description: '可选：补充说明、验收要点或下一步计划' },
        parent_id: { type: 'number', description: '可选：父任务 ID（留空则为顶层任务；挂子任务时父任务自动进入等子任务状态）' },
        priority: { type: 'number', description: '可选：优先级 1（高）~4（低），默认 3' },
        wait_seconds: { type: 'number', description: '可选：等待秒数（精确到秒，如烧炼/作物成熟/定时提醒）' },
        goal_spec: {
          type: 'object',
          description: '可选：可验证完成条件，例如 {"type":"ensure_stock","item":"coal","target":64} 或 {"type":"mine_and_store","item":"coal","target":64}',
        },
        reservation: {
          type: 'object',
          description: '可选：挂起时需要为本任务树保留的仓库物资底线，如 {"cobblestone":8,"coal":4}',
        },
      },
      required: ['title'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const node = v2.tree.addTask({
        worldId: v2.worldId,
        parentId: input.parent_id ?? null,
        owner: ctx.player ?? null,
        isWhisper: Boolean(ctx.isWhisper),
        title: input.title,
        detail: input.detail ?? '',
        priority: input.priority ?? 3,
        waitSeconds: input.wait_seconds ?? null,
        goalSpec: input.goal_spec ?? null,
        reservation: input.reservation ?? null,
      });
      if (v2.activeTaskNodeId == null && node.status === 'pending') {
        v2.activeTaskNodeId = node.id;
      }
      const waitTag = node.status === 'waiting' ? `，已挂 ${Math.round((node.wakeAt - Date.now()) / 1000)} 秒定时器` : '';
      return {
        message: `已登记任务 #${node.id}「${node.title}」${node.parentId ? `（父任务 #${node.parentId}，深度 ${node.depth}）` : '（顶层）'}${waitTag}`,
        data: { task: node },
      };
    },
  },

  {
    name: 'queue_update_intent',
    label: '更新任务意图/优先级/倒计时',
    category: 'planner',
    isAsync: false,
    description:
      '对已有任务提交调整意图：合并/改写目标、调整优先级、续设等待秒数、设置挂起物资底线，或请求暂停/恢复。注意：不能用本工具直接标记任务完成（完成必须由本地调度器核验）。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: '要调整的任务 ID' },
        title: { type: 'string', description: '可选：新标题（用于整合重叠任务）' },
        detail: { type: 'string', description: '可选：新说明' },
        priority: { type: 'number', description: '可选：新优先级 1~4' },
        wait_seconds: { type: 'number', description: '可选：新的等待倒计时（秒）' },
        reservation: { type: 'object', description: '可选：更新物资底线预留（传 null 清除）' },
        request_action: { type: 'string', enum: ['pause', 'resume'], description: '可选：请求暂停或恢复该任务' },
      },
      required: ['task_id'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const updated = v2.tree.applyIntentUpdate(Number(input.task_id), {
        title: input.title,
        detail: input.detail,
        priority: input.priority,
        waitSeconds: input.wait_seconds,
        reservation: input.reservation,
        requestAction: input.request_action ?? null,
      });
      return {
        message: `已更新任务 #${updated.id}「${updated.title}」（状态：${updated.status}）`,
        data: { task: updated },
      };
    },
  },

  {
    name: 'queue_cancel',
    label: '取消任务（级联子任务）',
    category: 'planner',
    isAsync: false,
    description: '当旧任务与玩家新指令冲突、被替代或已过时时，申请取消该任务并自动级联取消其所有未完成子任务，同时释放预留底线。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: '要取消的任务 ID' },
        reason: { type: 'string', description: '取消原因' },
      },
      required: ['task_id'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const ids = v2.tree.cascadeClose(Number(input.task_id), {
        status: 'cancelled',
        reason: input.reason || '被新任务替代或取消',
      });
      if (!ids.length) fail('NOT_FOUND', `未找到任务 #${input.task_id}`);
      if (ids.includes(v2.activeTaskNodeId)) v2.activeTaskNodeId = null;
      return {
        message: `已取消任务 #${input.task_id} 及其 ${Math.max(0, ids.length - 1)} 个子任务`,
        data: { cancelled_ids: ids },
      };
    },
  },

  {
    name: 'ask_user_confirmation',
    label: '挂起任务并发起现场确认',
    category: 'planner',
    isAsync: false,
    description:
      '当遇到需要破坏现有/疑似玩家方块，或评估路线/战斗不够稳存在明显致死风险时调用：将任务挂起为 awaiting_user，绑定玩家/维度/坐标/方块/有效期并记入后台，随后直接用自然口语向玩家说清风险并征求回复。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: '可选：需要挂起等待确认的任务 ID' },
        question: { type: 'string', description: '要向玩家问清楚的具体问题与风险说明' },
        risk_level: { type: 'string', enum: ['low', 'medium', 'high', 'lethal'], description: '风险等级：low / medium / high / lethal' },
        pos: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
          description: '可选：绑定的现场方块坐标',
        },
        block_name: { type: 'string', description: '可选：绑定的现场方块英文 ID（如 cobblestone），批准执行前会再次核对' },
        ttl_seconds: { type: 'number', description: '可选：确认有效期（秒），默认 300 秒' },
      },
      required: ['question'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const taskId = input.task_id != null ? Number(input.task_id) : v2.activeTaskNodeId;
      if (taskId != null && v2.tree.getTask(taskId)) {
        v2.tree.transitionTask(taskId, { status: 'awaiting_user', reason: input.question });
        if (v2.activeTaskNodeId === taskId) v2.activeTaskNodeId = null;
      }
      const conf = v2.createConfirmation({
        taskId,
        player: ctx.player ?? '玩家',
        pos: input.pos ?? null,
        blockName: input.block_name ?? null,
        riskLevel: input.risk_level ?? 'high',
        question: input.question,
        ttlMs: (Number(input.ttl_seconds) || 300) * 1000,
      });
      v2.createTicket({
        type: 'confirmation',
        taskId,
        category: 'high_risk',
        summary: `待玩家确认：${String(input.question).slice(0, 80)}`,
        reason: `风险等级 ${conf.riskLevel}${conf.blockName ? `，涉及方块 ${conf.blockName}` : ''}`,
        suggestion: '等待玩家语音/文字回复后由 AI 二次核验现场再决断。',
      });
      return {
        message: `已登记现场确认单 #${conf.id} 并挂起任务，请直接用简短自然的口语向玩家说明情况并询问。`,
        data: { confirmation: conf },
      };
    },
  },

  {
    name: 'resolve_confirmation',
    label: '核验并处理玩家确认回复',
    category: 'planner',
    isAsync: false,
    description: '当玩家回复了此前的待确认询问（同意/拒绝）时调用：自动核验有效期、玩家身份及现场方块是否变化，防止一句“可以”误批他事。',
    parameters: {
      type: 'object',
      properties: {
        confirmation_id: { type: 'number', description: '待确认单 ID' },
        approved: { type: 'boolean', description: '玩家是否同意继续执行（true=同意，false=拒绝）' },
        reply: { type: 'string', description: '玩家回复摘要' },
      },
      required: ['confirmation_id', 'approved'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const res = v2.resolveConfirmation({
        confirmationId: Number(input.confirmation_id),
        player: ctx.player ?? null,
        approved: Boolean(input.approved),
        reply: input.reply ?? '',
      });
      if (!res.ok) fail(res.reason ?? 'CONFIRMATION_INVALID', res.message, { data: res });
      const taskId = res.confirmation.taskId;
      if (taskId != null && v2.tree.getTask(taskId)) {
        if (res.approved) {
          v2.tree.transitionTask(taskId, { status: 'pending', reason: '玩家已现场确认，继续执行' });
        } else {
          v2.tree.cascadeClose(taskId, { status: 'cancelled', reason: '玩家拒绝风险操作' });
        }
      }
      return {
        message: res.approved
          ? `确认单 #${res.confirmation.id} 现场核验通过，任务已解除挂起可继续执行。`
          : `确认单 #${res.confirmation.id} 已按玩家意见取消对应任务。`,
        data: res,
      };
    },
  },

  {
    name: 'terminate_task',
    label: '主动终止无解任务并提交后台工单',
    category: 'planner',
    isAsync: false,
    description:
      '行使 AI 任务终止权：当现有 Skill 无法逻辑闭环（缺能力），或反复尝试多轮依然无解、想不出替代路子时调用。会级联终止该任务分支并向后台写入结构化工单，随后用自然口语简短告知玩家。',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'number', description: '可选：要终止的任务 ID（留空则记录独立终止工单）' },
        category: {
          type: 'string',
          enum: ['missing_skill', 'high_risk', 'loop_stuck', 'bad_design', 'poor_feedback'],
          description: '终止分类：missing_skill（缺能力）/ high_risk（战力或风险断层）/ loop_stuck（反复失败无解）等',
        },
        summary: { type: 'string', description: '一句话总结为什么终止' },
        reason: { type: 'string', description: '详细卡点原因与已尝试方案' },
        suggestion: { type: 'string', description: '给开发者的具体能力补全或改进建议' },
        skill: { type: 'string', description: '可选：相关卡壳技能名' },
      },
      required: ['category', 'summary', 'reason'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const taskId = input.task_id != null ? Number(input.task_id) : v2.activeTaskNodeId;
      let closedIds = [];
      if (taskId != null && v2.tree.getTask(taskId)) {
        closedIds = v2.tree.cascadeClose(taskId, { status: 'terminated', reason: input.summary });
        if (closedIds.includes(v2.activeTaskNodeId)) v2.activeTaskNodeId = null;
      }
      const ticket = v2.createTicket({
        type: 'termination',
        taskId,
        skill: input.skill ?? null,
        category: input.category,
        summary: input.summary,
        reason: input.reason,
        suggestion: input.suggestion ?? '',
      });
      return {
        message: `已终止任务并提交后台工单 #${ticket.id}（${ticket.summary}），请用自然口语简短告知玩家。`,
        data: { ticket, terminated_ids: closedIds },
      };
    },
  },

  {
    name: 'report_skill_feedback',
    label: '静默提交 Skill 体验复盘（仅低分/踩坑用）',
    category: 'planner',
    isAsync: false,
    description:
      '静默把难用、易误用或报错不清的 Skill 体验评语写入后台复盘本（不向游戏公屏或语音播报）。防废 Token 护栏：正常顺手的调用不要打分，仅在评分 ≤ 3 分、踩坑、绕大弯或发现描述陷阱时顺手调用。',
    parameters: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: '涉及的技能英文名（如 mine_blocks、smart_craft）' },
        rating: { type: 'number', description: '体验评分 1~3（仅低分踩坑时记录）' },
        category: {
          type: 'string',
          enum: ['misuse_trap', 'bad_design', 'missing_skill', 'poor_feedback', 'loop_stuck'],
          description: '问题类型',
        },
        summary: { type: 'string', description: '简短问题标题' },
        reason: { type: 'string', description: '为什么给低分、当时踩了什么坑' },
        suggestion: { type: 'string', description: '站在使用者视角的具体改进建议' },
      },
      required: ['skill', 'rating', 'category', 'reason'],
    },
    run(ctx, input = {}) {
      const v2 = requireV2(ctx);
      const rating = Math.max(1, Math.min(5, Math.round(Number(input.rating) || 2)));
      const ticket = v2.createTicket({
        type: 'skill_review',
        taskId: v2.activeTaskNodeId,
        skill: input.skill,
        rating,
        category: input.category,
        summary: input.summary || `${input.skill} 评分 ${rating}/5：${String(input.reason).slice(0, 60)}`,
        reason: input.reason,
        suggestion: input.suggestion ?? '',
      });
      return {
        message: `已静默记录技能复盘 #${ticket.id}（累计出现 ${ticket.occurrences} 次）。`,
        data: { ticket },
      };
    },
  },
];
