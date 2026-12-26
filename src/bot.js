// 连接层：负责“把机器人放进服务器”，以及断线后自动重连。
// 额外维护连接状态快照，供 Web 控制台实时读取。
import mineflayer from 'mineflayer';
import { createLogger } from './logger.js';

const log = createLogger('bot');

/**
 * 启动机器人，并在每次（重新）创建 bot 时调用 onCreate(bot)（用于捕获进服握手/配置期插件通道），
 * 进入世界后调用 onSpawn(bot)。
 * @param {object} mcConfig  config.minecraft
 * @param {(bot: import('mineflayer').Bot) => void} onSpawn
 * @param {{ onCreate?: (bot: import('mineflayer').Bot) => void }} [hooks]
 * @returns {{ stop: () => void, getBot: () => import('mineflayer').Bot | null, getStatus: () => object, onStatusChange: (fn: (status: object) => void) => () => void }}
 */
export function startBot(mcConfig, onSpawn, { onCreate } = {}) {
  let currentBot = null;
  let stopped = false;
  let reconnectTimer = null;
  const statusListeners = new Set();

  const status = {
    state: 'connecting', // connecting | online | reconnecting | stopped
    host: mcConfig.host,
    port: mcConfig.port,
    username: mcConfig.username,
    auth: mcConfig.auth,
    version: mcConfig.version ?? null,
    connectedAt: null,
    lastDisconnectReason: null,
    reconnectCount: 0,
  };

  function updateStatus(patch) {
    Object.assign(status, patch);
    const snapshot = { ...status };
    for (const listener of statusListeners) {
      try {
        listener(snapshot);
      } catch {
        // 忽略监听器错误
      }
    }
  }

  function connect() {
    if (stopped) return;
    updateStatus({ state: 'connecting' });
    log.info(`正在连接 ${mcConfig.host}:${mcConfig.port}，用户名 ${mcConfig.username} ...`);

    const bot = mineflayer.createBot({
      host: mcConfig.host,
      port: mcConfig.port,
      username: mcConfig.username,
      auth: mcConfig.auth,
      version: mcConfig.version, // undefined 时 mineflayer 自动探测
    });
    currentBot = bot;
    // 在 login/configuration 阶段就先挂早鸟钩子（如语音 Mod 通道探测），避免错过 spawn 之前发来的 minecraft:register
    onCreate?.(bot);

    // 'spawn' 在第一次进入世界和每次重生后都会触发，用 once 只挂一次能力
    bot.once('spawn', () => {
      updateStatus({
        state: 'online',
        version: bot.version ?? status.version,
        connectedAt: Date.now(),
        lastDisconnectReason: null,
      });
      log.info(`已进入世界（版本 ${bot.version}）`);
      onSpawn(bot);
    });

    // 诊断“走路瞬移/拉回”：记录服务端强行修正机器人位置的事件（节流最多每 2 秒打一条）
    let lastForcedLog = 0;
    bot.on('forcedMove', () => {
      const now = Date.now();
      if (now - lastForcedLog < 2000) return;
      lastForcedLog = now;
      const p = bot.entity?.position;
      if (p) log.warn(`服务端强制修正坐标 (forcedMove) → (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`);
    });

    bot.on('kicked', (reason) => {
      const formatted = formatReason(reason);
      updateStatus({ lastDisconnectReason: `被踢出：${formatted}` });
      log.warn('被服务器踢出：', formatted);
    });
    bot.on('error', (err) => {
      updateStatus({ lastDisconnectReason: err.message });
      log.error('连接出错：', err.message);
    });

    // 'end' = 连接断开（被踢、服务器关闭、网络问题都会走到这里）
    bot.on('end', (reason) => {
      if (currentBot === bot) currentBot = null;
      if (stopped) {
        updateStatus({ state: 'stopped' });
        return;
      }
      const reasonText = typeof reason === 'string' && reason ? reason : status.lastDisconnectReason || '连接断开';
      updateStatus({
        state: 'reconnecting',
        connectedAt: null,
        lastDisconnectReason: reasonText,
        reconnectCount: status.reconnectCount + 1,
      });
      log.warn(`连接断开（${reasonText}），${mcConfig.reconnectDelayMs / 1000} 秒后重连`);
      reconnectTimer = setTimeout(connect, mcConfig.reconnectDelayMs);
    });
  }

  connect();

  return {
    getBot() {
      return currentBot;
    },
    getStatus() {
      return { ...status };
    },
    onStatusChange(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      updateStatus({ state: 'stopped', connectedAt: null });
      currentBot?.quit();
      currentBot = null;
    },
  };
}

// 踢出原因可能是字符串、聊天组件，或 1.20.3+ 的 NBT 结构，统一转成可读文本
function formatReason(reason) {
  if (typeof reason === 'string') return reason;
  // NBT 结构长这样：{ type: 'compound', value: { text: { type: 'string', value: '...' } } }
  return reason?.value?.text?.value ?? reason?.text ?? JSON.stringify(reason);
}
