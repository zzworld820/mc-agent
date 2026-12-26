// 零依赖 Web 控制台服务：基于 Node 原生 http + SSE，
// 提供 Agent 全量状态实时监控、所有 Skill/Action 一键触发、能力开关热切换与 Web 聊天调试。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, getRecentLogs, subscribeLogs } from '../logger.js';
import { recentDeath } from '../behaviors/survival.js';
import { isFightable } from '../actions/combat.js';
import { getAutonomyProgress } from '../autonomy/index.js';
import { listBlueprints } from '../autonomy/blueprints.js';
import { inspectHomeStatus, loadHome } from '../autonomy/homeStore.js';
import { MILESTONES } from '../autonomy/milestones.js';
import { SMELTING } from '../autonomy/knowledge.js';
import { localRequest,loadModel,publicModel,saveModel } from '../modelSettings.js';
import { terrainFor } from '../autonomy/terrain/manager.js';
import { storageSnapshot } from '../autonomy/storage/ledger.js';
import { foodPoints } from '../autonomy/skills/food.js';

const log = createLogger('web');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'public', 'index.html');

/**
 * 启动 Web 控制台服务
 * @param {object} deps
 * @param {object} deps.config
 * @param {ReturnType<import('../bot.js').startBot>} deps.botHandle
 * @param {ReturnType<import('../actions/index.js').createActionRegistry>} deps.actions
 * @param {ReturnType<import('../chat/chatHandler.js').createChatHandler>} deps.chat
 */
