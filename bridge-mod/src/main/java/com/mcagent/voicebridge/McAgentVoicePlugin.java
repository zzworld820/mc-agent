package com.mcagent.voicebridge;

import de.maxhenkel.voicechat.api.Position;
import de.maxhenkel.voicechat.api.ServerLevel;
import de.maxhenkel.voicechat.api.ServerPlayer;
import de.maxhenkel.voicechat.api.VoicechatApi;
import de.maxhenkel.voicechat.api.VoicechatConnection;
import de.maxhenkel.voicechat.api.VoicechatPlugin;
import de.maxhenkel.voicechat.api.VoicechatServerApi;
import de.maxhenkel.voicechat.api.audiochannel.AudioChannel;
import de.maxhenkel.voicechat.api.audiochannel.LocationalAudioChannel;
import de.maxhenkel.voicechat.api.audiochannel.StaticAudioChannel;
import de.maxhenkel.voicechat.api.events.EventRegistration;
import de.maxhenkel.voicechat.api.events.MicrophonePacketEvent;
import de.maxhenkel.voicechat.api.events.PlayerConnectedEvent;
import de.maxhenkel.voicechat.api.events.PlayerDisconnectedEvent;
import de.maxhenkel.voicechat.api.events.VoicechatServerStartedEvent;
import de.maxhenkel.voicechat.api.events.VoicechatServerStoppedEvent;
import de.maxhenkel.voicechat.api.opus.OpusDecoder;
import de.maxhenkel.voicechat.api.opus.OpusEncoder;

import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Properties;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Simple Voice Chat 服务端桥接插件（零 NMS 依赖，兼容 Minecraft 1.21.x / 26.1+ Fabric）：
 *   1. 上行：监听玩家按键说话（MicrophonePacketEvent），Opus 解码为 48kHz PCM16 发给 McAgent (/ws/voice)；
 *   2. 下行：接收 McAgent 推回的 48kHz 20ms PCM16 帧，Opus 编码后在阿方（AgentBot）坐标播放 3D 空间语音。
 */
public final class McAgentVoicePlugin implements VoicechatPlugin {
    public static final String PLUGIN_ID = "mcagent_voice_bridge";
    private static final String DEFAULT_WS_URL = "ws://127.0.0.1:3000/ws/voice";
    private static final int PCM_FRAME_SAMPLES = 960;  // 48kHz * 20ms
    private static final int PCM_FRAME_BYTES = PCM_FRAME_SAMPLES * 2; // 1920 bytes
    private static final long SILENCE_END_MS = 450L;

    private volatile VoicechatServerApi serverApi;
    private volatile BridgeClient bridge;
    private ScheduledExecutorService timer;

    // 追踪在线语音玩家与世界，用于 3D 空间通道定位和静态兜底
    private final Map<UUID, VoicechatConnection> connections = new ConcurrentHashMap<>();
    private final Map<UUID, OpusDecoder> decoders = new ConcurrentHashMap<>();
    private volatile ServerLevel lastServerLevel;

    // 上行：当前正在说话的玩家状态（同一时间单会话串行，与 MG /ws/voice 协议对齐）
    private final Object micLock = new Object();
    private UUID activeSpeakerUuid;
    private ScheduledFuture<?> silenceTask;

    // 下行：阿方正在播报的 3D 音频通道与 Opus 编码器
    private final Object playLock = new Object();
    private OpusEncoder playEncoder;
    private AudioChannel activeChannel;
    private byte[] pcmRemainder = new byte[0];

    @Override
    public String getPluginId() {
        return PLUGIN_ID;
    }

    @Override
    public void initialize(VoicechatApi api) {
        System.out.println("[McAgentVoiceBridge] Plugin initialized (API loaded).");
    }

    @Override
    public void registerEvents(EventRegistration registration) {
        registration.registerEvent(VoicechatServerStartedEvent.class, this::onServerStarted);
        registration.registerEvent(VoicechatServerStoppedEvent.class, this::onServerStopped);
        registration.registerEvent(PlayerConnectedEvent.class, this::onPlayerConnected);
        registration.registerEvent(PlayerDisconnectedEvent.class, this::onPlayerDisconnected);
        registration.registerEvent(MicrophonePacketEvent.class, this::onMicrophonePacket);
    }

