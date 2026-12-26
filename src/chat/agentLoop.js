import { nextEffort } from './effort.js';
// Agent 循环：让大模型“边想边做”。这是 NPC 从聊天机器人变成 Agent 的核心。
//
//   ┌─> 把对话 + 工具清单发给大模型
//   │      │
//   │      ├─ 它直接回了一句话 ──────────────> 结束，把这句话回给玩家
//   │      │
//   │      └─ 它说“请调用 find_block(oak_log)”
//   │             │
//   │             ▼
//   │      我们真的去执行这个动作，得到结果“oak_log 在 (12, 64, -3)，5 格”
//   │             │
//   └──── 把“它的要求”和“执行结果”都追加进对话，再问它一次
//
// 这就是经典的 ReAct 模式：想一步（Reason）→ 做一步（Act）→ 看结果 → 再想。
// 大模型自己不会动手，它只会“提要求”；真正动手的是我们的代码（actions/）。
//
// 耗时的动作（砍树、走路）会在后台跑，工具立刻返回“已开始”。干完后，
// chatHandler 会把“任务结果”作为一条新消息再跑一次这个循环，大模型就能接着做下一步。
import { createLogger } from '../logger.js';
import { chatCompletion } from './llm.js';

const log = createLogger('agent');

// 一次思考最多来回几轮，防止大模型一直调用工具停不下来（也防止烧钱）
const MAX_ROUNDS = 6;

// 大模型偶尔会“嘴上答应、手上不动”：回复“这就去”“跟着你呢”，却没调用任何工具，游戏里什么也不会发生。
// 回复里有这类“答应要做”的说法、但这次思考一个工具都没调用 → 提醒它一次（自我检查，Agent 里常见的“反思”技巧）
const PROMISE_PATTERN = /(这就|马上去|马上就|我去|跟着你|跟上|在路上|开始砍|开始挖|砍着呢|挖着呢|送过去)/;
// 过滤疑问/反问和否定句（「没跟上」「要我去弄吗？」），避免正常聊天误触发重问
function looksLikeUnfulfilledPromise(text) {
  const s = String(text ?? '').trim();
  if (!s || /[？?]$|吗[？?～!！]*$/.test(s)) return false;
  if (/没跟上|跟不上|不要跟|不用跟|不打|不去|歇会儿|坐下|休息/.test(s)) return false;
  return PROMISE_PATTERN.test(s);
}
const PROMISE_NUDGE =
  '（系统检查：你刚才的回复像是答应要去做事，但你没有调用任何工具，游戏里什么都不会发生。' +
  '如果确实要做，现在就调用对应的工具；如果其实不需要动手，就把回复原样再说一遍。）';

/**
 * @param {object} params
 * @param {object} params.llm       config.llm
 * @param {object} params.actions   createActionRegistry() 的返回值
 * @param {object[]} params.messages 已拼好的对话（system + 历史 + 本次消息）
 * @param {{ player: string, isWhisper: boolean }} params.context 谁在跟 NPC 说话
 * @returns {Promise<string>} 最终要回给玩家的话
 */
