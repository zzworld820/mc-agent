import { classifyEffort, nextEffort, feedbackHint } from './effort.js';
// 聊天能力：听玩家说话 / 收到任务结果 / 收到 Web 控制台指令 → 交给 Agent 循环思考 → 回复游戏与面板。
import { createLogger } from '../logger.js';
import { isDeepSeekFlash } from './llm.js';
import { runAgentLoop } from './agentLoop.js';
import { ConversationMemory } from './memory.js';
import { buildSystemPrompt, describeWorld } from './persona.js';
import { onFurnaceReady } from '../autonomy/skills/smelt.js';
import { humanizeTaskStart } from '../voice/speechStyle.js';

const log = createLogger('chat');

// Minecraft 单条聊天上限 256 字符，留点余量
const MAX_CHAT_LENGTH = 200;
// 连发多条之间的间隔，太快会被服务器当成刷屏踢掉
const SEND_INTERVAL_MS = 600;
// 没有玩家插话时，最多连续自动做多少步（正常推进最多 24 步；连续失败 5 次提前熔断，防死循环烧 Token）
const MAX_AUTO_STEPS = 24;
const MAX_CONSECUTIVE_FAILS = 5;
// 保留最近多少条聊天与系统事件供 Web 面板展示
const MAX_CHAT_FEED = 80;
// “停下”类的话不用等大模型思考（要 1~3 秒），先立刻停住
const STOP_PATTERN = /(停下|停止|别动|站住|别跟|不要跟|不用跟|算了|不用了|别挖|别砍|别打|\bstop\b)|^停/i;

/**
 * 识别 Minecraft 服务端 OP 指令广播（原始格式 [玩家: 提示...]，mineflayer 会解析为 chat 事件且以 ] 结尾）。
 * 过滤掉这类系统广播，避免把管理员切生存/传送等提示误当作玩家对话交给大模型。
 */
export function isServerCommandFeedback(message) {
  const trimmed = String(message ?? '').trim();
  return trimmed.endsWith(']') && !trimmed.includes('[');
}

/**
 * 创建聊天能力。返回的 attach(bot) 在每次（重新）进服时调用。
 * 记忆放在 attach 外面，所以断线重连后 NPC 还记得之前聊过什么。
 */