    private void onServerStarted(VoicechatServerStartedEvent event) {
        this.serverApi = event.getVoicechat();
        this.timer = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "mcagent-voice-bridge-timer");
            t.setDaemon(true);
            return t;
        });

        Config cfg = loadConfig();
        System.out.println("[McAgentVoiceBridge] Simple Voice Chat started. Connecting to " + cfg.wsUrl);
        this.bridge = new BridgeClient(
                cfg.wsUrl,
                cfg.token,
                this::onBridgeText,
                this::onBridgeBinary,
                this::onBridgeDisconnected
        );
        this.bridge.start();
    }

    private void onBridgeDisconnected() {
        synchronized (micLock) {
            clearSpeechLocked();
        }
        stopPlayback();
    }

    private void onServerStopped(VoicechatServerStoppedEvent event) {
        System.out.println("[McAgentVoiceBridge] Voice chat server stopping...");
        stopPlayback();
        synchronized (micLock) {
            if (silenceTask != null) silenceTask.cancel(false);
            silenceTask = null;
            activeSpeakerUuid = null;
        }
        if (bridge != null) {
            bridge.stop();
            bridge = null;
        }
        if (timer != null) {
            timer.shutdownNow();
            timer = null;
        }
        for (OpusDecoder dec : decoders.values()) {
            try { dec.close(); } catch (Exception ignored) {}
        }
        decoders.clear();
        connections.clear();
        synchronized (playLock) {
            if (playEncoder != null) {
                try { playEncoder.close(); } catch (Exception ignored) {}
                playEncoder = null;
            }
        }
        this.serverApi = null;
    }

    private void onPlayerConnected(PlayerConnectedEvent event) {
        VoicechatConnection conn = event.getConnection();
        if (conn == null || conn.getPlayer() == null) return;
        ServerPlayer player = conn.getPlayer();
        connections.put(player.getUuid(), conn);
        try {
            ServerLevel lvl = player.getServerLevel();
            if (lvl != null) lastServerLevel = lvl;
        } catch (Exception ignored) {}
    }

    private void onPlayerDisconnected(PlayerDisconnectedEvent event) {
        UUID uuid = event.getPlayerUuid();
        if (uuid == null) return;
        connections.remove(uuid);
        synchronized (micLock) {
            if (uuid.equals(activeSpeakerUuid)) finishSpeechLocked();
            OpusDecoder dec = decoders.remove(uuid);
            if (dec != null) {
                try { dec.close(); } catch (Exception ignored) {}
            }
        }
    }

    // ---------- 上行：游戏内玩家麦克风 → PCM16 48kHz → McAgent ----------

    private void onMicrophonePacket(MicrophonePacketEvent event) {
        BridgeClient ws = this.bridge;
        VoicechatServerApi api = this.serverApi;
        if (ws == null || api == null || !ws.isConnected()) return;

        VoicechatConnection sender = event.getSenderConnection();
        if (sender == null || sender.getPlayer() == null) return;
        ServerPlayer player = sender.getPlayer();
        UUID uuid = player.getUuid();
        connections.put(uuid, sender);
        try {
            ServerLevel lvl = player.getServerLevel();
            if (lvl != null) lastServerLevel = lvl;
        } catch (Exception ignored) {}

        byte[] opus = event.getPacket().getOpusEncodedData();

        synchronized (micLock) {
            if (ws != bridge || !ws.isConnected()) return;
            // Simple Voice Chat 在松开按键或说话结束时会发送空字节数组
            if (opus == null || opus.length == 0) {
                if (uuid.equals(activeSpeakerUuid)) {
                    finishSpeechLocked();
                }
                return;
            }

            // 当前有其他玩家正在说话时先忽略插队，避免单条 WS 流混音
            if (activeSpeakerUuid != null && !uuid.equals(activeSpeakerUuid)) {
                return;
            }

            if (activeSpeakerUuid == null) {
                activeSpeakerUuid = uuid;
                String name = resolvePlayerName(player);
                stopPlayback(); // 玩家一开口，本地也立刻掐断阿方当前播报（Barge-in）
                ws.sendText("{\"type\":\"speech_start\",\"player\":" + MiniJson.quote(name)
                        + ",\"sampleRate\":48000,\"channels\":1,\"encoding\":\"pcm_s16le\"}");
            }

            OpusDecoder decoder = decoders.computeIfAbsent(uuid, k -> api.createDecoder());
            short[] pcm = decoder.decode(opus);
            if (pcm != null && pcm.length > 0) {
                ws.sendBinary(shortsToLittleEndianBytes(pcm));
            }

            // 450ms 未再收到语音包自动视为说完（防止丢结束包导致卡住）
            if (silenceTask != null) silenceTask.cancel(false);
            if (timer != null && !timer.isShutdown()) {
                silenceTask = timer.schedule(() -> {
                    synchronized (micLock) {
                        if (uuid.equals(activeSpeakerUuid)) {
                            finishSpeechLocked();
                        }
                    }
                }, SILENCE_END_MS, TimeUnit.MILLISECONDS);
            }
        }
    }

    private void clearSpeechLocked() {
        if (silenceTask != null) {
            silenceTask.cancel(false);
            silenceTask = null;
        }
        UUID uuid = activeSpeakerUuid;
        activeSpeakerUuid = null;
        if (uuid != null) {
            OpusDecoder dec = decoders.get(uuid);
            if (dec != null) {
                try { dec.resetState(); } catch (Exception ignored) {}
            }
        }
    }

    private void finishSpeechLocked() {
        if (activeSpeakerUuid == null) return;
        clearSpeechLocked();
        BridgeClient ws = this.bridge;
        if (ws != null && ws.isConnected()) {
            ws.sendText("{\"type\":\"speech_end\"}");
        }
    }

    // ---------- 下行：McAgent 48kHz 20ms PCM16 → Opus → 3D 空间语音播放 ----------

    private void onBridgeText(String json) {
        String type = MiniJson.getString(json, "type");
        if (type == null) return;

        switch (type) {
            case "tts_start" -> startPlayback(json);
            case "tts_end", "tts_cancel" -> stopPlayback();
            case "error" -> {
                String code = MiniJson.getString(json, "code");
                String msg = MiniJson.getString(json, "message");
                if (msg != null && msg.length() > 240) msg = msg.substring(0, 240) + "…";
                System.err.println("[McAgentVoiceBridge] MG error [" + code + "]: " + msg);
            }
            default -> {
                // welcome / status / pong / speech_ack / asr_result 无需特殊动作
            }
        }
    }

    private void startPlayback(String json) {
        VoicechatServerApi api = this.serverApi;
        if (api == null) return;

        stopPlayback();

        Double x = null, y = null, z = null;
        String posObj = MiniJson.getObject(json, "position");
        if (posObj != null) {
            x = MiniJson.getNumber(posObj, "x");
            y = MiniJson.getNumber(posObj, "y");
            z = MiniJson.getNumber(posObj, "z");
        }

        synchronized (playLock) {
            if (playEncoder == null || playEncoder.isClosed()) {
                playEncoder = api.createEncoder();
            } else {
                playEncoder.resetState();
            }
            pcmRemainder = new byte[0];

            ServerLevel level = resolveActiveLevel();
            if (level != null && x != null && y != null && z != null) {
                Position pos = api.createPosition(x, y + 1.5, z);
                LocationalAudioChannel loc = api.createLocationalAudioChannel(UUID.randomUUID(), level, pos);
                if (loc != null) {
                    loc.setDistance(64f);
                    activeChannel = loc;
                    return;
                }
            }

            // 若暂时拿不到坐标或维度，退化为全局 StaticAudioChannel 推给所有在线语音玩家
            StaticAudioChannel stat = api.createStaticAudioChannel(UUID.randomUUID());
            if (stat != null) {
                for (VoicechatConnection conn : connections.values()) {
                    if (conn != null && conn.isConnected()) {
                        stat.addTarget(conn);
                    }
                }
                activeChannel = stat;
            }
        }
    }

    private void onBridgeBinary(byte[] incoming) {
        if (incoming == null || incoming.length == 0) return;
        synchronized (playLock) {
            if (activeChannel == null || activeChannel.isClosed() || playEncoder == null || playEncoder.isClosed()) {
                return;
            }
            byte[] buf;
            if (pcmRemainder.length == 0) {
                buf = incoming;
            } else {
                buf = new byte[pcmRemainder.length + incoming.length];
                System.arraycopy(pcmRemainder, 0, buf, 0, pcmRemainder.length);
                System.arraycopy(incoming, 0, buf, pcmRemainder.length, incoming.length);
            }

            int offset = 0;
            while (offset + PCM_FRAME_BYTES <= buf.length) {
                short[] frame = littleEndianBytesToShorts(buf, offset, PCM_FRAME_SAMPLES);
                byte[] opus = playEncoder.encode(frame);
                if (opus != null && opus.length > 0) {
                    activeChannel.send(opus);
                }
                offset += PCM_FRAME_BYTES;
            }

            int left = buf.length - offset;
            if (left > 0) {
                pcmRemainder = new byte[left];
                System.arraycopy(buf, offset, pcmRemainder, 0, left);
            } else {
                pcmRemainder = new byte[0];
            }
        }
    }

    private void stopPlayback() {
        synchronized (playLock) {
            if (activeChannel != null) {
                try { activeChannel.flush(); } catch (Exception ignored) {}
                activeChannel = null;
            }
            if (playEncoder != null && !playEncoder.isClosed()) {
                try { playEncoder.resetState(); } catch (Exception ignored) {}
            }
            pcmRemainder = new byte[0];
        }
    }

    private ServerLevel resolveActiveLevel() {
        for (VoicechatConnection conn : connections.values()) {
            try {
                if (conn != null && conn.isConnected() && conn.getPlayer() != null) {
                    ServerLevel lvl = conn.getPlayer().getServerLevel();
                    if (lvl != null) {
                        lastServerLevel = lvl;
                        return lvl;
                    }
                }
            } catch (Exception ignored) {}
        }
        return lastServerLevel;
    }

    // ---------- 跨版本/零 NMS 反射提取玩家名（兼容 1.21.x / 26.1 / Yarn / Mojmap / Intermediary） ----------

    private static String resolvePlayerName(ServerPlayer player) {
        Object raw = null;
        try {
            raw = player.getPlayer();
        } catch (Exception ignored) {}

        if (raw != null) {
            // 1. 优先找返回 com.mojang.authlib.GameProfile 的无参方法（authlib 永不混淆）
            for (Method m : raw.getClass().getMethods()) {
                if (m.getParameterCount() != 0) continue;
                Class<?> rt = m.getReturnType();
                if (rt != null && "com.mojang.authlib.GameProfile".equals(rt.getName())) {
                    try {
                        Object profile = m.invoke(raw);
                        String extracted = extractProfileName(profile);
                        if (isValidPlayerName(extracted)) return extracted;
                    } catch (Exception ignored) {}
                }
            }
            // 2. 尝试常见未混淆方法名
            for (String candidate : new String[]{"getScoreboardName", "getNameForScoreboard"}) {
                try {
                    Method m = raw.getClass().getMethod(candidate);
                    Object v = m.invoke(raw);
                    if (v instanceof String s && isValidPlayerName(s)) return s;
                } catch (Exception ignored) {}
            }
        }
        String fallback = player.getUuid().toString().replace("-", "").substring(0, 16);
        return "Player_" + fallback;
    }

    private static String extractProfileName(Object profile) {
        if (profile == null) return null;
        // authlib 7 (MC 26.1) 中 GameProfile 为 record（name()）；旧版为 getName()
        for (String method : new String[]{"name", "getName"}) {
            try {
                Method m = profile.getClass().getMethod(method);
                Object v = m.invoke(profile);
                if (v instanceof String s && !s.isBlank()) return s.trim();
            } catch (Exception ignored) {}
        }
        return null;
    }

    private static boolean isValidPlayerName(String s) {
        return s != null && !s.isEmpty() && s.length() <= 32 && s.matches("[\\p{L}\\p{N}_.-]+");
    }

    private static byte[] shortsToLittleEndianBytes(short[] samples) {
        byte[] out = new byte[samples.length * 2];
        for (int i = 0; i < samples.length; i++) {
            short v = samples[i];
            out[i * 2] = (byte) (v & 0xff);
            out[i * 2 + 1] = (byte) ((v >>> 8) & 0xff);
        }
        return out;
    }

    private static short[] littleEndianBytesToShorts(byte[] bytes, int offset, int sampleCount) {
        short[] out = new short[sampleCount];
        for (int i = 0; i < sampleCount; i++) {
            int lo = bytes[offset + i * 2] & 0xff;
            int hi = bytes[offset + i * 2 + 1];
            out[i] = (short) ((hi << 8) | lo);
        }
        return out;
    }

    private record Config(String wsUrl, String token) {}

    private static Config loadConfig() {
        String wsUrl = System.getProperty("mcagent.voice.url",
                System.getenv().getOrDefault("MCAGENT_VOICE_WS_URL", DEFAULT_WS_URL));
        String token = System.getProperty("mcagent.voice.token",
                System.getenv().getOrDefault("MCAGENT_VOICE_TOKEN", ""));

        Path file = Path.of("config", "mcagent-voice-bridge.properties");
        if (Files.isRegularFile(file)) {
            Properties props = new Properties();
            try (InputStream in = Files.newInputStream(file)) {
                props.load(in);
                String u = props.getProperty("ws_url", "").trim();
                String t = props.getProperty("token", "").trim();
                if (!u.isEmpty()) wsUrl = u;
                if (!t.isEmpty()) token = t;
            } catch (Exception e) {
                System.err.println("[McAgentVoiceBridge] Failed to read " + file + ": " + e.getMessage());
            }
        }
        return new Config(wsUrl, token);
    }
}