export async function runAgentLoop({ llm, actions, messages, context, getSystem }) {
  // 复制一份，循环里追加的工具消息只在这一次思考中有效，不污染外面
  const conversation = [...messages];
  let usedTools = false;
  let nudged = false;
  let retried = false;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (context?.signal?.aborted) return '';
    if (getSystem) conversation[0] = { role: 'system', content: getSystem() };
    const answer = await chatCompletion(llm, conversation, actions.toolDefinitions);
    // 累计本轮及对应根任务的模型调用与 Token 消耗（用于预算控制与 Web 账单展示）
    if (answer.usage && context) {
      context.usage ??= { calls: 0, promptTokens: 0, completionTokens: 0 };
      context.usage.calls += 1;
      context.usage.promptTokens += Number(answer.usage.prompt_tokens) || 0;
      context.usage.completionTokens += Number(answer.usage.completion_tokens) || 0;
      const rootRef = context.v2TaskNodeId ?? actions?.v2?.activeTaskNodeId;
      if (rootRef != null && actions?.v2?.tree) {
        try {
          actions.v2.tree.recordRootLlmUsage(rootRef, {
            promptTokens: Number(answer.usage.prompt_tokens) || 0,
            completionTokens: Number(answer.usage.completion_tokens) || 0,
          });
        } catch {}
      }
    }

    // 被截断的调用可能缺失坐标，不能按默认参数执行。
    const truncated = answer.finishReason === 'length';
    if (answer.finishReason === 'content_filter') return '模型拦截了这次回复，已停止。';
    if (truncated || (!answer.text && !answer.toolCalls.length)) {
      if (retried || round === MAX_ROUNDS) {
        return truncated ? '模型输出被截断，已暂停后续操作。' : '模型连续返回空结果，已暂停后续操作。';
      }
      retried = true;
      log.warn(truncated ? '模型输出截断，重试一次' : '模型回复为空，重试一次');
      conversation.push({ role:'user', content:'请根据已有结果直接调用下一项必要工具，或简短回答。不要重复执行已完成的动作。' });
      continue;
    }

    // 没要求调用工具 = 想好了，直接回复
    if (answer.toolCalls.length === 0) {
      const text = answer.text;
      if (!usedTools && !nudged && looksLikeUnfulfilledPromise(text)) {
        nudged = true;
        log.warn(`大模型说“${text}”却没调用工具，提醒它一次`);
        conversation.push(answer.message);
        conversation.push({ role: 'user', content: PROMISE_NUDGE });
        continue;
      }
      return text;
    }
    usedTools = true;

    // 协议要求：先把“它要调用工具”的那条消息原样放回对话……
    conversation.push(answer.message);

    // ……再逐个执行，每个结果用 role: 'tool' + 对应的 tool_call_id 告诉它
    for (const call of answer.toolCalls) {
      const name = call.function.name;
      const args = parseArguments(call.function.arguments);
      if (!args) {
        log.warn(`忽略参数不完整的工具调用 ${name}`);
        return '工具参数不完整，已暂停操作。';
      }
      // 参数只沿当前任务回调传递，避免把另一位玩家的房型带进来。
      if (context?.building && !args.plan_id && ['scan_terrain','query_terrain','analyze_terrain','plan_site','prepare_site','clear_site','level_ground','verify_site','build_shelter'].includes(name)) {
        const { blueprint, rotation } = context.building;
        if (args.blueprint && args.blueprint !== blueprint) return '房型与刚才选定的蓝图不一致，请重新选址。';
        args.blueprint = blueprint;
        args.rotation ??= rotation;
      }
      if (context?.signal?.aborted) return '';
      const outcome = await actions.runDetailed(name, args, context);
      if (llm.adaptive!==false && ['failed','partial'].includes(outcome.status)) {
        llm={...llm,effort:nextEffort(llm.effort,outcome)};
      }
      const result = JSON.stringify(outcome);
      log.info(`执行动作 ${name}(${JSON.stringify(args)}) → ${result.slice(0, 400).replace(/\n/g, ' | ')}`);
      // 后台任务完成后由 onFinish 串行续做，避免同时轮询 skill_result。
      if (outcome.status === 'started') {
        if (context) {
          context.startedAction = { skill: name, args, llmText: answer.text?.trim() || '' };
        }
        if (context?.turn) {
          context.startedId=outcome.task_id;
          context.turn.effort=llm.effort;
        }
        return outcome.message;
      }
      conversation.push({ role: 'tool', tool_call_id: call.id, content: result });
    }
  }

  log.warn(`超过 ${MAX_ROUNDS} 轮还没给出回复，强制结束`);
  return '我有点手忙脚乱，你再说一遍？';
}

function parseArguments(rawArguments) {
  try {
    const args = JSON.parse(rawArguments);
    return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
  } catch {
    return null;
  }
}
