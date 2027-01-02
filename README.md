<p align="center">
  <img src="./assets/logo.png" alt="Hepcat GPT" width="140" />
</p>

# Hepcat GPT v3.0

**Hepcat GPT** 是基于 **OpenAI Responses API** 原生驱动的独立 QQ 机器人网关，作为 **[Hepcat Bot](https://github.com/Hepcatw/hepcat-bot)** 的 OpenAI 原生姊妹版本，配合任意 OneBot v11 协议端（SnowLuma / NapCat / Lagrange 等）即可收发消息。同时支持 **电脑端（Windows / macOS / Linux）** 与 **手机端（Android Root Debian chroot / Termux proot）**，内置移动端自适应 Web 控制台（默认 `http://127.0.0.1:8092`）。

> [!TIP]
> **v3.0（Memory v5 架构）核心升级**：物理移除未使用的 `acp-client.mjs` 以及全部旧版向量模型（Embedding）、重排器（Reranker）、本地 4B 事实校验模型、余弦联想图、群公共 Wiki 旧模块与跨群自动预塞摘要；全面定型为 **进程内零端口 OpenAI 原生按需记忆工具 + 单人私聊极薄线索 + SQLite FTS5 全文账本 + 分群档案字段与 4 人合批客观人物 Wiki + 跨发言打包云端事实审核 + 无向量规则周度审计 + 零正则代码段协议解析 + 可视化检索调用日志**，并保留精准美元费用/余额倒扣计量、被动自动偷表情包 + Vision 打标、风格模仿、原生画图/改图与 TTS 语音能力。

---

## 长期记忆系统（Memory v5 架构详解）

传统聊天机器人依赖「每轮向量相似度预塞 Top-K 记忆 + 向量联想图扩散」，不仅在日常闲聊中平白消耗大量输入 Token、容易被无关旧事带偏语境，而且面对“今天早上群里聊了什么”、“帮我总结一下某群友”、“他的考试是哪天”这类带明确时间窗或人物归属的问题时极易漏检，还需要在本地常驻数 GB 的向量与小语言模型。

Hepcat GPT v3.0 与 Hepcat Bot 共享同构的 **Memory v5 按需只读检索与全链路原话溯源内核**，无需任何本地向量模型或本地校验 LLM：

```text
                        用户消息 / 群聊消息流
                                 │
        ┌────────────────────────┼────────────────────────┐
        ▼                        ▼                        ▼
   显式斜杠记忆指令         对话即时记 (<mem>)       后台批量蒸馏 / 轮换提炼
 (/记住 /忘掉 /不记我)     (当轮回复顺带静默标签)      (self-distill / rotation)
        │                        │                        │
        │                 零正则剥离 + 当轮账本锚定        0-Token 复读/水话降噪
        │                        └───────────┬────────────┘
        │                                    ▼
        │                  跨发言打包云端快速模型事实审核
        │                  (真伪核验 / 区分事实·传闻·猜测·玩笑)
        └────────────────────────┬───────────┘
                                 ▼
                   统一事实写入器 & 原话溯源绑定
             (同事实去重合并 / 规则注入拦截 / memory_source_refs)
                                 │
        ┌────────────────────────┼────────────────────────┐
        ▼                        ▼                        ▼
  6 档分级长期事实库       分群档案与客观人物 Wiki      FTS5 原始对话与事实账本
 (固定留存窗 / 到期归档)   (4人合批合成 / 关系三元组)   (CJK 分词 / 毫秒级时间线)
        └────────────────────────┼────────────────────────┘
                                 ▼
                     会话作用域与隐私黑名单实时过滤
                                 │
                 ┌───────────────┴───────────────┐
                 ▼                               ▼
     Layer 2 单人私聊极薄线索        进程内 4 个 OpenAI 只读记忆工具
   ([SPEAKER_HINT] / 24h 冷却)       (查人物 / 按日期 / 查事件 / 核原文)
                 └───────────────┬───────────────┘
                                 ▼
                OpenAI Responses 回复生成 & 检索可视化日志
```

### 1. 三条记忆写入链路与云端事实审核

1. **显式斜杠记忆指令（`sidecars/gateway/lib/memory-commands.mjs`）**
   - 已授权群聊与私聊成员均可直接发送 `/记住 <内容>`（或 `/remember`）、`/忘掉 <关键词>`（或 `/forget`）、`/不记我`、`/恢复记忆`（或 `/nomemory [on|off]`）。
   - 严格基于 OneBot 结构化消息段匹配首行斜杠指令（不做自然语言正则猜测，绝不误触发日常聊天、引用或代码块），内置密码/API Key 敏感信息拦截与 Prompt 行为规则注入防护。
2. **对话即时记（`<mem:...>` 静默协议标签）**
   - 当聊天中出现用户明确要求记住的内容或重要新事实时，模型在当轮回复末尾顺带输出隐藏标签 `<mem:级别|内容>`（多人群聊使用 `<mem:级别|QQ或群公共|内容>` 明确归属），**零额外 API 请求即可当轮捕获**。
   - **零正则剥离 + 原话证据门控**：[shared/outbound.mjs](./shared/outbound.mjs) 基于纯字符状态机 [shared/code-spans.mjs](./shared/code-spans.mjs) 在发送 QQ 消息前静默剥离代码外协议标签（聊天气泡完全不可见，代码块内示例零误伤），同步核验**当轮真实聊天账本原话必须支撑该事实**，随后推入持久化队列 `pending_inline_memories`，由快速后台模型（`openaiFastModel`）异步完成云端真伪审核后落库（面板显示为「对话即时记」）。
3. **后台批量蒸馏与空闲轮换提炼（[shared/memory-distiller.mjs](./shared/memory-distiller.mjs)）**
   - 会话积累足够有效消息（默认满 200 条或每 120 分钟扫描）或满 30 分钟空闲会话轮换时，先在本地 0-Token 过滤纯表情、复读与水话，再按行号与逐字原话引用批量提炼长期事实、分群人物档案字段、有原文证据锚定的人物关系与好感度变化（内置 OpenAI `status: "incomplete"` 截断检测与结构化错误重试，审核遇截断严格 fail-closed）。
   - **跨发言打包审核与原话溯源**：[shared/memcore/fact-auditor.mjs](./shared/memcore/fact-auditor.mjs) 单批最多跨发言合并 12 条候选并去重证据块；[shared/memcore/writer.mjs](./shared/memcore/writer.mjs) 自动与既有「对话即时记」同事实合并，并通过 `memory_source_refs` 永久记录原始 `chat_log` 消息 ID，支持日后随时用更强模型基于原始对话无损重提炼。

### 2. 结构化存储、6 档留存、人物 Wiki 与无向量周度审计

- **6 档分级留存与到期自动归档（严格只读检索 · 零自膨胀）**：

  | 留存档位 | Tier ID | 基础留存期 | 适用场景与生命周期规则 |
  | :--- | :---: | :---: | :--- |
  | **永久** | `0` | 长期保留（不过期） | 核心身份背景、长期稳定偏好、明确要求永久记住的事项（周度审计严格保护） |
  | **重要** | `3` | 180 天 | 重要经历、中长期计划、关键学业/工作与人际事实 |
  | **一般** | `2` | 90 天 | 常规个人近况、日常习惯与阶段性安排 |
  | **小事** | `5` | 30 天 | 近期小事、短期兴趣与一般动态 |
  | **琐碎** | `1` | 14 天 | 零散日常片段与双周内短期状态 |
  | **短暂** | `4` | 3 天 | 临时状态与即时小插曲 |

  - 按需记忆查询工具与 Layer 2 线索全程**严格只读**，不会因模型查库而虚增命中计数或暗自改写留存档位；仅当同一事实在后续真实对话中被再次确认合并、或在控制台/指令中显式调整时才更新留存状态。
  - 带明确截止日期（`valid_until`，如考试、出行、待办日程）的事项到期后由每日老化维护自动归档。
- **人物墙、分群档案字段与 4 人合批客观人物 Wiki**：
  - 后台按同房间分组、每批最多 4 人合并编译 90～190 字（上限 210 字）纯文本客观人物 Wiki 画像（节省约 75% 提示词前缀开销，剔除传闻、玩笑与猜测，对云端审核驳回草稿记录 `wiki_reject:v1` 摘要避免无效重试，严格锁定来源作用域防跨群串台）。
  - 配合分群人物档案字段（`memory_profile_fields`）与人物关系三元组（`memory_relations`）在控制台「人物墙」集中展示；好感度（`−100 ~ +100`）与聊天 Prompt 彻底解耦，仅在后台异步评估或通过 `/好感` 查询。
- **SQLite FTS5 全文账本与 V6 自动清理**：
  - 基于 Node.js 内置 `node:sqlite` 与 CJK 单双字分词 FTS5 索引（[shared/memory-search-fts.mjs](./shared/memory-search-fts.mjs)），统一覆盖长期记忆与 `chat_log` 原始对话，毫秒级完成昵称、群名片、曾用名与 QQ 号映射检索；首次启动自动幂等执行 V6 迁移清理旧版遗留表与触发器。
- **无向量规则周度审计（Vectorless Weekly Audit）**：
  - [sidecars/gateway/lib/weekly-audit.mjs](./sidecars/gateway/lib/weekly-audit.mjs) 每周日凌晨自动运行纯结构化无向量候选筛查（7 字段身份与事件隔离、重复事实簇合并、子句冗余折叠、空话清理与同人物冲突核查），零向量模型依赖。

### 3. 进程内零端口按需检索：Layer 2 单人私聊极薄线索 + 4 个 OpenAI 函数工具

在 Memory v5 架构下，日常对话轮次**不再每轮硬塞 `[MEMORIES]` 列表或跨群摘要**：

1. **Layer 2 单人私聊极薄线索（[shared/memory-layer2-cues.mjs](./shared/memory-layer2-cues.mjs)）**
   - 为彻底杜绝多人群聊共享会话串台（A→B 跨发言人信息外泄），**公共群聊严格运行在仅追踪不注入（Shadow）模式**；仅在**合规单人私聊**命中当前发言人高相关未完结近期事件、已知主题或同作用域沟通偏好时，于 `[CURRENT]` 前注入单行不超过 140 字的 `[SPEAKER_HINT]` 可选背景（零整句截断、零额外 API 调用、零 `touchMemories` 自膨胀），并在完整可见回复送达后触发 **24 小时曝光冷却**。
2. **4 个进程内原生 OpenAI `function_call` 记忆工具（零子进程、零本地端口）**
   - [sidecars/gateway/lib/memory-tool-bridge.mjs](./sidecars/gateway/lib/memory-tool-bridge.mjs) 直接在网关进程内绑定会话租约代际，向 OpenAI Responses API 挂载 4 个只读工具：

   | 工具名 | 适用问题与核心能力 |
   | :--- | :--- |
   | `memory_query_person` | 按昵称、别名或 QQ 号查询人物身份（`purpose="identity"`）或完整画像总结（`purpose="intro"`，含人物 Wiki、分群档案字段、长期记忆、人物关系与近期代表发言） |
   | `memory_query_by_date` | 按结构化日期/相对偏移与时段（如 `morning`、`evening`、`early_morning` 或跨零点区间）回溯紧凑高密度聊天时间线与话题；自动跳过纯表情/纯图片水消息，支持配置 `memoryOtherBotIds` 过滤群内其他 Bot 噪音 |
   | `memory_query_event` | 按事件或关键词通过 FTS5 检索具体事项与前后脉络（如考试日期、约定安排） |
   | `memory_query_evidence` | 按记忆 ID 或聊天记录 ID 调取原始发言上下文做最终事实核证 |

   - **服务端硬隔离与预算控制**：`botId`、`scope`、`chatKey`、`isOwner` 全部由服务端从当前回合上下文强制注入，模型无法伪造越权范围；单次工具响应限制 `6000 B` UTF-8 字节预算，内置同轮缓存复用与重复调用熔断；普通群聊严格锁定本群数据，主人私聊支持按需跨白名单授权群查询。

### 4. 可视化检索调用日志与全链路级联隐私擦除

- **控制台「检索/日志」可视化面板**：
  - 打开 8092 Web 面板「长期记忆 → 检索/日志」，支持按 **全部 / 人物查询 / 日期查询 / 事件查询 / 原文核证 / 极薄线索** 6 类分类过滤。
  - 追踪卡片直观展示：调用时间、群名或私聊对象、工具徽章、结构化查询参数、执行耗时（`ms`）、`B / 6000 B` 字节预算进度条、同轮缓存命中 `⚡` / 预算裁剪 `✂️` / 潜水查后未插话 `🤫` 标记，以及可一键展开查看返回的人物 Wiki、记忆条目 `#ID` 与原始聊天片段。
- **全链路级联隐私擦除（[shared/memory-privacy.mjs](./shared/memory-privacy.mjs)）**：
  - 触发 `/忘掉`、开启 `/不记我` 禁记保护、权限变更或 **QQ 消息撤回**时，自动联动清除或隐藏对应的长期记忆、分群档案字段、人物 Wiki 引用、人物关系、群回复账本、FTS5 索引与检索调用日志；多机器人账号按 `bot_id` 全表严格隔离。

---

## 其他核心特性

- **原生 OpenAI Responses API 客户端 & 实时美元费用/余额倒扣**：
  - [shared/openai-client.mjs](./shared/openai-client.mjs) 与 [shared/openai-pricing.mjs](./shared/openai-pricing.mjs) 原生支持 OpenAI Responses API（兼容自定义 Base URL / 中转服务）、`web_search` 联网搜索、默认 30 分钟空闲会话轮换、`/think` 分会话或全局推理强度切换（`none / low / medium / high / xhigh / max`），完整保留 Reasoning `thoughtTokens` 明细（取消回合亦保留已完成轮次累计用量），并按模型单价实时统计 Cached Input / Output / Reasoning 美元费用与 `/余额` 倒扣估算。
- **原生多模态看图/听语音 + 画图/改图与 TTS 语音工具**：
  - [shared/openai-media-tools.mjs](./shared/openai-media-tools.mjs) 支持图片、语音、视频等多模态输入，并提供 `generate_image`（文生图 / 引用图片改图）与 `send_voice_message`（指定语气发送 QQ 语音条）原生函数工具。
- **被动自动偷表情包 + Vision 自动打标 & 风格模仿（Mimic）**：
  - [shared/stickers.mjs](./shared/stickers.mjs) 采用零内置图设计，从真实聊天中自动收集高复用表情包（MD5 标签集合合并去重、GIF 动图 `ffprobe` 多帧采样、LRU 淘汰、Vision 自动打标分类，亦支持 `/收图` 手动收藏），回复时按语境智能发表情；[shared/mimic.mjs](./shared/mimic.mjs) 支持学习指定目标说话风格并在本尊群内活跃时自动避让。
- **极轻本地智能防抖与结构化分群插话控流**：
  - 可选运行仅 **13 MB** 的 `debouncer-small` 语句完整度模型（通过按数据目录哈希隔离独立 Socket、20 分钟空闲自动退出的 [shared/ml-daemon.mjs](./shared/ml-daemon.mjs) 按需托管，识别分段打字自动延长合并窗口；无 ONNX 环境时自动使用规则防抖）。
  - [sidecars/gateway/lib/chime-engine.mjs](./sidecars/gateway/lib/chime-engine.mjs) 采用纯结构化群聊插话与追问门控，支持分群独立配置插话概率、冷却时间、每小时上限、机器人唤醒别名（`botAliases`）、其他 Bot 0-Token 屏蔽、检索侧其他 Bot 过滤（`memoryOtherBotIds`）、复读 `+1` 链与纯空消息过滤，允许模型输出 `NO_REPLY` 静默或仅贴 `<react:...>` 回应表情。
- **分层权限的实用斜杠指令 & Web 控制台（`http://127.0.0.1:8092`）**：
  - **已授权群聊与私聊成员均可用**：`/help`、`/model`、`/think`、`/reset`、`/停`、`/token`（仅限当前会话统计）、`/本轮用量`、`/上下文`、`/静音`、`/记住`、`/忘掉`、`/不记我`、`/恢复记忆`、`/记忆`、`/档案`（严格按当前房间隔离昵称与档案隐私）、`/收图`、`/偷图标签`、`/好感`、`/天气`、私聊 `/工作` 等。
  - **仅限主人账号（`requireOwner`）**：`/余额`、`/token 清空`、`/加白`、`/退白`、`/黑名单`、`/拉黑`、`/解封`、`/pause`、`/resume`、`/dryrun`、`/重启`、`/监控` 等账单与运维管理指令。

---

## 环境要求

- **Node.js `>= 22.5`**（使用内置 `node:sqlite`，核心网关零额外 `npm install` 依赖）
- **OpenAI API Key**（或兼容 OpenAI Responses API 的 Base URL 与密钥）
- 兼容 **OneBot v11** 的 QQ 协议端（SnowLuma / NapCat / Lagrange 等）
- *（可选）* `ffmpeg` / `ffprobe`：用于视频、音频预处理与 GIF 动图表情包多帧采样
- *（可选）* `onnxruntime-node` + `debouncer-small`（约 13 MB，默认放于 `~/.hepcat-bot/shared-models/debouncer-small` 或仓库 `./models/debouncer-small`）：启用本地智能防抖语句完整度判断

---

## 安装与启动

### 1. Linux / macOS / Android（Root Debian chroot 或 Termux proot Debian）

```bash
# 克隆仓库到 /opt/hepcat-gpt（若克隆到其他路径，请同步修改 start-gpt*.sh 末尾脚本路径）
git clone https://github.com/Hepcatw/hepcat-gpt.git /opt/hepcat-gpt
cd /opt/hepcat-gpt
chmod +x start-gpt.sh start-gpt-panel.sh

# 1. 启动 Web 控制台（默认监听 0.0.0.0:8092）
./start-gpt-panel.sh &

# 2. 启动 OpenAI Responses 网关
./start-gpt.sh
```

### 2. Windows（PowerShell）

```powershell
git clone https://github.com/Hepcatw/hepcat-gpt.git
cd hepcat-gpt

# 终端窗口 1：启动 Web 控制台（http://127.0.0.1:8092）
$env:HEPCAT_BACKEND="openai"
$env:HEPCAT_DATA_DIR="$HOME\.hepcat-gpt\data"
$env:HEPCAT_WEB_PORT="8092"
node app/web-panel.mjs

# 终端窗口 2：启动网关
$env:HEPCAT_BACKEND="openai"
$env:HEPCAT_DATA_DIR="$HOME\.hepcat-gpt\data"
node --disable-warning=ExperimentalWarning sidecars/gateway/gateway.mjs
```

启动后浏览器打开 **`http://127.0.0.1:8092`**，依次配置 **OneBot HTTP / WS 地址**、**机器人 QQ 与主人 QQ**、**OpenAI Base URL & API Key**（主模型与快速后台模型）以及 **白名单群号**，关闭 **试运行（Dry Run）** 即可开始对话。

> [!IMPORTANT]
> **远程与公网安全提示**：若通过端口映射或内网穿透将 Web 控制台暴露到公网，请在 `$HEPCAT_DATA_DIR/web-panel.token` 中写入自定义访问密码（或设置环境变量 `HEPCAT_WEB_TOKEN`），控制台会自动开启密码登录与 429 防爆破限流。

---

## 环境变量说明

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HEPCAT_BACKEND` | `openai` | 驱动后端（OpenAI 网关固定为 `openai`） |
| `HEPCAT_DATA_DIR` | `start-gpt*.sh` 设为 `/root/.hepcat-gpt/data`（直接裸跑 `node` 时回退至 `~/.gemini/antigravity/sidecar_data/hepcat-bot/gateway/data`） | 配置、SQLite 数据库、人设卡与偷表情包存储目录（建议显式指定） |
| `HEPCAT_WEB_HOST` | `127.0.0.1`（`start-gpt-panel.sh` 为 `0.0.0.0`） | Web 控制台监听地址 |
| `HEPCAT_WEB_PORT` | `8091`（`start-gpt-panel.sh` 设为 `8092`） | Web 控制台监听端口 |
| `HEPCAT_WEB_TOKEN` | *(空，或读取 `$HEPCAT_DATA_DIR/web-panel.token`)* | Web 控制台访问密码（留空且仅内网访问时免密） |
| `HEPCAT_IPC_SOCK` | 按 `HEPCAT_DATA_DIR` SHA-256 自动派生（`start-gpt*.sh` 设为 `/data/local/tmp/hepcat-gpt-ipc.sock`） | 网关与面板本地 IPC Socket 路径 |
| `HEPCAT_SHARED_MODELS_DIR` | `~/.hepcat-bot/shared-models` | 可选本地 `debouncer-small` ONNX 模型根目录 |

---

## 相关项目

- **[Hepcatw/hepcat-bot](https://github.com/Hepcatw/hepcat-bot)**：基于 Antigravity CLI (`agy acp`) 驱动的姊妹版本（支持 `hepcat-chat` / `hepcat-bg` / `hepcat-owner` 三进程硬隔离与主人私聊编程运维模式）。

## License

[MIT](./LICENSE)
