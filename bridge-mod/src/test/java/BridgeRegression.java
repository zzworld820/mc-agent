package com.mcagent.voicebridge;

import java.nio.file.Files;
import java.nio.file.Path;

/** 直接测试 jar 中的解析器和实际信令回调，无须启动 Minecraft。 */
public final class BridgeRegression {
    public static void main(String[] args) throws Exception {
        String detail = args.length == 0 ? "usage: whisper-cli\n".repeat(400) : Files.readString(Path.of(args[0]));
        McAgentVoicePlugin plugin = new McAgentVoicePlugin();
        var receive = McAgentVoicePlugin.class.getDeclaredMethod("onBridgeText", String.class);
        receive.setAccessible(true);
        for (String msg : new String[]{detail, "中文".repeat(4096), "a\\b\\c\"d\n"}) {
            String json = "{\"type\":\"error\",\"code\":\"VOICE_ERROR\",\"message\":" + MiniJson.quote(msg) + "}";
            if (!msg.equals(MiniJson.getString(json, "message"))) throw new AssertionError("message mismatch");
            receive.invoke(plugin, json);
            receive.invoke(plugin, "{\"type\":\"speech_ack\",\"player\":\"zz\"}");
        }
        System.out.println("PASS bridge long messages and next speech_ack");
    }
}
