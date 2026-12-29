# McAgent 战斗与训练

[Web 训练中心 V5.1 至 V6.0 与 Ubuntu 操作说明](CENTER.md) 支持按时间或局数排程、智能切换离线与实战、分级考试和毕业后随机世界生存。下文介绍独立命令行用法。

没训练也能直接用规则战斗。训练用独立进程，训练结果只写到本机，需手动安装才会进入游戏。生产端只需要 Node。训练和模拟评估不需要大模型密钥、Minecraft 账号或 GPU。

## 1. Ubuntu 首次安装

建议 Ubuntu 24.04、Python 3.12、Node.js 22.13 以上的 22.x。请将包含 training/center.py 的当前源码放到新目录，保留原来的游戏目录和存档。

```bash
sudo apt update
sudo apt install -y git curl python3-venv openjdk-21-jre-headless
# 在当前源码根目录执行
# 已安装 nvm 时，用仓库内的 .nvmrc 选择 Node。也可以自行安装 Node 22 和 npm。
if command -v nvm >/dev/null; then nvm install 22 && nvm use 22; fi
node -v
npm -v
python3 --version
bash training/setup.sh
source .venv-combat/bin/activate
```

安装脚本会在当前项目运行 `npm ci`，建立 `.venv-combat` 并运行一次离线模拟。看到 `Arena OK (601,)` 代表一局能结束，是否取胜看 `success`。新终端需回到仓库根目录并重新激活虚拟环境。仅跑模拟时可以省略 Java。

## 2. 先在模拟场跑通

```bash
npm test
python training/test_training.py
python training/combat.py train --scenario auto --steps 16384 --out training/runs/first
python training/combat.py eval --scenario auto --episodes 30 --model training/runs/first/candidate.json --out training/runs/first
```

这组命令会训练一个小模型，再用每项 30 局的相同起始种子对照简化追打、规则、模型和混合策略。报告在 `training/runs/first/eval-sim.json`。重点看分场景完成次数、死亡次数、超时、平均剩余生命和步数。撤退以拉开距离为成功条件。模拟场近似了移动、受击、弹道与冷却，地形和服务器延迟会影响实际结果。

| 场景 | 目标 |
| --- | --- |
| `zombie` | 石剑和盾对付一只僵尸 |
| `skeleton` | 对付骷髅，练习弓箭和防御 |
| `pack` | 对付三只僵尸 |
| `mixed` | 应对僵尸、骷髅和苦力怕 |
| `escape` | 从两只僵尸之间撤离，最近距离达到 9 格 |
| `duel` | 仅模拟。默认对手用规则，可用 `--opponent 路径/candidate.json` 指定旧模型 |
| `terrain` | 仅模拟。在带台阶、冰面和高度差的场地对付僵尸 |
| `clutch` | 仅模拟。练习下落时启动落地水 |

训练用 `auto` 会按表中顺序进阶，当前关最近 40 局至少完成 32 局后进入下一关，约 20% 的回合复习前面的关卡。卡关时可单练一关，或用 `random` 混合采样。评估用 `auto` 或 `random` 都覆盖该环境下所有场景。

## 3. Ubuntu 验证 Fabric 1.21.11

