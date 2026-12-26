package com.mcagent.voicebridge;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * 基于 JDK 标准库 java.net.http.WebSocket 的轻量化客户端：
 *   - 自动连接 ws://127.0.0.1:3000/ws/voice（支持断线 3 秒自动重连）；
 *   - 串行发送文本信令与二进制 PCM 音频帧，避免并发 send 抛 PendingOperationException；
 *   - 自动重组分片文本/二进制消息后回调给语音插件。
 */
final class BridgeClient {
    static final String MOD_VERSION = "0.1.1";

    private final URI uri;
    private final String token;
    private final Consumer<String> onText;
    private final Consumer<byte[]> onBinary;
    private final Runnable onDisconnected;

    private final HttpClient httpClient;
    private final ScheduledExecutorService scheduler;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean connecting = new AtomicBoolean(false);

    private volatile WebSocket webSocket;
    private volatile String lastErrorLog = "";
    private volatile long lastErrorLogMs = 0L;
    private final Object sendLock = new Object();
    private CompletableFuture<WebSocket> sendChain = CompletableFuture.completedFuture(null);

    BridgeClient(String wsUrl, String token, Consumer<String> onText, Consumer<byte[]> onBinary, Runnable onDisconnected) {
        this.uri = URI.create(wsUrl);
        this.token = token == null ? "" : token.trim();
        this.onText = onText;
        this.onBinary = onBinary;
        this.onDisconnected = onDisconnected;
        // HMCL 等启动器常带 -Djava.net.useSystemProxies=true；访问本机回环时必须直连，防止被系统代理拦截
        HttpClient.Builder clientBuilder = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5));
        if (isLoopbackHost(this.uri.getHost())) {
            clientBuilder.proxy(HttpClient.Builder.NO_PROXY);
        }
        this.httpClient = clientBuilder.build();
        this.scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "mcagent-voice-bridge-ws");
            t.setDaemon(true);
            return t;
        });
    }

    private static boolean isLoopbackHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase(Locale.ROOT);
        return h.equals("127.0.0.1") || h.equals("localhost") || h.equals("::1") || h.equals("[::1]");
    }

    void start() {
        if (!running.compareAndSet(false, true)) return;
        scheduler.execute(this::connectOnce);
        scheduler.scheduleAtFixedRate(this::heartbeat, 15, 15, TimeUnit.SECONDS);
    }

    boolean isConnected() {
        WebSocket ws = this.webSocket;
        return ws != null && !ws.isOutputClosed() && !ws.isInputClosed();
    }

    void sendText(String json) {
        enqueue(ws -> ws.sendText(json, true));
    }

    void sendBinary(byte[] pcmBytes) {
        if (pcmBytes == null || pcmBytes.length == 0) return;
        ByteBuffer copy = ByteBuffer.wrap(pcmBytes.clone());
        enqueue(ws -> ws.sendBinary(copy, true));
    }

    // 一条队列只属于一条连接。旧录音不得在重连后继续发送。
    private void enqueue(java.util.function.Function<WebSocket, CompletableFuture<WebSocket>> send) {
        synchronized (sendLock) {
            WebSocket ws = webSocket;
            if (ws == null || ws.isOutputClosed()) return;
            sendChain = sendChain.thenCompose(ignored -> {
                if (ws != webSocket || ws.isOutputClosed()) return CompletableFuture.completedFuture(null);
                return send.apply(ws);
            }).exceptionally(error -> {
                if (ws == webSocket && running.get()) {
                    scheduler.execute(() -> drop(ws, "send: " + error));
                }
                return null;
            });
        }
    }

    private void drop(WebSocket ws, String reason) {
        synchronized (sendLock) {
            if (ws != webSocket) return;
            webSocket = null;
        }
        System.err.println("[McAgentVoiceBridge] Disconnected: " + reason + ", retrying in 3s...");
        ws.abort();
        try { onDisconnected.run(); } finally { scheduleReconnect(); }
    }

    void stop() {
        running.set(false);
        WebSocket ws = this.webSocket;
        this.webSocket = null;
        if (ws != null) {
            try {
                ws.sendClose(WebSocket.NORMAL_CLOSURE, "server stopping");
            } catch (Exception ignored) {}
        }
        scheduler.shutdownNow();
    }

    private void heartbeat() {
        if (!running.get()) return;
        if (isConnected()) {
            sendText("{\"type\":\"ping\"}");
        } else {
            connectOnce();
        }
    }

    private void scheduleReconnect() {
        if (!running.get()) return;
        scheduler.schedule(this::connectOnce, 3, TimeUnit.SECONDS);
    }

    private void connectOnce() {
        if (!running.get() || isConnected()) return;
        if (!connecting.compareAndSet(false, true)) return;

        WebSocket.Builder builder = httpClient.newWebSocketBuilder()
                .connectTimeout(Duration.ofSeconds(5));
        if (!token.isEmpty()) {
            builder.header("Authorization", "Bearer " + token);
        }

        builder.buildAsync(uri, new ListenerImpl()).whenComplete((ws, err) -> {
            if (err != null || ws == null) {
                connecting.set(false);
                logConnectFailure(err);
                scheduleReconnect();
                return;
            }
            if (!running.get()) {
                try { ws.sendClose(WebSocket.NORMAL_CLOSURE, "stopped"); } catch (Exception ignored) {}
                return;
            }
            synchronized (sendLock) {
                this.webSocket = ws;
                this.lastErrorLog = "";
                sendChain = CompletableFuture.completedFuture(ws);
                sendText("{\"type\":\"hello\",\"role\":\"mod\",\"modVersion\":"
                        + MiniJson.quote(MOD_VERSION) + ",\"svcAvailable\":true}");
            }
            connecting.set(false);
            System.out.println("[McAgentVoiceBridge] v" + MOD_VERSION + " Connected to " + uri);
        });
    }

    private void logConnectFailure(Throwable err) {
        Throwable root = err;
        while (root != null && root.getCause() != null && root.getCause() != root) {
            root = root.getCause();
        }
        String msg = root == null ? "unknown" : (root.getClass().getSimpleName() + ": " + root.getMessage());
        long now = System.currentTimeMillis();
        if (!msg.equals(lastErrorLog) || (now - lastErrorLogMs) >= 30_000L) {
            lastErrorLog = msg;
            lastErrorLogMs = now;
            System.err.println("[McAgentVoiceBridge] Connect to " + uri + " failed (" + msg + "), retrying in 3s...");
        }
    }

    private final class ListenerImpl implements WebSocket.Listener {
        private final StringBuilder textAcc = new StringBuilder();
        private final ByteArrayOutputStream binAcc = new ByteArrayOutputStream();

        @Override
        public void onOpen(WebSocket ws) {
            ws.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket ws, CharSequence data, boolean last) {
            textAcc.append(data);
            if (last) {
                String msg = textAcc.toString();
                textAcc.setLength(0);
                try {
                    onText.accept(msg);
                } catch (Exception | StackOverflowError e) {
                    System.err.println("[McAgentVoiceBridge] Text handler error: " + e.getClass().getSimpleName() + ": " + e.getMessage());
                }
            }
            ws.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onBinary(WebSocket ws, ByteBuffer data, boolean last) {
            byte[] arr = new byte[data.remaining()];
            data.get(arr);
            binAcc.write(arr, 0, arr.length);
            if (last) {
                byte[] full = binAcc.toByteArray();
                binAcc.reset();
                try {
                    onBinary.accept(full);
                } catch (Exception | StackOverflowError e) {
                    System.err.println("[McAgentVoiceBridge] Binary handler error: " + e.getClass().getSimpleName() + ": " + e.getMessage());
                }
            }
            ws.request(1);
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket ws, int statusCode, String reason) {
            drop(ws, "closed (" + statusCode + ": " + reason + ")");
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public void onError(WebSocket ws, Throwable error) {
            String desc = error == null ? "unknown" : (error.getClass().getSimpleName() + ": " + error.getMessage());
            drop(ws, "error (" + desc + ")");
        }

    }
}
