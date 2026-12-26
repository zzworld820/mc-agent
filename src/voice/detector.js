// 服务器语音 Mod 自动探测器：
//   1. 监听 Mineflayer 进服后的 Plugin Channel（minecraft:register / REGISTER）与自定义通道，
//      识别服务端是否安装了 Simple Voice Chat（voicechat:*）或 McAgent 语音桥接 Mod（mcagent:voice*）。
//   2. 结合 3000 端口 /ws/voice 上实际连接的 Fabric 桥接客户端（role: "mod"）状态，
//      自动决定「启用游戏内语音」或「自动关闭游戏内语音」：服务器没装 Mod 时绝不空转或报错。
import { createLogger } from '../logger.js';

const log = createLogger('voice');

const VOICE_CHANNEL_RE = /^(?:voicechat:|simplevoicechat:|plasmovoice:|mcagent:voice)/i;
const BRIDGE_CHANNEL_RE = /^mcagent:voice/i;

/** 解析 minecraft:register 的通道列表（兼容 Buffer、NUL 字符串以及 minecraft-protocol 解析后的 string[]） */
export function parseRegisteredChannels(data) {
  if (!data) return [];
  if (Array.isArray(data)) {
    return data.flatMap((item) => parseRegisteredChannels(item));
  }
  const raw = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  return raw
    .split('\0')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createServerVoiceDetector({ onChange } = {}) {
  let detach = () => {};
  let online = false;
  let serverBrand = null;
  let probeTimer = null;
  let probeFinished = false;
  const detectedChannels = new Set();
  const modClients = new Map(); // clientId -> { modVersion, svcAvailable, connectedAt }

  let lastLoggedState = '';

  function computeStatus(settings) {
    const hasSvcChannel = [...detectedChannels].some((c) => /^voicechat:/i.test(c));
    const hasBridgeChannel = [...detectedChannels].some((c) => BRIDGE_CHANNEL_RE.test(c));
    const hasAnyModChannel = [...detectedChannels].some((c) => VOICE_CHANNEL_RE.test(c));
    const connectedMods = [...modClients.values()];
    const hasBridgeClient = connectedMods.length > 0;
    const bridgeReportsSvc = connectedMods.some((m) => m.svcAvailable === true);

    // 服务器是否确认支持语音 Mod：
    //   - 协议层检测到 voicechat:* / mcagent:voice* 通道，或
    //   - 桥接 Mod 已连上 /ws/voice 且确认服务端加载了 Simple Voice Chat
    const serverHasMod = hasAnyModChannel || (hasBridgeClient && bridgeReportsSvc);

    let mode = 'offline';
    let reason = '机器人尚未进入游戏服务器';

    if (!settings?.enabled) {
      mode = 'disabled_manual';
      reason = '已在语音设置中手动关闭语音功能';
    } else if (!online) {
      mode = 'offline';
      reason = '机器人未在线，游戏内语音待机';
    } else if (hasBridgeClient && (!settings.requireServerMod || bridgeReportsSvc)) {
      mode = 'active';
      reason = bridgeReportsSvc ? '语音桥接已连接并确认 SVC 可用' : '已连接桥接，已手动跳过 SVC 检查';
    } else if (hasBridgeClient) {
      mode = 'mod_detected_waiting_bridge';
      reason = '桥接已连接，但尚未确认 Simple Voice Chat 可用，请检查后重新连接';
    } else if (hasAnyModChannel && !hasBridgeClient) {
      mode = 'mod_detected_waiting_bridge';
      reason = '检测到语音通道，等待语音桥接 Mod 连入 /ws/voice';
    } else if (!probeFinished) {
      mode = 'probing';
      reason = '正在检测当前服务器是否安装 Simple Voice Chat / 语音桥接 Mod...';
    } else if (settings.requireServerMod) {
      mode = 'disabled_no_mod';
      reason = '当前服务器未检测到 Simple Voice Chat 或语音桥接 Mod，游戏内语音已自动关闭';
    } else {
      mode = 'waiting_bridge';
      reason = '未强制校验 Mod，等待语音桥接连入 /ws/voice';
    }

    return {
      mode,
      active: mode === 'active',
      online,
      probeFinished,
      serverHasMod,
      hasSvcChannel,
      hasBridgeChannel,
      hasBridgeClient,
      modCount: connectedMods.length,
      serverBrand,
      detectedChannels: [...detectedChannels],
      reason,
    };
  }

  function notify(settings) {
    const status = computeStatus(settings);
    if (status.mode !== lastLoggedState) {
      lastLoggedState = status.mode;
      if (status.mode === 'active') {
        log.info(`✅ ${status.reason}`);
      } else if (status.mode === 'disabled_no_mod') {
        log.info(`🔇 ${status.reason}`);
      } else if (status.mode === 'mod_detected_waiting_bridge') {
        log.info(`🎧 ${status.reason}`);
      }
    }
    onChange?.(status);
    return status;
  }

  function attach(newBot, getSettings) {
    clearTimeout(probeTimer);
    detach();
    online = Boolean(newBot?.entity);
    serverBrand = null;
    probeFinished = false;
    detectedChannels.clear();
    lastLoggedState = '';

    const recordChannel = (ch) => {
      if (!ch || !VOICE_CHANNEL_RE.test(ch)) return;
      if (!detectedChannels.has(ch)) {
        detectedChannels.add(ch);
        notify(getSettings());
      }
    };

    const recordBrand = (data) => {
      if (!data) return;
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8').replace(/^[\x00-\x1f]+/, '').trim()
        : String(data).trim();
      if (text) serverBrand = text.slice(0, 64);
    };

    const onRegisterChannels = (data) => {
      for (const ch of parseRegisteredChannels(data)) {
        recordChannel(ch);
      }
    };

    const onCustomPayload = (packet) => {
      const channel = String(packet?.channel ?? '');
      if (VOICE_CHANNEL_RE.test(channel)) {
        recordChannel(channel);
        return;
      }
      if (/^(?:minecraft:)?register$/i.test(channel)) {
        onRegisterChannels(packet?.data);
      } else if (/^(?:minecraft:)?brand$/i.test(channel)) {
        recordBrand(packet?.data);
      }
    };

    newBot?._client?.on?.('custom_payload', onCustomPayload);
    // minecraft-protocol 的 pluginChannels 插件会先把 minecraft:register 解析成数组并发射对应通道事件
    newBot?._client?.on?.('minecraft:register', onRegisterChannels);
    newBot?._client?.on?.('REGISTER', onRegisterChannels);
    newBot?._client?.on?.('minecraft:brand', recordBrand);
    // 兼容部分版本通过插件通道事件分发
    const onChannel = (channel, data) => onCustomPayload({ channel, data });
    newBot?.on?.('plugin_channel', onChannel);

    const onSpawn = () => {
      online = true;
      if (!serverBrand && newBot?.game?.serverBrand) recordBrand(newBot.game.serverBrand);
      notify(getSettings());
      clearTimeout(probeTimer);
      // 进服 3 秒后若仍未收到 voicechat:* / mcagent:voice* 通道且无 Mod 桥接，即判定当前服无语音 Mod 并自动关闭
      probeTimer = setTimeout(() => {
        probeFinished = true;
        notify(getSettings());
      }, 3000);
      probeTimer.unref?.();
    };

    const onEnd = () => {
      clearTimeout(probeTimer);
      online = false;
      probeFinished = false;
      detectedChannels.clear();
      notify(getSettings());
    };

    newBot?.on?.('spawn', onSpawn);
    newBot?.on?.('end', onEnd);
    newBot?.on?.('kicked', onEnd);

    detach = () => {
      newBot?._client?.off?.('custom_payload', onCustomPayload);
      newBot?._client?.off?.('minecraft:register', onRegisterChannels);
      newBot?._client?.off?.('REGISTER', onRegisterChannels);
      newBot?._client?.off?.('minecraft:brand', recordBrand);
      newBot?.off?.('plugin_channel', onChannel);
      newBot?.off?.('spawn', onSpawn);
      newBot?.off?.('end', onEnd);
      newBot?.off?.('kicked', onEnd);
    };
    if (online) onSpawn();
    else notify(getSettings());
  }

  function registerModBridge(clientId, info, getSettings) {
    modClients.set(clientId, {
      modVersion: info?.modVersion || 'unknown',
      svcAvailable: info?.svcAvailable === true,
      connectedAt: Date.now(),
    });
    return notify(getSettings());
  }

  function unregisterModBridge(clientId, getSettings) {
    if (!modClients.has(clientId)) return computeStatus(getSettings());
    modClients.delete(clientId);
    return notify(getSettings());
  }

  function stop() {
    clearTimeout(probeTimer);
    detach();
    modClients.clear();
    detectedChannels.clear();
    online = false;
  }

  return {
    attach,
    registerModBridge,
    unregisterModBridge,
    getStatus: (settings) => computeStatus(settings),
    refresh: (settings) => notify(settings),
    stop,
  };
}