用 Java 21。先确认端口 25576 空闲。脚本下载并校验 Fabric 启动器，提示时请本人阅读 [Minecraft EULA](https://aka.ms/MinecraftEULA)，同意再输入 `yes`。首次启动还需要联网下载游戏服务端和依赖。

```bash
java -version
bash training/setup-fabric.sh
python training/combat.py smoke --backend fabric --scenario zombie
```

只在看到 `Arena OK` 后继续。首次建议验证一小批，再开长时间训练。

```bash
python training/combat.py train --backend fabric --scenario zombie --steps 512 \
  --resume training/runs/first/checkpoint.zip --out training/runs/real
python training/combat.py eval --backend fabric --scenario zombie --episodes 3 \
  --model training/runs/real/candidate.json --out training/runs/real
```

- 训练进程自行启动和停止独立服，无需 `npm start`。单独启动默认监听 `127.0.0.1:25576`，通过 Web 开启时监听[局域网观战地址](CENTER.md#进入游戏观战)，离线训练账号为 `MGTrainer`，并行时增加数字后缀。同一时间只开一个 Fabric 训练或评估进程。不要转发这个端口。
- 隔离目录为 `training/server/`，世界为 `mg_training`。每局都会清背包、清场、传送和召怪。绝不能将已有存档或正式服目录放在该路径。训练进程不向已有服务器发送控制台命令。
- 启动失败请查 `training/server/logs/latest.log`、Java 版本、端口和下载情况。报告在 `eval-fabric.json`。真实服随机行为、延迟和出生装备会影响复现，多轮比较再决定是否启用。

## 4. 长训与续训

R7 4800H 可以先用 2 个 PyTorch CPU 线程给小游戏模型训练，给 Java 和 Node 留出资源。Linux 安装脚本默认使用 CPU 版 PyTorch。可选 CUDA 和对照测试见 [V4 模型说明](MODEL.md#训练设备与并行)。真实服一个决策约 0.2 秒，重置、网络和服务器延迟会增加耗时。以下命令从第 3 步续训，最多约 16 小时。嫌吵可以把 `--hours` 改成 10。

```bash
python training/combat.py train --backend fabric --scenario auto --threads 2 \
  --hours 16 --steps 1000000 --checkpoint 2048 \
  --resume training/runs/real/checkpoint.zip --out training/runs/real
python training/combat.py eval --backend fabric --scenario auto --episodes 10 \
  --model training/runs/real/candidate.json --out training/runs/real
```

`--steps` 表示本次新增步数，PPO 按每个 MG 各采集 256 步一批更新。步数和时长先到者结束，保存和导出还需要少许时间。按一次 Ctrl+C 后等待保存完成。重跑同目录请用该目录自己的 `--resume`，也可以从已有断点分出一个新目录。只加载自己可信的断点。断点保留模型、优化器与课程级别，未完成的一局和最近 40 局的统计会重新开始。

| 输出 | 用途 |
| --- | --- |
| `episodes.csv`、`runs.jsonl` | 每局结果与每次运行参数 |
| `checkpoint.zip` | 继续训练，默认每 2048 步保存，结束时再存一次 |
| `candidate.json` | 给 Node 使用的模型，导出前对照 64 组 PyTorch/Node 动作 |
| `candidate.onnx` | 备用导出，仅含 logits，需在外部应用动作掩码再选最大值 |

## 5. 在 MG 上对比和回退

把通过评估的 `candidate.json` 复制到运行 MG 的机器。以下假设训练与运行在同一目录。若跨机器，替换命令中的文件路径。

```bash
node training/model.mjs install training/runs/real/candidate.json
```

在运行 MG 的项目 `.env` 中设置以下选项，然后重启一次 MG。先观察模型的选择，确认结果再切到混合或模型模式。

```dotenv
NPC_ALLOW_COMBAT=true
MG_COMBAT_MODE=shadow
MG_COMBAT_RECORD=true
```

| 模式 | 实际控制 |
| --- | --- |
| `rule` | 默认，规则选动作，无需权重 |
| `shadow` | 规则控制，记录模型建议和分歧 |
| `hybrid` | 平时规则辅助撤退、出刀、举盾和进食。低血量、来箭或苦力怕靠近时由模型选招 |
| `ml` | 训练、考试和实战均由模型选择合法动作，危险时也不强制接管 |

模型缺失、格式不符、推理异常或超过 10 毫秒时回退规则。恢复纯规则只需切为 `rule`。已经替换过有效模型时也可执行 `node training/model.mjs rollback` 恢复上一版，下一场生效。安装命令不会自动切换策略。

Web 技能列表和大模型都能使用 `combat_status` 查看敌人、武器、副手和上次回退原因。用 `attack_mob` 单次覆盖默认模式，例如对付骷髅。

```json
{"objective":"kill","mob":"skeleton","strategy":"rule","weapon":"auto","offhand":"shield","max_distance":16}
```

- `kill` 与 `xp` 需确认目标死亡，经验入账另算。`boss` 需要明确指定种类，使用通用战斗逻辑。`defend` 守住自身，`escape` 优先脱险。纯规则和影子模式下低血量会主动撤离。
- 主手支持 `auto/sword/axe/bow`，副手支持 `auto/shield/totem/keep`。只用现有物资，保留已穿装备。遇袭自保直接走本地逻辑，可能中止当前任务。
- 录制默认关。开启后在 `data/combat/fights.jsonl` 写入状态、动作、结果与分歧。PPO 使用训练场实时交互学习，日志只供复盘。真实玩家 PvP、视频模仿、重锤和长矛专用招式、鞘翅飞行暂未接入。

## 训练接口

Node 负责战场观察、动作过滤和执行。Python 通过本地管道连接 Gymnasium 和 MaskablePPO。[V4 模型](MODEL.md) 采用 601 个原始值、862 维编码和 32 个动作。生产端直接用 JavaScript 执行策略网络。v1、v2 和 v3 的 JSON 仍可用于推理，已有 v3 Python 断点续训时自动升格为 v4，更早的断点需重新训练。
