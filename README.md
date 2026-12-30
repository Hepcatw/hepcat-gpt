<p align="center">
  <img src="./assets/logo.png" alt="Hepcat GPT" width="140" />
</p>

# Hepcat GPT v2.1.0

**Hepcat GPT** 是基于 **OpenAI Responses API** 驱动的独立 QQ 机器人网关，作为 **[Hepcat Bot](https://github.com/Hepcatw/hepcat-bot)** 的 OpenAI 原生姊妹版本，配合 OneBot v11 协议端（SnowLuma / NapCat 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置响应式 Web 控制台（`127.0.0.1:8092`）。

[下载 v2.1.0](https://github.com/Hepcatw/hepcat-gpt/releases/tag/v2.1.0) · [更新日志](./CHANGELOG.md) · [升级与回退](#升级与回退)

## Responses 会话与费用

- 网关直接调用 [OpenAI Responses API](./shared/openai-client.mjs)，支持自定义 Base URL、推理强度、工具调用、图片和语音处理。使用兼容服务时，先确认它支持所需的接口和工具。
- [空闲轮换](./sidecars/gateway/lib/idle-rotation.mjs) 以最后一次有效对话为基准。空闲 30 分钟后结束旧会话，下次收到有效消息再创建新会话。网关重启后无法核实的旧消息留给后台整理。
- 面板分别统计输入、缓存输入和输出 Token。费用依据用量与配置价格估算，实际账单以服务商为准。

## 群聊与模仿本尊

在控制面板分群设置插话关键词、概率、冷却和追问上限。可选的本地向量服务用于语义检索与判断是否继续接话。表情包收集与视觉打标按配置运行。

启用[模仿本尊](./shared/mimic.mjs)前，请取得当事人同意，指定学习对象和允许使用的群。目标活跃时可避让。普通群聊无需开启模仿。

## 记忆如何更新

例如，群友把周六的约定改到周日。聊天记录保留变更经过，后台从记录提取事实，回答时优先使用仍然有效的约定。发现 Wiki 写错时，在面板打开人物卡，跳转到来源记忆修正，后续编译会重新检查证据。

| 操作 | 对记忆的影响 |
| --- | --- |
| 群里提到某人 | 先识别身份，再按需加载允许展示的详细 Wiki |
| 拉黑用户或群移出白名单 | 历史保留，相关内容暂停召回、后台整理及跨群引用。恢复权限后重新核验 |
| 私聊去重 | 隐藏的重复记忆不计入本次展示或续期 |
| 开启好感度 | 后台评估有明确对象的互动，普通聊天不注入分数，也不为单句额外调用模型算分 |

已取消每日自动结晶，原有记忆继续保留。展示冷却和有效命中续期分别记录。可选的旧记忆压缩与会话轮换独立运行。

空闲时间控制本地会话生命周期，无法保证服务端缓存命中。后台整理和 Wiki 编译可能产生额外模型用量。

## 升级与回退

1. 先记录当前版本和实际使用的 `HEPCAT_DATA_DIR`。停止网关、面板及其他写入该目录的进程，完整备份数据目录和本地启动配置。
2. 在新目录解压 v2.1.0 源码，或在干净的 Git 工作区运行 `git fetch --tags` 和 `git switch --detach v2.1.0`。保留原来的数据目录、模型路径及端口设置。
3. 用原配置启动网关和面板，等待 SQLite 自动迁移完成。核对账号、群白名单、人物档案和历史记录，确认只有一个网关连接该账号。
4. 如需回退，先停服并另存升级后数据，再配套恢复旧代码与升级前备份。备份之后的新消息需要另行保留。

## 环境要求

建议使用已验证的 Node.js 22.20.0。面板默认绑定本机回环地址，请勿直接暴露到公网。

- **Node.js `>= 22.13`**（使用内置 `node:sqlite`，核心网关零额外 `npm install` 依赖）
- **OpenAI API Key**（或兼容 OpenAI Responses API 的中转地址与密钥）
- 兼容 **OneBot v11** 的 QQ 协议端（SnowLuma / NapCat 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频与图片预处理
- *（可选）* `onnxruntime-node` + `bge-small-zh-v1.5` 模型（放于 `models/` 或 `HEPCAT_DATA_DIR/models`）：启用本地 0-token 语义检索与智能防抖

## 快速启动

```bash
git clone --branch v2.1.0 https://github.com/Hepcatw/hepcat-gpt.git
cd hepcat-gpt

# 在同一终端启动网关和面板，网关在后台运行
HEPCAT_BACKEND=openai \
HEPCAT_DATA_DIR="$HOME/.hepcat-gpt/data" \
HEPCAT_IPC_SOCK="/tmp/hepcat-gpt-ipc.sock" \
node --disable-warning=ExperimentalWarning ./sidecars/gateway/gateway.mjs &

# 2. 启动 Web 控制面板（默认监听 http://127.0.0.1:8092）
HEPCAT_BACKEND=openai \
HEPCAT_DATA_DIR="$HOME/.hepcat-gpt/data" \
HEPCAT_IPC_SOCK="/tmp/hepcat-gpt-ipc.sock" \
HEPCAT_WEB_PORT=8092 \
node ./app/web-panel.mjs
```

启动后打开 `http://127.0.0.1:8092`，填入你的 **OneBot HTTP / WS 地址**、**主人 QQ**、**OpenAI Base URL & API Key** 以及白名单群号。首次启动默认试运行，确认日志与账号无误后关闭 Dry Run 才会实际发送。双实例请分开设置数据目录、IPC 地址和面板端口。

## 相关项目

- **[Hepcatw/hepcat-bot](https://github.com/Hepcatw/hepcat-bot)**：基于 Antigravity CLI (`agy acp`) 驱动的姊妹版本（支持轻/重双进程隔离与主人编程模式）。

## License

[MIT](./LICENSE)
