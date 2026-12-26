# McAgent 游戏内语音桥接协议（`/ws/voice`）

本项目提供 Node.js 语音服务、Web 测试页和以下协议。Fabric 桥接模组位于 `bridge-mod/`，需要装在运行世界的服务端，单人游戏使用当前实例的 mods 文件夹。仅安装 Simple Voice Chat（SVC）不会自动传音给 MG。桥接端需要取得玩家授权的语音、解码、标识说话人，并把 MG 回复送回游戏。

## 更新现有桥接

退出游戏和 MG 后，在项目根目录执行 `bash bridge-mod/build.sh && bash bridge-mod/install.sh`。安装脚本默认更新本机 1.21.11-mcagent 实例，可传入其他实例的 mods 目录作为第一个参数。旧包会备份到 data/bridge-backups。再次启动游戏和 MG 后应看到“桥接版本 0.1.1”。仅重启 MG 无法更新已加载的 Java 类。

## 本机验证

1. 启动 MG，打开 [语音控制台](http://localhost:3000)，选择语音页。测试页需要从运行 MG 的电脑访问。关闭游戏语音后仍可本机试听。
2. 选择合成引擎和音色并保存。macOS 可先选本机离线音色，检查试听结果中的实际引擎和是否回退。云端语音接口的密钥与聊天模型密钥独立。更换服务地址的主机或端口后，请重新填写密钥。接口和模型保存后才用于试听。
3. 选择识别服务并保存。本机识别需要安装 whisper-cli 并指定 VOICE_WHISPER_MODEL_PATH。百炼选择 qwen3-asr-flash 并按所在地域配置兼容接口。使用云端时录音将发给该服务。录音解码及游戏播报需要 ffmpeg。
4. 点击“测试 MG 识别（不执行）”，说话后再次点击。文字只会填入输入框，确认并发送才执行。旁边的“浏览器识别并发送”使用浏览器识别，直接执行，无法验证 MG 识别引擎。取消公屏不影响任务执行。
5. 运行 npm test 验证模拟桥接协议。模拟测试不验证实际 Fabric 版本兼容性、云端账户或游戏内收听效果。

所有语音桥接通信直接复用 McAgent Web 控制台的 **`3000` 端口**：

- **WebSocket 地址**：`ws://localhost:3000/ws/voice`（默认仅本机原生客户端）
- **音频规格**：`48000 Hz`、`16-bit signed little-endian PCM`、单声道（`channels = 1`）、每帧 `20ms`（`960 samples` = `1920 bytes`），直接对齐 Simple Voice Chat 的 Opus 帧格式。

---

配置 VOICE_BRIDGE_TOKEN 后，原生桥接在升级连接时必须设置 Authorization 请求头，值为 Bearer 加空格及令牌。本机也需携带。跨机请通过加密通道连接，不要将整个控制台端口暴露到公网。桥接有权以玩家名提交任务，只允许可信桥接接入，桥接端应以实际身份校验说话者。

## 1. 服务器 Mod 自动探测机制

McAgent 在进服后会自动检测目标 Minecraft 服务器是否安装语音 Mod：

1. **协议层检测**：监听服务端 `minecraft:register` 插件通道，检查是否包含 `voicechat:*`（Simple Voice Chat）或 `mcagent:voice*`。
2. **桥接连接检测**：检查 `/ws/voice` 是否有 `role: "mod"` 的 Fabric 桥接客户端接入。
3. **自动启停**：
   - 未检测到 Mod 或桥接未连接 → 游戏内语音状态自动置为 `disabled_no_mod`（关闭），不合成、不推送音频，不影响 Mineflayer 正常游玩；
   - 机器人在线、启用游戏内语音且桥接明确报告 svcAvailable 为 true → 自动进入 `active` 状态，启用双向游戏内 3D 语音。

---

## 2. 握手信令

连接成功后，McAgent 立即下发：

```json
{
  "type": "welcome",
  "clientId": "a1b2c3d4e5f6",
  "npcName": "阿方",
  "audioSpec": { "sampleRate": 48000, "channels": 1, "frameMs": 20, "encoding": "pcm_s16le" }
}
```

Fabric 桥接 Mod 在 10 秒内上报一次身份。服务器通道只作提示。默认要求桥接明确确认 SVC 可用。状态改变请重新连接。手动设置 VOICE_REQUIRE_SERVER_MOD=false 可跳过 SVC 检查，仍需桥接连接。

```json
{
  "type": "hello",
  "role": "mod",
  "modVersion": "0.1.0",
  "svcAvailable": true
}
```

---

## 3. 上行：玩家在游戏内按键说话（Mod → McAgent）

每条连接同时处理一段语音。请用专用按键或启用唤醒词，以免普通聊天意外触发真实任务。上一段尚未返回时，新输入会收到 VOICE_BUSY。最长 30 秒，超出时整段丢弃。录音未识别完成时断线或关闭语音会丢弃这次输入。已经启动的游戏任务需另行停止。

1. 玩家按下 Simple Voice Chat 说话键（检测到首帧语音）：
   ```json
   { "type": "speech_start", "player": "zz", "sampleRate": 48000 }
   ```
   > 收到 `speech_start` 时，McAgent 会自动打断阿方当前未播完的语音（Barge-in）。
2. 连续发送 **Binary 帧**：Opus 解码后的 16-bit LE PCM 音频块（建议 20ms 一帧，1920 字节）。
3. 玩家松开按键或静音超时（如 450ms）：
   ```json
   { "type": "speech_end" }
   ```
4. McAgent 识别并交给阿方思考执行，完成后同时发送游戏聊天文字与下行语音流，并返回摘要：
   ```json
   { "type": "asr_result", "ignored": false, "text": "阿方去挖点煤", "reply": "好呀，我这就下去挖煤。" }
   ```

---

## 4. 下行：阿方御姐音 3D 播报（McAgent → Mod）

1. 开始播报信令：
   ```json
   {
     "type": "tts_start",
     "utteranceId": "9f8e7d6c5b4a",
     "speaker": "AgentBot",
     "npcName": "阿方",
     "text": "好呀，我这就下去挖煤。",
     "emotion": "normal",
     "sampleRate": 48000,
     "channels": 1,
     "frameMs": 20,
     "totalFrames": 82,
     "durationMs": 1640,
     "position": { "x": -572.5, "y": 66.0, "z": 27.5 }
   }
   ```
2. 每 20ms 下发一个 **Binary 帧**：每帧固定 `1920 bytes`（48kHz 单声道 20ms PCM），Mod 端可直接送入 Simple Voice Chat 的 `OpusEncoder` 并通过绑定在 `AgentBot` 实体上的 `EntityAudioChannel`（或 `LocationalAudioChannel`）播放 3D 空间声音。
3. 播报结束：
   ```json
   { "type": "tts_end", "utteranceId": "9f8e7d6c5b4a" }
   ```
4. 紧急打断（玩家插话或喊「停下」）：
   ```json
   { "type": "tts_cancel", "reason": "player_speech_start" }
   ```
   Mod 端收到后立即清空播放队列停止发声。