export function createChatHandler({ npc, llm, actions }) {
  const memory = new ConversationMemory(npc.memorySize);
  const systemPrompt = buildSystemPrompt(npc.name,npc.allowTerrainLLM);
  let bot = null;
  let queue = Promise.resolve(); // 简单的串行队列
  const turns=new Map(); // 以任务编号保存目标，避免中途的闲聊覆盖待续步骤。
  let thinking = false;
  let feedId = 1;
  const chatFeed = [];
  const feedListeners = new Set();
  const replyListeners = new Set();

  function notifyAssistantReply(payload) {
    for (const listener of replyListeners) {
      try {
        listener(payload);
      } catch {
        // 忽略语音/外部监听器错误
      }
    }
  }

  if (!llm.apiKey) {
    log.warn('没有配置 LLM_API_KEY：NPC 能进服，但只会回一句固定的话。');
  }

  function pushFeed(entry) {
    const item = {
      id: feedId++,
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      ts: Date.now(),
      ...entry,
    };
    chatFeed.push(item);
    if (chatFeed.length > MAX_CHAT_FEED) chatFeed.shift();
    for (const listener of feedListeners) {
      try {
        listener(item);
      } catch {
        // 忽略监听器错误
      }
    }
    return item;
  }

  // 后台任务干完了 → 让大模型看结果、决定下一步
  actions.tasks.onFinish((outcome) => enqueue(() => handleTaskResult(outcome)));

  // 熔炉烧炼到点提醒 → 进串行队列；忙着干别的活绝不打断（状态栏常驻待取），空闲时立刻通知 AI 收炉
  onFurnaceReady((job) => enqueue(() => handleFurnaceReady(job)));

  // v2 持久化定时器唤醒（重启后仍生效的熔炉锁 / 等待任务节点到期）与急停态仅提醒通知
  actions.v2?.onWake?.((payload) => enqueue(() => handleV2Wake(payload)));
  actions.v2?.onReminder?.((payload) => enqueue(() => handleV2Reminder(payload)));

  function attach(newBot) {
    bot = newBot;

    // 公屏聊天
    bot.on('chat', (username, message) => {
      if (username === bot.username) return; // 忽略自己说的话
      if (isServerCommandFeedback(message)) return; // 忽略服务端 OP 指令广播
      if (!shouldReply(message)) return;
      onPlayerMessage(username, message, false);
    });

    // 私聊（/msg、/tell）：一律回复
    bot.on('whisper', (username, message) => {
      if (username === bot.username) return;
      onPlayerMessage(username, message, true);
    });

    log.info(`聊天已就绪：喊「${npc.name}」或「${bot.username}」就会回复（模式：${npc.chatTrigger}）`);
  }

  function shouldReply(message) {
    if (npc.chatTrigger === 'all') return true;
    const text = message.toLowerCase();
    return text.includes(npc.name.toLowerCase()) || text.includes(bot.username.toLowerCase());
  }

  function onPlayerMessage(username, message, isWhisper) {

    const withoutName = message.split(npc.name).join('').split(bot?.username ?? '').join('').trim();
    if (STOP_PATTERN.test(withoutName)) {
      if (actions.interrupt()) log.info(`${username} 叫停，已立刻停下`);
    } else {
      actions.v2?.clearEmergencyPause?.();
    }
    enqueue(() => handlePlayerMessage(username, message, isWhisper));
  }

  function enqueue(job) {
    const run = queue.then(job).catch((err) => {
      log.error('处理消息失败：', err.message);
      throw err;
    });
    queue = run.catch(() => {});
    return run;
  }

  async function handlePlayerMessage(username, message, isWhisper, { echoToGame = true, channel = null, speak = true, signal } = {}) {
    const ch = channel || (isWhisper ? 'whisper' : echoToGame ? 'chat' : 'web');
    log.info(`${isWhisper ? '[私聊] ' : ch === 'voice' ? '[语音] ' : ''}${username}: ${message}`);
    pushFeed({ role: 'user', sender: username, text: message, channel: ch });
    if (bot?.entity && !actions.tasks.current) lookAtPlayer(bot, username); // 忙着干活时不转头，免得打断

    const turn={effort:classifyEffort(message),steps:0,fails:0,goal:message,echoToGame,speak:speak && echoToGame && !isWhisper};
    const reply = await think(username, `${username} 说：${message}`, { player: username, isWhisper, turn, signal });
    if (signal?.aborted) return '';
    pushFeed({ role: 'assistant', sender: npc.name, text: reply, channel: ch });
    if (echoToGame && bot?.entity) {
      await send(reply, username, isWhisper);
    }
    if (turn.speak) {
      notifyAssistantReply({ text: reply, player: username, channel: ch, source: ch });
    }
    return reply;
  }

  async function handleTaskResult({ task, ok, result, feedback }) {
    if (!task.owner || !bot) return;
    const report = `【任务结果】「${task.label}」${ok ? '完成' : feedback.status === 'partial' ? '部分完成' : '失败'}：${result}`;
    log.info(report);
    pushFeed({ role: 'system', sender: '系统', text: report, channel: 'task' });

    // Web 面板手动触发的任务，owner 为 __web__，只需记录结果，不再强制走大模型自动续做
    if (task.owner === '__web__') return;

    const turn=turns.get(task.id??feedback.task_id) ?? {effort:'high',steps:0,fails:0};
    turns.delete(task.id??feedback.task_id);
    if (feedback.status === 'cancelled') return;
    const deliver = async (text) => {
      const channel = task.isWhisper ? 'whisper' : turn.echoToGame === false ? 'web' : 'chat';
      pushFeed({ role: 'assistant', sender: npc.name, text, channel });
      if (turn.echoToGame !== false) await send(text, task.owner, task.isWhisper);
      if (turn.speak && !task.isWhisper) {
        notifyAssistantReply({ text, player: task.owner, channel: 'task', ok, status: feedback.status, source: 'task' });
      }
    };
    turn.effort=nextEffort(turn.effort,{...feedback,skill:task.skill});
    // 只读探测技能（scan_ore/plan_mine_path/storage_query/storage_scan 等）成功时不能清零连续失败计数，
    // 防止出现“扫描成功 → 下矿失败 → 再扫描成功 → 再失败”绕过 5 次失败熔断、空耗 24 步 token。
    const isReadOnlyProbe = ['scan_ore', 'plan_mine_path', 'storage_query', 'storage_scan', 'scan_underground', 'plan_expansion'].includes(task.skill);
    if (!ok) turn.fails = (turn.fails ?? 0) + 1;
    else if (!isReadOnlyProbe) turn.fails = 0;

    // 同步 v2 根任务进度与预算硬限制（最多 40 次模型调用、30 分钟、连续 4 次无进展自动终止并写后台工单）
    const v2 = actions.v2;
    let switchTreeHint = '';
    if (v2 && task.v2NodeId != null && v2.tree.getTask(task.v2NodeId)) {
      const progressed = ok && !isReadOnlyProbe;
      const tracked = v2.tree.recordExecutionOutcome(task.v2NodeId, {
        ok,
        progressed,
        reason: feedback.reason ?? null,
        result: feedback.status,
      });
      if (tracked?.budget?.exceeded) {
        log.warn(`v2 预算熔断 [${tracked.budget.kind}]：${tracked.budget.message}`);
        v2.tree.cascadeClose(tracked.budget.root.id, { status: 'terminated', reason: tracked.budget.message });
        v2.createTicket({
          type: 'termination',
          taskId: tracked.budget.root.id,
          skill: task.skill,
          category: 'loop_stuck',
          summary: `预算熔断终止：${tracked.budget.message}`,
          reason: `最后一次任务「${task.label}」状态 ${feedback.status}（${feedback.reason ?? '无'}）`,
          suggestion: '检查是否重复踩坑或任务范围过大，可拆分目标后重试。',
        });
        v2.activeTaskNodeId = null;
        return deliver(`这项任务推进太久没出新进展了（${tracked.budget.message}），我先主动停掉并把情况记到后台了～`);
      }
      const nextLeaf = v2.tree.pickNextRunnableLeaf(v2.worldId);
      if (nextLeaf && nextLeaf.leaf.id !== task.v2NodeId) {
        switchTreeHint = `【调度提示】当前还有可执行任务 #${nextLeaf.leaf.id}「${nextLeaf.leaf.title}」（状态：${nextLeaf.leaf.derivedState}），若本分支正在等待，可直接切换推进它。`;
      }
    }

    if (turn.fails >= MAX_CONSECUTIVE_FAILS) {
      log.warn(`已连续失败 ${turn.fails} 次，熔断暂停自动续做`);
      return deliver('刚连着遇挫好几次没搞定，我先停下来等你看看怎么处理～');
    }
    if (++turn.steps > MAX_AUTO_STEPS) {
      log.warn(`已连续自动执行 ${MAX_AUTO_STEPS} 步，暂停自动续做`);
      const text = ok
        ? '这一轮已经连续干了不少活啦，先歇一下，需要我继续吗？'
        : '刚连续试了好几步还没完全搞定，我先停一下，你看接下来怎么安排？';
      return deliver(text);
    }

    const building = feedback.building ?? feedback.data?.building;
    const terrainHint = ok && ['scan_terrain','query_terrain','analyze_terrain'].includes(task.skill)
      ? '已收到完整地形反馈，无需查询同一任务。若玩家要求选址，按 building.offsets 检查含预留的整个矩形，优先选平坦陆地，避开水域和已有建筑，调用 plan_site 验证同一蓝图和朝向。只要求查看地图时直接回答。'
      : '';
    const prompt =
      '本轮玩家目标 '+JSON.stringify(turn.goal??'')+'。'+feedbackHint(task.skill,feedback)+terrainHint+switchTreeHint +
      `${report}\n技能反馈 ${JSON.stringify(feedback)}\n` +
      `（系统消息，不是玩家说的话。对照 ${task.owner} 最初的要求：如果还有没做完的步骤，现在就调用对应的工具去做，` +
      `只说不做是不行的；全部做完了就用自然口语的一两句话告诉 ${task.owner} 结果，像真人开黑队友一样，不要照念英文ID、坐标或“【任务结果】”；失败了就自然说清原因。）`;
    const summary = building ? report + ' 房型参数 ' + JSON.stringify(building) : report;
    const reply = await think(task.owner, prompt, { player: task.owner, isWhisper: task.isWhisper, building, turn }, summary);
    return deliver(reply);
  }

  async function handleFurnaceReady(job) {
    if (!bot?.entity || !job?.owner || job.owner === '__web__') return;
    // 若玩家处于急停暂停态，绝不偷跑去收炉，只发一条轻量提醒
    if (actions.v2?.emergencyPaused) {
      return handleV2Reminder({
        owner: job.owner,
        isWhisper: job.isWhisper,
        message: `顺便提醒一下，炉里烧的 ${job.output} ×${job.count} 已经好了，等你让我继续我再去取。`,
      });
    }
    const notice = `【熔炉到点提醒】熔炉里烧的 ${job.output} x${job.count} 预计已经烧好了。`;
    log.info(notice);
    pushFeed({ role: 'system', sender: '系统', text: notice, channel: 'task' });
    // 正在忙其他后台任务时绝不强行打断，提醒会继续挂在状态栏里，等忙完顺手去收
    if (actions.tasks.current) {
      log.info(`当前正在执行「${actions.tasks.current.label}」，熔炉待取提醒已保留在状态栏`);
      return;
    }
    const turn = { effort: 'high', steps: 0, fails: 0, goal: `收取熔炉烧好的 ${job.output}`, echoToGame: true, speak: !job.isWhisper };
    const prompt = `${notice}（系统定时提醒，现在空闲，请调用 collect_furnace 去把成品全部取出，再用自然口语告诉 ${job.owner}。）`;
    const reply = await think(job.owner, prompt, { player: job.owner, isWhisper: job.isWhisper, turn }, notice);
    const channel = job.isWhisper ? 'whisper' : 'chat';
    pushFeed({ role: 'assistant', sender: npc.name, text: reply, channel });
    await send(reply, job.owner, job.isWhisper);
    if (!job.isWhisper) {
      notifyAssistantReply({ text: reply, player: job.owner, channel: 'task', ok: true, status: 'success', source: 'furnace' });
    }
  }

  /** v2 持久化定时器到期唤醒（空闲时自动接棒执行到期收炉或到期任务树节点） */
  async function handleV2Wake(payload) {
    if (!bot?.entity || actions.tasks.current || actions.v2?.emergencyPaused) return;
    if (payload.kind === 'furnace_ready' && payload.lock) {
      return handleFurnaceReady({
        output: payload.lock.output,
        count: payload.lock.count,
        owner: payload.lock.owner ?? '玩家',
        isWhisper: payload.lock.isWhisper,
      });
    }
    if (payload.kind === 'task_ready' && payload.task) {
      const node = payload.task;
      const owner = node.owner || '玩家';
      if (owner === '__web__') return;
      const notice = `【定时任务到点】任务 #${node.id}「${node.title}」倒计时已到，准备继续处理。`;
      log.info(notice);
      pushFeed({ role: 'system', sender: '系统', text: notice, channel: 'task' });
      actions.v2.activeTaskNodeId = node.id;
      actions.v2.tree.transitionTask(node.id, { status: 'running', phase: 'executing', reason: '定时唤醒执行' });
      const turn = { effort: 'high', steps: 0, fails: 0, goal: node.title, echoToGame: true, speak: !node.isWhisper };
      const prompt = `${notice} 任务说明：${node.detail || node.title}。（系统定时唤醒，当前空闲，请直接调用所需技能执行本节点，完成后再向 ${owner} 汇报。）`;
      const reply = await think(owner, prompt, { player: owner, isWhisper: node.isWhisper, turn, v2TaskNodeId: node.id }, notice);
      const channel = node.isWhisper ? 'whisper' : 'chat';
      pushFeed({ role: 'assistant', sender: npc.name, text: reply, channel });
      await send(reply, owner, node.isWhisper);
      if (!node.isWhisper) {
        notifyAssistantReply({ text: reply, player: owner, channel: 'task', ok: true, status: 'success', source: 'scheduler' });
      }
    }
    if (payload.kind === 'farm_harvest_ready' && payload.farm) {
      const farm = payload.farm;
      const rep = payload.report;
      const onlineOwner = Object.keys(bot.players ?? {}).find((n) => n !== bot.username) ?? '玩家';
      const notice = `【农场巡检达标】「${farm.name}」当前成熟 ${rep.matureCount}/${rep.plantedCount}（${rep.maturityPercent}%），准备自动收割补种并存入石顶粮仓。`;
      log.info(notice);
      pushFeed({ role: 'system', sender: '系统', text: notice, channel: 'task' });
      const turn = { effort: 'high', steps: 0, fails: 0, goal: `收割${farm.name}`, echoToGame: true, speak: false };
      const prompt = `${notice}（系统农场巡检触发，当前空闲且非急停态，请直接调用 harvest_wheat(farm_id=${farm.id}) 收割成熟小麦、顺手补种并入粮仓。）`;
      const reply = await think(onlineOwner, prompt, { player: onlineOwner, isWhisper: false, turn }, notice);
      pushFeed({ role: 'assistant', sender: npc.name, text: reply, channel: 'chat' });
    }
  }

  /** 急停/暂停期间的被动定时提醒（只轻声提醒，绝不擅自操作角色） */
  async function handleV2Reminder(payload) {
    if (!bot?.entity || !payload?.message) return;
    const owner = payload.owner ?? payload.lock?.owner ?? payload.task?.owner ?? null;
    const isWhisper = Boolean(payload.isWhisper ?? payload.lock?.isWhisper ?? payload.task?.isWhisper);
    log.info(`【暂停期提醒】${payload.message}`);
    pushFeed({ role: 'assistant', sender: npc.name, text: payload.message, channel: isWhisper ? 'whisper' : 'chat' });
    if (owner && owner !== '__web__') {
      await send(payload.message, owner, isWhisper);
      if (!isWhisper) {
        notifyAssistantReply({ text: payload.message, player: owner, channel: 'task', ok: true, status: 'reminder', source: 'reminder' });
      }
    }
  }

  /**
   * 问大模型（带工具），成功的话把这一问一答写进该玩家的记忆
   */
  async function think(player, content, context, memoryContent = content) {
    if (!llm.apiKey) {
      return `${player}，我的大脑还没接上（缺 LLM_API_KEY），暂时只会说这句。`;
    }

    const getSystem = () => systemPrompt + '\n\n' + (bot?.entity ? describeWorld(bot, actions.describeActivity()) : '【当前状态】尚未连接到游戏服务器。');
    // 只把历史可见文本作为背景。本轮工具调用的完整消息留在 agentLoop 内。
    const history = memory.get(player);
    const transcript = history.length && isDeepSeekFlash(llm) && llm.thinking !== false;
    const messages = [
      { role: 'system', content: '' },
      ...(transcript ? [{role:'user', content:'历史对话，仅供参考 '+JSON.stringify(history)}] : history),
      { role: 'user', content },
    ];

    thinking = true;
    try {
      const effort=llm.adaptive===false ? 'high' : context.turn.effort;
      const rawReply = await runAgentLoop({ llm:{...llm,effort}, actions, messages, context, getSystem });
      if (context.signal?.aborted) return '';
      // 将程序化的后台任务启动提示转为自然口语，与终端/面板系统日志分离
      const reply = context.startedAction
        ? humanizeTaskStart(context.startedAction.skill, context.startedAction.args, rawReply, context.startedAction.llmText)
        : rawReply;
      if (context.startedId!=null) {
        turns.set(context.startedId,context.turn);
        if (turns.size>32) turns.delete(turns.keys().next().value);
      }
      memory.add(player, 'user', memoryContent);
      memory.add(player, 'assistant', reply);
      return reply;
    } catch (err) {
      log.error(err.message);
      return '我脑子卡了一下，你再说一遍？';
    } finally {
      thinking = false;
    }
  }

  async function send(reply, player, isWhisper) {
    log.info(`→ 回复 ${player}: ${reply}`);
    for (const line of splitForChat(reply)) {
      try {
        if (isWhisper) bot.whisper(player, line);
        else bot.chat(line);
      } catch (err) {
        log.warn('发送失败（可能掉线了）：', err.message);
        return;
      }
      await sleep(SEND_INTERVAL_MS);
    }
  }

  /** 从 Web 控制台发指令给 Agent 大脑（走完整 ReAct 循环） */
  async function sendFromWeb(message, { player = 'WebUser', echoToGame = true } = {}) {
    const clean = String(message ?? '').trim();
    if (!clean) return '';

    const withoutName = clean.split(npc.name).join('').split(bot?.username ?? '').join('').trim();
    if (STOP_PATTERN.test(withoutName)) {
      if (actions.interrupt()) log.info(`${player} 通过 Web 叫停，已立刻停下`);
    } else {
      actions.v2?.clearEmergencyPause?.();
    }
    return enqueue(() => handlePlayerMessage(player, clean, false, { echoToGame }));
  }

  /** 从语音通道（游戏内 Simple Voice Chat 桥接或 Web 麦克风模拟）送入指令给阿方 */
  async function sendFromVoice(message, { player = '玩家', echoToGame = true, speak = true, signal } = {}) {
    const clean = String(message ?? '').trim();
    if (!clean) return '';

    const withoutName = clean.split(npc.name).join('').split(bot?.username ?? '').join('').trim();
    if (STOP_PATTERN.test(withoutName)) {
      if (actions.interrupt()) log.info(`${player} 通过语音叫停，已立刻停下`);
    } else {
      actions.v2?.clearEmergencyPause?.();
    }
    return enqueue(() => signal?.aborted ? '' : handlePlayerMessage(player, clean, false, { echoToGame, channel: 'voice', speak, signal }));
  }

  /** 从 Web 控制台直接让机器人在游戏公屏发言（不经过大模型） */
  async function sayInGame(message) {
    const clean = String(message ?? '').trim();
    if (!clean) return '消息不能为空';
    if (!bot?.entity) return '机器人未进入游戏世界，无法发言';
    pushFeed({ role: 'assistant', sender: `${npc.name} (直发)`, text: clean, channel: 'chat' });
    for (const line of splitForChat(clean)) {
      bot.chat(line);
      await sleep(SEND_INTERVAL_MS);
    }
    return `已发送到游戏公屏：${clean}`;
  }

  return {
    attach,
    sendFromWeb,
    sendFromVoice,
    sayInGame,
    isThinking: () => thinking,
    getHistory: (limit = 50) => chatFeed.slice(-limit),
    onFeed: (listener) => {
      feedListeners.add(listener);
      return () => feedListeners.delete(listener);
    },
    onAssistantReply: (listener) => {
      replyListeners.add(listener);
      return () => replyListeners.delete(listener);
    },
  };
}

// 说话时转头看着对方，更像个 NPC（对方不在视野内就算了）
function lookAtPlayer(bot, username) {
  const entity = bot.players[username]?.entity;
  if (!entity) return;
  bot.lookAt(entity.position.offset(0, entity.height, 0)).catch(() => {});
}

// 去掉换行，并把长回复按长度切成多条
function splitForChat(text) {
  const flat = text.replace(/\s*\n+\s*/g, ' ').trim();
  const lines = [];
  for (let i = 0; i < flat.length; i += MAX_CHAT_LENGTH) {
    lines.push(flat.slice(i, i + MAX_CHAT_LENGTH));
  }
  return lines;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