export function startWebServer({ config, botHandle, actions, chat, voice = null }) {
  const { host, port } = config.web;
  const sseClients = new Set();
  const localStreams = new WeakSet();
  let nearbyBlocksCache = { ts: 0, items: [] };

  /**
   * 构造状态快照：
   *   - includeHistory = false（定时心跳）：不重复序列化 150 条日志与 60 条聊天，且绝不调用 findBlocks，耗时 < 1ms
   *   - includeHistory = true（首次连入 / GET /api/state）：附带初始日志与聊天记录
   */
  function buildStateSnapshot({ includeHistory = true, scanBlocks = false, includeVoice = false } = {}) {
    const bot = botHandle.getBot();
    const conn = botHandle.getStatus();
    const online = Boolean(bot?.entity);
    const inventory = buildInventorySnapshot(bot);
    const nearby = buildNearbySnapshot(bot);

    const snapshot = {
      ts: Date.now(),
      connection: conn,
      meta: {
        npcName: config.npc.name,
        chatTrigger: config.npc.chatTrigger,
        llmModel: config.llm.model,
        llmConfigured: Boolean(config.llm.apiKey),
        webUrls: listAccessUrls(host, port),
      },
      options: actions.getOptions(),
      agent: buildAgentSnapshot(bot, actions, chat),
      equipment: buildEquipmentSnapshot(bot),
      inventory,
      nearby,
      choices: buildChoicesSnapshot(bot, inventory, nearby, nearbyBlocksCache, scanBlocks, actions),
      task: {
        current: actions.tasks.getCurrentSummary(),
        queue: actions.tasks.getQueueSummary?.() ?? [],
        activity: actions.describeActivity(),
        history: actions.tasks.getHistory(20),
      },
      v2: actions.v2 ? actions.v2.getOverviewSnapshot() : null,
      autonomy: getAutonomyProgress(online ? bot : null),
      home: inspectHomeStatus(online ? bot : null, loadHome(online ? bot : null)),
      voice: includeVoice && voice ? voice.getStatus() : null,
    };
    if (includeHistory) {
      snapshot.chat = chat.getHistory(60);
      snapshot.logs = getRecentLogs(150);
    }
    return snapshot;
  }

  function broadcast(event, payload) {
    if (sseClients.size === 0) return;
    const chunk = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      if (event === 'voice' && !localStreams.has(res)) continue;
      try {
        res.write(chunk);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  // 订阅实时事件，即时推送到前端
  const unsubLogs = subscribeLogs((entry) => broadcast('log', entry));
  const unsubChat = chat.onFeed((entry) => broadcast('chat', entry));
  const unsubTask = actions.tasks.onChange((snapshot) => broadcast('task', snapshot));
  const unsubStatus = botHandle.onStatusChange(() => broadcast('state', buildStateSnapshot({ includeHistory: false })));
  const unsubOptions = actions.onOptionsChange(() => broadcast('state', buildStateSnapshot({ includeHistory: false })));
  const unsubV2 = actions.v2?.onChange ? actions.v2.onChange((snap) => broadcast('v2', snap)) : () => {};
  const unsubVoice = voice?.onStatusChange ? voice.onStatusChange((status) => broadcast('voice', status)) : () => {};

  // 每 1.5 秒推送一次极轻量状态（纯内存读取 <1ms，零 findBlocks / 零日志重复序列化，完全不卡物理帧）
  const ticker = setInterval(() => {
    if (sseClients.size > 0) broadcast('state', buildStateSnapshot({ includeHistory: false }));
  }, 1500);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (pathname==='/api/model-settings') {
        res.setHeader?.('Cache-Control','no-store');
        if(!localRequest(req)) return sendJson(res,403,{error:'请在运行 Agent 的电脑上使用 localhost 配置模型'});
        if(req.method==='GET') return sendJson(res,200,publicModel(loadModel(config.llm)));
        if(req.method!=='POST') return sendJson(res,405,{error:'请求方法错误'});
        let body;
        try {body=await readJsonBody(req);} catch {return sendJson(res,400,{error:'请求格式无效'});}
        try {
          const saved=saveModel(body,config.llm);
          Object.assign(config.llm,loadModel(config.llm));
          return sendJson(res,200,saved);
        }
        catch(e){return sendJson(res,400,{error:e.code?'配置写入失败':e.message});}
      }
      if(req.method==='GET' && ['/terrain','/terrain/'].includes(pathname)){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
        return res.end(fs.readFileSync(path.join(__dirname,'public','terrain.html'),'utf8'));
      }
      if(req.method==='GET' && pathname==='/api/terrain'){
        const bot=botHandle.getBot();
        if(!bot?.entity) return sendJson(res,200,{online:false});
        const t=terrainFor(bot);
        return sendJson(res,200,{online:true,map:t.latest,preview:t.preview,home:loadHome(bot)?.origin,agent:bot.entity.position});
      }
      // 静态页面
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && ['/storage','/storage/'].includes(pathname)) {
        const page=fs.readFileSync(path.join(__dirname,'public','storage.html'),'utf8');
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});
        res.end(page);
        return;
      }
      if (req.method==='GET' && pathname==='/api/storage') {
        const bot=botHandle.getBot();
        return sendJson(res,200,{online:!!bot?.entity,...storageSnapshot(loadHome(bot))});
      }

      // v2 全景控制台：任务树、定时器、多基地与分箱可信度、熔炉锁/物资底线、技能统计与复盘工单
      if (req.method === 'GET' && ['/v2', '/v2/'].includes(pathname)) {
        const page = fs.readFileSync(path.join(__dirname, 'public', 'agent-v2.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(page);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v2/overview') {
        if (!actions.v2) return sendJson(res, 200, { available: false });
        return sendJson(res, 200, { available: true, ...actions.v2.getOverviewSnapshot() });
      }
      if (req.method === 'POST' && pathname === '/api/v2/homes/primary') {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const body = await readJsonBody(req);
        try {
          const home = actions.v2.setPrimaryHome(Number(body?.homeId));
          return sendJson(res, 200, { ok: true, home });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      if (req.method === 'POST' && pathname === '/api/v2/world/switch') {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const body = await readJsonBody(req);
        const worldId = actions.v2.switchArchive(body?.archiveTag || `world_${Date.now()}`);
        return sendJson(res, 200, { ok: true, worldId });
      }
      if (req.method === 'POST' && pathname === '/api/v2/tasks') {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const body = await readJsonBody(req);
        try {
          const task = actions.v2.tree.addTask({
            worldId: actions.v2.worldId,
            parentId: body?.parentId ?? null,
            owner: body?.owner ?? 'WebAdmin',
            title: body?.title,
            detail: body?.detail ?? '',
            priority: body?.priority ?? 3,
            waitSeconds: body?.waitSeconds ?? null,
            goalSpec: body?.goalSpec ?? null,
            reservation: body?.reservation ?? null,
          });
          return sendJson(res, 200, { ok: true, task });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      const v2TaskMatch = pathname.match(/^\/api\/v2\/tasks\/(\d+)\/(cancel|pause|resume)$/);
      if (req.method === 'POST' && v2TaskMatch) {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const taskId = Number(v2TaskMatch[1]);
        const op = v2TaskMatch[2];
        const body = await readJsonBody(req).catch(() => ({}));
        try {
          if (op === 'cancel') {
            const ids = actions.v2.tree.cascadeClose(taskId, { status: 'cancelled', reason: body?.reason || 'Web 面板取消' });
            return sendJson(res, 200, { ok: true, ids });
          }
          if (op === 'pause') {
            const ids = actions.v2.tree.pauseTree(taskId, { reason: body?.reason || 'Web 面板暂停' });
            return sendJson(res, 200, { ok: true, ids });
          }
          actions.v2.clearEmergencyPause();
          const ids = actions.v2.tree.resumeTree(taskId);
          return sendJson(res, 200, { ok: true, ids });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      const v2ConfMatch = pathname.match(/^\/api\/v2\/confirmations\/(\d+)\/resolve$/);
      if (req.method === 'POST' && v2ConfMatch) {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const confId = Number(v2ConfMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const resObj = actions.v2.resolveConfirmation({
          confirmationId: confId,
          approved: Boolean(body?.approved),
          reply: body?.reply || (body?.approved ? 'Web 批准' : 'Web 拒绝'),
        });
        if (resObj.ok && resObj.confirmation?.taskId != null) {
          if (resObj.approved) {
            actions.v2.tree.transitionTask(resObj.confirmation.taskId, { status: 'pending', reason: 'Web 面板已批准' });
          } else {
            actions.v2.tree.cascadeClose(resObj.confirmation.taskId, { status: 'cancelled', reason: 'Web 面板已拒绝' });
          }
        }
        return sendJson(res, resObj.ok ? 200 : 400, resObj);
      }
      const v2TicketMatch = pathname.match(/^\/api\/v2\/tickets\/(\d+)\/resolve$/);
      if (req.method === 'POST' && v2TicketMatch) {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const body = await readJsonBody(req).catch(() => ({}));
        const ticket = actions.v2.resolveTicket(Number(v2TicketMatch[1]), body?.resolved !== false);
        return sendJson(res, 200, { ok: true, ticket });
      }
      if (req.method === 'GET' && pathname === '/api/v2/tickets/export') {
        if (!actions.v2) return sendJson(res, 503, { ok: false, error: 'v2 未启用' });
        const md = actions.v2.exportTicketsMarkdown();
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'inline; filename="mcagent-v2-review.md"',
          'Cache-Control': 'no-store',
        });
        res.end(md);
        return;
      }

      // 语音状态、设置、音色试听与浏览器模拟对话（全部复用 3000 端口）
      if (pathname.startsWith('/api/voice/')) {
        res.setHeader?.('Cache-Control', 'no-store');
        if (!localRequest(req)) return sendJson(res, 403, { ok: false, error: '请在运行 MG 的电脑上通过 localhost 使用语音控制台' });
      }
      if (pathname === '/api/voice/status' && req.method === 'GET') {
        if (!voice) return sendJson(res, 200, { mode: 'unavailable', active: false, reason: '语音服务未初始化' });
        return sendJson(res, 200, voice.getStatus());
      }
      if (pathname === '/api/voice/settings' && req.method === 'POST') {
        if (!voice) return sendJson(res, 503, { ok: false, error: '语音服务未初始化' });
        const body = await readJsonBody(req);
        try {
          const saved = voice.updateSettings(body);
          return sendJson(res, 200, { ok: true, settings: saved, status: voice.getStatus() });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      if (pathname === '/api/voice/audition' && req.method === 'POST') {
        if (!voice) return sendJson(res, 503, { ok: false, error: '语音服务未初始化' });
        const body = await readJsonBody(req);
        try {
          const out = await voice.audition(body);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }
      if (pathname === '/api/voice/transcribe' && req.method === 'POST') {
        if (!voice) return sendJson(res, 503, { ok: false, error: '语音服务未初始化' });
        const body = await readJsonBody(req);
        if (!body?.audioBase64 || typeof body.audioBase64 !== 'string') return sendJson(res, 400, { ok: false, error: '缺少录音' });
        try {
          const result = await voice.transcribeOnly(Buffer.from(body.audioBase64, 'base64'), body.format);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
      if (pathname === '/api/voice/simulate' && req.method === 'POST') {
        if (!voice) return sendJson(res, 503, { ok: false, error: '语音服务未初始化' });
        const body = await readJsonBody(req);
        try {
          const player = typeof body?.player === 'string' && body.player.trim() ? body.player.trim() : 'WebAdmin';
          const echoToGame = body?.echoToGame !== false;
          let result;
          if (body?.audioBase64) {
            const audioBuffer = Buffer.from(String(body.audioBase64), 'base64');
            const format = typeof body.format === 'string' ? body.format : 'webm';
            result = await voice.processIncomingSpeech({
              player,
              audioBuffer,
              pcmBuffer: format === 'pcm' ? audioBuffer : null,
              format,
              sampleRate: Number(body.sampleRate) || 48000,
              fromMod: false,
              echoToGame,
              wantAudioResponse: true,
            });
          } else {
            result = await voice.handleRecognizedText({
              player,
              text: String(body?.text ?? ''),
              fromMod: false,
              echoToGame,
              wantAudioResponse: true,
            });
          }
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }
      if (pathname === '/api/voice/cancel' && req.method === 'POST') {
        if (!voice) return sendJson(res, 503, { ok: false, error: '语音服务未初始化' });
        return sendJson(res, 200, { ok: true, cancelled: voice.cancelSpeaking('web_cancel') });
      }

      // 完整状态快照
      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, buildStateSnapshot({ includeVoice: localRequest(req) }));
      }

      // 所有 Action & Skill 清单（附带静态中文词典、动态蓝图列表与当前可选列表）
      if (req.method === 'GET' && pathname === '/api/skills') {
        const bot = botHandle.getBot();
        const inventory = buildInventorySnapshot(bot);
        const nearby = buildNearbySnapshot(bot);
        return sendJson(res, 200, {
          options: actions.getOptions(),
          skills: actions.listActions(),
          choices: buildChoicesSnapshot(bot, inventory, nearby, nearbyBlocksCache, true, actions),
          catalog: {
            ...STATIC_CATALOG,
            blueprints: listBlueprints().map((bp) => ({ value: bp.id, label: bp.name })),
          },
        });
      }

      // SSE 实时推送流
      if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(buildStateSnapshot({ includeHistory: true, includeVoice: localRequest(req) }))}\n\n`);
        if (localRequest(req)) localStreams.add(res);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // 触发指定 Skill / Action
      const runMatch = pathname.match(/^\/api\/skills\/([a-zA-Z0-9_-]+)\/run$/);
      if (req.method === 'POST' && runMatch) {
        const skillName = runMatch[1];
        const body = await readJsonBody(req);
        const args = body?.args && typeof body.args === 'object' ? body.args : {};
        const player = typeof body?.player === 'string' && body.player.trim() ? body.player.trim() : '__web__';
        const force = body?.force !== false;
        log.info(`Web 触发技能：${skillName}(${JSON.stringify(args)})`);
        const feedback = await actions.runDetailed(skillName, args, { player, isWhisper: false, force });
        broadcast('state', buildStateSnapshot({ includeHistory: false }));
        const ok = ['success', 'started'].includes(feedback.status);
        if (ok) log.info(`Web 技能返回：${skillName} → ${feedback.message}`);
        else log.warn(`Web 技能未生效：${skillName} → ${feedback.message}`);
        return sendJson(res, 200, { ok, skill: skillName, result: feedback.message, error: ok ? undefined : feedback.message, feedback });
      }

      // 紧急停止当前任务
      if (req.method === 'POST' && pathname === '/api/stop') {
        const stopped = actions.interrupt('Web 控制台叫停');
        log.info(stopped ? 'Web 控制台已停止当前任务' : 'Web 控制台点击停止（当前无运行中任务）');
        broadcast('state', buildStateSnapshot({ includeHistory: false }));
        return sendJson(res, 200, { ok: true, stopped, message: stopped ? '已立即停下当前任务' : '当前没有运行中的任务' });
      }

      // 动态切换能力开关
      if (req.method === 'POST' && pathname === '/api/options') {
        const body = await readJsonBody(req);
        const next = actions.setOptions(body ?? {});
        log.info(`能力开关已更新：${JSON.stringify(next)}`);
        return sendJson(res, 200, { ok: true, options: next, skills: actions.listActions() });
      }

      // Web 对话或游戏公屏直发
      if (req.method === 'POST' && pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const message = String(body?.message ?? '').trim();
        if (!message) return sendJson(res, 400, { ok: false, error: '消息不能为空' });
        const mode = body?.mode === 'say' ? 'say' : 'agent';
        const player = typeof body?.player === 'string' && body.player.trim() ? body.player.trim() : 'WebAdmin';
        const echoToGame = body?.echoToGame !== false;
        if (mode === 'say') {
          const result = await chat.sayInGame(message);
          return sendJson(res, 200, { ok: true, mode, reply: result });
        }
        const reply = await chat.sendFromWeb(message, { player, echoToGame });
        return sendJson(res, 200, { ok: true, mode, reply });
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      log.error(`处理请求 ${req.method} ${pathname} 出错：`, err.message);
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  // 统一在 3000 端口挂载 WebSocket 语音桥接 /ws/voice
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname === '/ws/voice' && voice) {
        voice.handleUpgrade(req, socket, head);
        return;
      }
    } catch {
      // 忽略畸形 URL
    }
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  server.on('error', (err) => {
    log.error(`Web 服务启动失败（${host}:${port}）：`, err.message);
  });

  server.listen(port, host, () => {
    const urls = listAccessUrls(host, port);
    log.info(`Web 控制台已启动：`);
    for (const url of urls) log.info(`  ➜ ${url}`);
    if (voice) log.info(`语音 WebSocket 桥接地址：ws://localhost:${port}/ws/voice（自动检测服务端语音 Mod）`);
  });

  return {
    server,
    stop() {
      clearInterval(ticker);
      unsubLogs();
      unsubChat();
      unsubTask();
      unsubStatus();
      unsubOptions();
      unsubV2();
      unsubVoice();
      for (const res of sseClients) res.end();
      sseClients.clear();
      server.close();
    },
  };
}

// ---------- 状态采集函数 ----------

function buildAgentSnapshot(bot, actions, chat) {
  if (!bot?.entity) {
    return {
      online: false,
      thinking: chat.isThinking(),
      activity: actions.describeActivity(),
    };
  }
  const pos = bot.entity.position;
  const timeOfDay = bot.time?.timeOfDay ?? null;
  const hour = typeof timeOfDay === 'number' ? (Math.floor(timeOfDay / 1000) + 6) % 24 : null;
  const death = recentDeath(bot);

  return {
    online: true,
    username: bot.username,
    thinking: chat.isThinking(),
    activity: actions.describeActivity(),
    position: {
      x: Number(pos.x.toFixed(1)),
      y: Number(pos.y.toFixed(1)),
      z: Number(pos.z.toFixed(1)),
    },
    dimension: String(bot.game?.dimension ?? 'unknown').replace(/^minecraft:/, ''),
    gameMode: bot.game?.gameMode ?? 'unknown',
    difficulty: bot.game?.difficulty ?? 'unknown',
    health: Math.round((bot.health ?? 0) * 10) / 10,
    food: bot.food ?? 0,
    saturation: Math.round((bot.foodSaturation ?? 0) * 10) / 10,
    oxygen: typeof bot.ownOxygen === 'number' ? bot.ownOxygen : (bot.oxygenLevel ?? 20),
    experience: {
      level: bot.experience?.level ?? 0,
      progress: Math.round((bot.experience?.progress ?? 0) * 100),
    },
    isSleeping: Boolean(bot.isSleeping),
    isRaining: Boolean(bot.isRaining),
    isDigging: Boolean(bot.targetDigBlock),
    diggingBlock: bot.targetDigBlock?.name ?? null,
    timeOfDay,
    gameHour: hour,
    isNight: typeof timeOfDay === 'number' ? timeOfDay >= 12542 && timeOfDay <= 23459 : false,
    recentDeath: death
      ? {
          time: death.time,
          agoSeconds: Math.round((Date.now() - death.time) / 1000),
          position: {
            x: Math.floor(death.position.x),
            y: Math.floor(death.position.y),
            z: Math.floor(death.position.z),
          },
        }
      : null,
  };
}

function buildEquipmentSnapshot(bot) {
  if (!bot?.inventory) return { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null };
  const slotItem = (idx) => {
    const item = bot.inventory.slots[idx];
    return item ? { name: item.name, count: item.count, displayName: item.displayName } : null;
  };
  return {
    hand: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count, displayName: bot.heldItem.displayName } : null,
    offHand: slotItem(45),
    head: slotItem(5),
    torso: slotItem(6),
    legs: slotItem(7),
    feet: slotItem(8),
  };
}

function buildInventorySnapshot(bot) {
  if (!bot?.inventory) return { items: [], totalStacks: 0, emptySlots: 36, foodPoints: 0 };
  const items = bot.inventory.items();
  const grouped = new Map();
  for (const item of items) {
    const prev = grouped.get(item.name) ?? { name: item.name, displayName: item.displayName, count: 0, stacks: 0 };
    prev.count += item.count;
    prev.stacks += 1;
    grouped.set(item.name, prev);
  }
  const sorted = [...grouped.values()].sort((a, b) => b.count - a.count);
  let totalFood = 0;
  try {
    totalFood = foodPoints(bot);
  } catch {
    totalFood = 0;
  }
  return {
    items: sorted,
    totalStacks: items.length,
    emptySlots: bot.inventory.emptySlotCount(),
    foodPoints: totalFood,
  };
}

function buildNearbySnapshot(bot) {
  if (!bot?.entity) return { players: [], hostiles: [], passives: [], drops: [] };
  const origin = bot.entity.position;

  const players = Object.values(bot.players ?? {})
    .filter((p) => p.username !== bot.username)
    .map((p) => ({
      username: p.username,
      ping: p.ping ?? 0,
      visible: Boolean(p.entity),
      distance: p.entity ? Math.round(origin.distanceTo(p.entity.position)) : null,
    }))
    .sort((a, b) => (a.distance ?? 9999) - (b.distance ?? 9999));

  const entities = Object.values(bot.entities ?? {}).filter(
    (e) => e !== bot.entity && e.position && origin.distanceTo(e.position) <= 24,
  );

  const hostiles = [];
  const passives = [];
  const dropsMap = new Map();

  for (const e of entities) {
    const distance = Math.round(origin.distanceTo(e.position));
    if (e.name === 'item') {
      const dropName = e.getDroppedItem?.()?.name ?? 'item';
      dropsMap.set(dropName, (dropsMap.get(dropName) ?? 0) + (e.getDroppedItem?.()?.count ?? 1));
    } else if (isFightable(e)) {
      hostiles.push({ name: e.name, distance });
    } else if (['animal', 'passive', 'mob', 'water_creature'].includes(e.type)) {
      passives.push({ name: e.name, distance });
    }
  }

  hostiles.sort((a, b) => a.distance - b.distance);
  passives.sort((a, b) => a.distance - b.distance);
  const drops = [...dropsMap.entries()].map(([name, count]) => ({ name, count }));

  return {
    players,
    hostiles: hostiles.slice(0, 15),
    passives: passives.slice(0, 15),
    drops: drops.slice(0, 15),
  };
}

// ---------- 实时可选列表 & 常用物品中英对照 ----------

const ZH_NAMES = {
  // 工具与武器
  wooden_pickaxe: '木镐', stone_pickaxe: '石镐', iron_pickaxe: '铁镐', golden_pickaxe: '金镐', diamond_pickaxe: '钻石镐', netherite_pickaxe: '下界合金镐',
  wooden_sword: '木剑', stone_sword: '石剑', iron_sword: '铁剑', golden_sword: '金剑', diamond_sword: '钻石剑', netherite_sword: '下界合金剑',
  wooden_axe: '木斧', stone_axe: '石斧', iron_axe: '铁斧', golden_axe: '金斧', diamond_axe: '钻石斧', netherite_axe: '下界合金斧',
  wooden_shovel: '木锹', stone_shovel: '石锹', iron_shovel: '铁锹', diamond_shovel: '钻石锹',
  wooden_hoe: '木锄', stone_hoe: '石锄', iron_hoe: '铁锄', diamond_hoe: '钻石锄',
  bow: '弓', crossbow: '弩', arrow: '箭', shield: '盾牌', fishing_rod: '钓鱼竿', shears: '剪刀', compass: '指南针', clock: '时钟',
  // 盔甲
  leather_helmet: '皮革头盔', leather_chestplate: '皮革胸甲', leather_leggings: '皮革护腿', leather_boots: '皮革靴子',
  iron_helmet: '铁头盔', iron_chestplate: '铁胸甲', iron_leggings: '铁护腿', iron_boots: '铁靴子',
  diamond_helmet: '钻石头盔', diamond_chestplate: '钻石胸甲', diamond_leggings: '钻石护腿', diamond_boots: '钻石靴子',
  golden_boots: '金靴子（防猪灵）', golden_helmet: '金头盔（防猪灵）', golden_chestplate: '金胸甲', golden_leggings: '金护腿',
  // 基础与建材
  log: '任意原木', stick: '木棍', crafting_table: '工作台', furnace: '熔炉', blast_furnace: '高炉', smoker: '烟熏炉',
  chest: '箱子', barrel: '木桶', torch: '火把', soul_torch: '灵魂火把', lantern: '灯笼',
  white_bed: '白床', ladder: '梯子',
  cobblestone: '圆石', cobbled_deepslate: '深板岩圆石', stone: '石头', deepslate: '深板岩',
  andesite: '安山岩', granite: '花岗岩', diorite: '闪长岩', tuff: '凝灰岩',
  dirt: '泥土', grass_block: '草方块', sand: '沙子', red_sand: '红沙', gravel: '砂砾', clay: '黏土', clay_ball: '黏土球', glass: '玻璃',
  // 矿石与金属
  ore: '任意矿石', coal: '煤炭', charcoal: '木炭', coal_ore: '煤矿', deepslate_coal_ore: '深层煤矿',
  raw_iron: '粗铁', iron_ingot: '铁锭', iron_nugget: '铁粒', iron_ore: '铁矿', deepslate_iron_ore: '深层铁矿',
  raw_gold: '粗金', gold_ingot: '金锭', gold_nugget: '金粒', gold_ore: '金矿', deepslate_gold_ore: '深层金矿',
  raw_copper: '粗铜', copper_ingot: '铜锭', copper_ore: '铜矿', deepslate_copper_ore: '深层铜矿',
  diamond: '钻石', diamond_ore: '钻石矿', deepslate_diamond_ore: '深层钻石矿',
  redstone: '红石粉', redstone_ore: '红石矿', deepslate_redstone_ore: '深层红石矿',
  lapis_lazuli: '青金石', lapis_ore: '青金石矿', deepslate_lapis_ore: '深层青金石矿',
  emerald: '绿宝石', emerald_ore: '绿宝石矿', deepslate_emerald_ore: '深层绿宝石矿',
  // 食物与农作物
  golden_carrot: '金胡萝卜', carrot: '胡萝卜', potato: '马铃薯', baked_potato: '烤马铃薯',
  cooked_beef: '熟牛排', cooked_porkchop: '熟猪排', cooked_mutton: '熟羊肉', cooked_chicken: '熟鸡肉', cooked_rabbit: '熟兔肉',
  cooked_cod: '熟鳕鱼', cooked_salmon: '熟鲑鱼',
  beef: '生牛肉', porkchop: '生猪肉', mutton: '生羊肉', chicken: '生鸡肉', rabbit: '生兔肉', cod: '生鳕鱼', salmon: '生鲑鱼',
  bread: '面包', apple: '苹果', golden_apple: '金苹果', melon_slice: '西瓜片', sweet_berries: '甜浆果', pumpkin_pie: '南瓜派', cookie: '曲奇',
  wheat: '小麦', wheat_seeds: '小麦种子', beetroot: '甜菜根', sugar_cane: '甘蔗', bone: '骨头', bone_meal: '骨粉', rotten_flesh: '腐肉',
  // 下界与进阶
  bucket: '空铁桶', water_bucket: '水桶', lava_bucket: '岩浆桶', milk_bucket: '奶桶',
  flint: '燧石', flint_and_steel: '打火石', obsidian: '黑曜石', netherrack: '下界岩',
  blaze_rod: '烈焰棒', blaze_powder: '烈焰粉', ender_pearl: '末影珍珠', ender_eye: '末影之眼',
  string: '线', feather: '羽毛', white_wool: '白羊毛', leather: '皮革', gunpowder: '火药', spider_eye: '蜘蛛眼', slime_ball: '黏液球',
  // 怪物
  zombie: '僵尸', skeleton: '骷髅', creeper: '苦力怕', spider: '蜘蛛',
  cave_spider: '洞穴蜘蛛', witch: '女巫', drowned: '溺尸', phantom: '幻翼', enderman: '末影人', slime: '史莱姆',
  blaze: '烈焰人', ghast: '恶魂', hoglin: '疣猪兽', magma_cube: '岩浆怪', wither_skeleton: '凋灵骷髅', piglin: '猪灵',
  // 保留组关键字
  pickaxe: '所有镐子', axe: '所有斧子', sword: '所有剑', food: '所有食物',
};

const WOOD_ZH = {
  oak: '橡木', birch: '白桦', spruce: '云杉', jungle: '丛林', acacia: '金合欢',
  dark_oak: '深色橡木', mangrove: '红树', cherry: '樱花', pale_oak: '苍白橡木', bamboo: '竹',
};
const WOOD_PART_ZH = {
  log: '原木', planks: '木板', door: '木门', trapdoor: '活板门', sapling: '树苗',
  leaves: '树叶', slab: '台阶', stairs: '楼梯', fence: '栅栏', fence_gate: '栅栏门', button: '按钮', pressure_plate: '压力板', sign: '告示牌', boat: '船',
};
const COLOR_ZH = {
  white: '白色', orange: '橙色', magenta: '品红', light_blue: '淡蓝', yellow: '黄色', lime: '黄绿',
  pink: '粉红', gray: '灰色', light_gray: '淡灰', cyan: '青色', purple: '紫色', blue: '蓝色',
  brown: '棕色', green: '绿色', red: '红色', black: '黑色',
};

function translateItemZh(id) {
  if (!id) return '';
  if (ZH_NAMES[id]) return ZH_NAMES[id];
  for (const [w, wZh] of Object.entries(WOOD_ZH)) {
    if (id.startsWith(w + '_')) {
      const part = id.slice(w.length + 1);
      if (WOOD_PART_ZH[part]) return `${wZh}${WOOD_PART_ZH[part]}`;
    }
    if (id.startsWith('stripped_' + w + '_')) {
      const part = id.slice(('stripped_' + w + '_').length);
      if (WOOD_PART_ZH[part]) return `去皮${wZh}${WOOD_PART_ZH[part]}`;
    }
  }
  for (const [c, cZh] of Object.entries(COLOR_ZH)) {
    if (id === `${c}_wool`) return `${cZh}羊毛`;
    if (id === `${c}_bed`) return `${cZh}床`;
    if (id === `${c}_carpet`) return `${cZh}地毯`;
  }
  return '';
}

function labelWithZh(id, extra = '') {
  const zh = translateItemZh(id);
  const base = zh ? `${zh} (${id})` : id;
  return extra ? `${base} ${extra}` : base;
}

const STATIC_CATALOG = {
  items: [
    {
      group: '常用工具与武器',
      options: ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'stone_sword', 'iron_sword', 'diamond_sword', 'stone_axe', 'iron_axe', 'bow', 'arrow', 'shield'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
    {
      group: '盔甲装备',
      options: ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots', 'golden_boots', 'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
    {
      group: '常用物资与功能方块',
      options: ['crafting_table', 'furnace', 'chest', 'torch', 'white_bed', 'oak_planks', 'stick', 'oak_log', 'cobblestone', 'coal', 'iron_ingot', 'gold_ingot', 'diamond'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
    {
      group: '桶 / 下界 / 进阶物品',
      options: ['bucket', 'water_bucket', 'flint', 'flint_and_steel', 'obsidian', 'blaze_rod', 'ender_pearl', 'ender_eye', 'cooked_beef', 'cooked_porkchop', 'bread'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
  ],
  blocks: [
    {
      group: '常用天然方块与树木',
      options: ['log', 'oak_log', 'birch_log', 'spruce_log', 'stone', 'dirt', 'sand', 'gravel'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
    {
      group: '矿石与功能方块',
      options: ['ore', 'coal_ore', 'iron_ore', 'deepslate_iron_ore', 'copper_ore', 'gold_ore', 'diamond_ore', 'deepslate_diamond_ore', 'crafting_table', 'furnace', 'chest'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
  ],
  mobs: [
    {
      group: '主世界敌对怪物',
      options: ['zombie', 'skeleton', 'creeper', 'spider', 'drowned', 'witch', 'phantom'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
    {
      group: '下界敌对怪物',
      options: ['blaze', 'wither_skeleton', 'ghast', 'hoglin', 'magma_cube'].map((v) => ({ value: v, label: labelWithZh(v) })),
    },
  ],
  smeltItems: Object.entries(SMELTING).map(([out, input]) => ({
    value: out,
    label: `${labelWithZh(out)} ← ${translateItemZh(input) || input}`,
  })),
  foods: ['golden_carrot', 'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'bread', 'baked_potato', 'apple', 'golden_apple', 'cooked_cod', 'cooked_salmon'].map((v) => ({ value: v, label: labelWithZh(v) })),
  keepGroups: [
    { value: 'pickaxe', label: '所有镐子 (pickaxe)' },
    { value: 'axe', label: '所有斧子 (axe)' },
    { value: 'sword', label: '所有剑 (sword)' },
    { value: 'food', label: '所有食物 (food)' },
    { value: 'log', label: '所有原木 (log)' },
  ],
  milestones: MILESTONES.filter((m) => !m.todo).map((m) => ({
    value: m.name,
    label: m.name,
  })),
  woods: [
    { value: 'oak_log', label: '橡树 (oak_log)' },
    { value: 'birch_log', label: '白桦树 (birch_log)' },
    { value: 'spruce_log', label: '云杉树 (spruce_log)' },
    { value: 'jungle_log', label: '丛林树 (jungle_log)' },
    { value: 'acacia_log', label: '金合欢 (acacia_log)' },
    { value: 'dark_oak_log', label: '深色橡树 (dark_oak_log)' },
    { value: 'cherry_log', label: '樱花树 (cherry_log)' },
  ],
  shelterMaterials: [
    { value: 'auto', label: '自动优先（多余木板 → 圆石 → 泥土）' },
    { value: 'planks', label: '优先木板（不够再补圆石/泥土）' },
    { value: 'cobblestone', label: '优先圆石（抗苦力怕更结实）' },
    { value: 'dirt', label: '优先泥土（第一晚最快最省）' },
  ],
  furnishItems: [
    { value: 'auto', label: '✨ 一键补齐手头能补的全部设施' },
    { value: 'furnace', label: '🔥 熔炉 (furnace)' },
    { value: 'chest', label: '📦 箱子 / 扩成大箱子 (chest)' },
    { value: 'bed', label: '🛏️ 床 (bed)' },
    { value: 'torch', label: '🕯️ 火把照明 (torch)' },
    { value: 'crafting_table', label: '🛠️ 工作台 (crafting_table)' },
    { value: 'door', label: '🚪 木门修补 (door)' },
  ],
};

const NOTABLE_NEARBY_BLOCK = (name) =>
  name.endsWith('_log') ||
  name.endsWith('_ore') ||
  ['stone', 'dirt', 'sand', 'gravel', 'crafting_table', 'furnace', 'chest', 'obsidian'].includes(name);

const STORAGE_CAT_ZH = {
  mixed: '混放', stone: '建材', ore: '矿产', wood: '木材', food: '食物', equipment: '装备', misc: '杂物',
};
const STORAGE_LOC_ZH = { ground: '地面', basement: '地下室' };

function buildChoicesSnapshot(bot, inventory, nearby, nearbyBlocksCache, allowScanBlocks = false, actions = null) {
  const players = (nearby.players ?? []).map((p) => ({
    value: p.username,
    label: p.visible ? `${p.username}（${p.distance} 格）` : `${p.username}（视野外）`,
    visible: p.visible,
    distance: p.distance,
  }));

  const inventoryItems = (inventory.items ?? []).map((item) => ({
    value: item.name,
    label: labelWithZh(item.name, `x${item.count}`),
    count: item.count,
  }));

  const inventoryFoods = (inventory.items ?? [])
    .filter((item) => Boolean(bot?.registry?.foodsByName?.[item.name]))
    .map((item) => ({
      value: item.name,
      label: labelWithZh(item.name, `x${item.count}`),
      count: item.count,
    }));

  const inventoryBlocks = (inventory.items ?? [])
    .filter((item) => Boolean(bot?.registry?.blocksByName?.[item.name]))
    .map((item) => ({
      value: item.name,
      label: labelWithZh(item.name, `x${item.count}`),
      count: item.count,
    }));

  // 实时仓储箱子与仓库已有物品（纯读取缓存快照，不阻塞物理帧）
  let storageBoxes = [];
  let storageItems = [];
  let storagePlanId = null;
  let terrainPlanId = null;
  try {
    const home = bot?.entity ? loadHome(bot) : null;
    if (home) {
      const snap = storageSnapshot(home);
      storageBoxes = (snap.boxes ?? []).map((b) => ({
        value: b.id,
        label: `${b.id} · ${STORAGE_LOC_ZH[b.location] || b.location} · ${STORAGE_CAT_ZH[b.category] || b.category} (${b.used}/${b.capacity}格)`,
      }));
      const stock = new Map();
      for (const b of snap.boxes ?? []) {
        for (const [k, n] of Object.entries(b.items ?? {})) {
          stock.set(k, (stock.get(k) ?? 0) + n);
        }
      }
      storageItems = [...stock.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => ({ value: name, label: labelWithZh(name, `仓库 x${count}`) }));
      storagePlanId = snap.plan?.plan_id ?? null;
    }
    if (bot?.entity) {
      terrainPlanId = terrainFor(bot)?.preview?.plan_id ?? null;
    }
  } catch {
    // 忽略离线或账本未初始化
  }

  const recentTasks = (actions?.tasks?.getHistory?.(12) ?? []).map((t) => ({
    value: String(t.id),
    label: `#${t.id} ${t.label}（${t.status === 'done' ? '完成' : t.status === 'partial' ? '部分完成' : t.status === 'failed' ? '失败' : '已取消'}）`,
  }));

  // 附近敌对怪物去重（保留最近距离）
  const hostileMap = new Map();
  for (const mob of nearby.hostiles ?? []) {
    if (!hostileMap.has(mob.name)) {
      hostileMap.set(mob.name, { value: mob.name, label: labelWithZh(mob.name, `(${mob.distance}格)`) });
    }
  }
  const nearbyHostiles = [...hostileMap.values()];

  // 附近常见方块扫描：SSE 心跳中绝对不扫（allowScanBlocks=false），仅打开技能列表时小范围轻量扫一次
  let nearbyBlocks = nearbyBlocksCache.items;
  if (bot?.entity) {
    const isBusy = Boolean(bot.pathfinder?.isMoving?.() || bot.targetDigBlock);
    if (allowScanBlocks && !isBusy && Date.now() - nearbyBlocksCache.ts > 10000) {
      try {
        const positions = bot.findBlocks({
          matching: (block) => NOTABLE_NEARBY_BLOCK(block.name),
          maxDistance: 12,
          count: 48,
        });
        const nearest = new Map();
        for (const pos of positions) {
          const name = bot.blockAt(pos)?.name;
          if (!name) continue;
          const dist = Math.round(bot.entity.position.distanceTo(pos));
          if (!nearest.has(name) || dist < nearest.get(name)) nearest.set(name, dist);
        }
        nearbyBlocksCache.items = [...nearest.entries()]
          .sort((a, b) => a[1] - b[1])
          .map(([name, dist]) => ({ value: name, label: labelWithZh(name, `(${dist}格)`) }));
        nearbyBlocksCache.ts = Date.now();
        nearbyBlocks = nearbyBlocksCache.items;
      } catch {
        nearbyBlocks = [];
      }
    }
  } else {
    nearbyBlocks = [];
  }

  return {
    players,
    inventoryItems,
    inventoryFoods,
    inventoryBlocks,
    nearbyHostiles,
    nearbyBlocks,
    storageBoxes,
    storageItems,
    storagePlanId,
    terrainPlanId,
    recentTasks,
  };
}

// ---------- HTTP 小工具 ----------

function listAccessUrls(host, port) {
  const urls = [];
  if (host === '0.0.0.0' || host === '::') {
    urls.push(`http://localhost:${port}`);
    const nets = os.networkInterfaces();
    for (const addrs of Object.values(nets)) {
      for (const addr of addrs ?? []) {
        if (addr.family === 'IPv4' && !addr.internal) {
          urls.push(`http://${addr.address}:${port}`);
        }
      }
    }
  } else {
    urls.push(`http://${host}:${port}`);
  }
  return urls;
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) {
        req.destroy();
        reject(new Error('请求体过大'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式不正确'));
      }
    });
    req.on('error', reject);
  });
}
