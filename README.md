<p align="center">
  <img src="./assets/logo.png" alt="Hepcat GPT" width="140" />
</p>

# Hepcat GPT v2.0

**Hepcat GPT** 是基于 **OpenAI Responses API** 驱动的独立 QQ 机器人网关，作为 **[Hepcat Bot](https://github.com/Hepcatw/hepcat-bot)** 的 OpenAI 原生姊妹版本，配合 OneBot v11 协议端（SnowLuma / NapCat 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置响应式 Web 控制台（`127.0.0.1:8092`）。

> [!TIP]
> **v2.0.0 重大升级**：全面对齐 Hepcat Bot v2.0 架构——三层记忆架构 + 客观事实人物 Wiki（4 人合批编译）、好感度前台彻底解耦与防刷防污染、分群精细插话/追问控流与结束语拦截、自主偷表情包 + Vision 自动打标引擎、风格模仿（Mimic）、以及 `enqueueChat` / `unhandledRejection` 网关防崩加固。

## 核心特性

- **原生 OpenAI Responses API 客户端 & 精准费用计量**：
  - 通过 [shared/openai-client.mjs](./shared/openai-client.mjs) 与 [shared/openai-pricing.mjs](./shared/openai-pricing.mjs) 原生对接 OpenAI Responses API（兼容自定义 Base URL / 中转站），支持流式工具调用、Web Search、推理深度（reasoning effort）动态路由、Token / Cached Input / USD 实时费用统计与预算监控。
  - 通过 [shared/openai-media-tools.mjs](./shared/openai-media-tools.mjs) 支持图片、语音、视频等多模态媒体解析。
- **三层记忆架构、4 人合批客观人物 Wiki 与解耦好感系统**：
  - **Layer-1 只追加原始账本**：白名单群聊 `chat_log` 长期留存，支持随时溯源与游标快进防积压（`fastForwardStaleDistillCursor`）。
  - **Layer-2 客观事实人物 Wiki 页**：[shared/memory-distiller.mjs](./shared/memory-distiller.mjs) 后台自动将活跃群友的碎片记忆综合为 90~200 字干净客观画像，支持 **4 人合批编译（`WIKI_BATCH_SIZE = 4`）**，节省约 75% 冷启开销；失败自动降级单人编译。
  - **Layer-3 精准召回 & 解耦好感度**：JS BM25 + 本地 CPU ONNX 语义向量 RRF 融合检索；好感度彻底退出前台 Prompt，仅由后台蒸馏器按冷却/上限或主人 `/好感` 指令调整。
- **自主偷表情包 & Vision 自动打标引擎（[shared/stickers.mjs](./shared/stickers.mjs)）**：
  - 零内置固定猫娘表情，100% 从真实聊天中自主收集高复用表情包，支持 MD5 去重、LRU 淘汰、Vision 自动生成语义描述/情绪分类/标签，回复时按语义自动挑选最贴合的表情。
- **风格模仿引擎（[shared/mimic.mjs](./shared/mimic.mjs)）**：
  - 支持在指定群聊学习目标说话风格并自动在目标活跃时智能避让，不抢戏、不露馅。
- **0-Token 本地群聊插话与追问控流（[sidecars/gateway/lib/chime-engine.mjs](./sidecars/gateway/lib/chime-engine.mjs)）**：
  - 支持**分群独立覆盖参数**（`probability`、`cooldownMin`、`maxPerHour`、`requireInterestOrOwner`、`chimeKeywordsOverride`、`coldSessionIdleMin`、`followUpMaxReplies`、`followUpWindowMs`、`followUpSameSpeakerFastMs`、`followUpSemanticMinSim`、`followUpSameSpeakerOnly`）。
  - 内置寒暄结束语拦截（`FOLLOW_UP_DEAD_END_RE`）、其他 Bot 名字/菜单签名 0-token 自动识别防互刷、冷会话低信号门控与本机 ONNX 余温语义相关性判断。
  - 结合共享 ML 守护进程（[shared/ml-daemon.mjs](./shared/ml-daemon.mjs)）与智能防抖（[shared/smart-debounce.mjs](./shared/smart-debounce.mjs)），自动识别用户“话还没说完”并动态延长防抖窗口。
- **网关稳定性加固**：
  - 修复 `enqueueChat` 派生 `finally` Promise 导致的 `unhandledRejection` 崩溃风险，并内置全局 `unhandledRejection` 日志兜底；支持本地 Unix Socket IPC 与 `/restart-after-turn` 本轮回复后无感优雅重启。
- **Web 控制面板（`http://127.0.0.1:8092`）**：
  - 通过 [app/web-panel.mjs](./app/web-panel.mjs) + [app/panel.html](./app/panel.html) 提供移动端自适应管理后台，支持运行总览、Token & 费用统计、群聊权限、人设卡片、偷表情库管理、长期记忆与群友档案编辑。

## 环境要求

- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，核心网关零额外 `npm install` 依赖）
- **OpenAI API Key**（或兼容 OpenAI Responses API 的中转地址与密钥）
- 兼容 **OneBot v11** 的 QQ 协议端（SnowLuma / NapCat 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频与图片预处理
- *（可选）* `onnxruntime-node` + `bge-small-zh-v1.5` 模型（放于 `models/` 或 `HEPCAT_DATA_DIR/models`）：启用本地 0-token 语义检索与智能防抖

## 快速启动

```bash
git clone https://github.com/Hepcatw/hepcat-gpt.git
cd hepcat-gpt

# 1. 启动网关（后台运行可配合 nohup / setsid / systemd）
HEPCAT_BACKEND=openai \
HEPCAT_DATA_DIR="$HOME/.hepcat-gpt/data" \
HEPCAT_IPC_SOCK="/tmp/hepcat-gpt-ipc.sock" \
node --disable-warning=ExperimentalWarning ./sidecars/gateway/gateway.mjs

# 2. 启动 Web 控制面板（默认监听 http://127.0.0.1:8092）
HEPCAT_BACKEND=openai \
HEPCAT_DATA_DIR="$HOME/.hepcat-gpt/data" \
HEPCAT_IPC_SOCK="/tmp/hepcat-gpt-ipc.sock" \
HEPCAT_WEB_PORT=8092 \
node ./app/web-panel.mjs
```

启动后打开 `http://127.0.0.1:8092`，填入你的 **OneBot HTTP / WS 地址**、**主人 QQ**、**OpenAI Base URL & API Key** 以及白名单群号即可开始聊天。

## 相关项目

- **[Hepcatw/hepcat-bot](https://github.com/Hepcatw/hepcat-bot)**：基于 Antigravity CLI (`agy acp`) 驱动的姊妹版本（支持轻/重双进程隔离与主人编程模式）。

## License

[MIT](./LICENSE)
