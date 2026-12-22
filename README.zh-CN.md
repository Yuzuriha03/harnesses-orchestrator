<p align="center">
  <img src="plugin/assets/logo-color.svg" alt="Harnesses Orchestrator Logo" width="96" height="96" />
</p>

<h1 align="center">Harnesses Orchestrator</h1>

<p align="center">
  <strong>跨平台 Antigravity 插件与 MCP App：基于原生双向常驻会话并发编排 13 款主流编程 CLI、ACP 代理与自定义模板，内置实时 Workers Monitor、可视化插话队列、Usage 统计与策略配置面板。</strong>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

---

## 项目简介

**Harnesses Orchestrator** 将 Antigravity 主模型升级为工程 **Orchestrator（总控调度器）**，让你可以按需把编码、排错、重构、代码审查和深度调研委派给任意已接入的外部 CLI Harness，并全程实时掌控运行状态：

- **三层渐进式 Harness 兼容架构（原生双向优先，握手失败自动回退单轮）**：
  - **Tier 1 · 13 个原生 CLI 驱动（主路径原生双向驻留会话）**：**Pi CLI**（`--mode rpc`）、**OpenAI Codex CLI**（`app-server --listen stdio://`）、**Claude Code** / **Qwen Code** / **Amp CLI**（双向 `stream-json` + stdio 沙箱权限控制）、**Factory Droid**（`stream-jsonrpc`），以及 **Gemini CLI**、**OpenCode**、**DeepSeek Harness (`dsh`)**、**GitHub Copilot CLI**、**Cursor CLI**、**Kimi CLI**、**Goose CLI**（多轮常驻 `acp`），由 `LiveSessionPool` 热复用会话进程，并在首轮握手不可用时自动无缝回退到单轮驱动；
  - **Tier 2 · 通用 ACP 协议后端（`type: "acp"`）**：通过常驻 JSON-RPC stdio 接入任意 **Agent Client Protocol** 代理（`initialize` → `session/new` / `session/load` → `session/set_model` → 多轮 `session/prompt`），内置按沙箱策略强制裁决的 `session/request_permission` 与 `session/cancel` 优雅退出；
  - **Tier 3 · 增强版自定义模板（`type: "custom"`）**：Settings 内置 **Aider**、**Continue CLI**、**Kiro CLI**、**Mistral Vibe** 等一键预设；通过 `command` + `argsTemplate` 占位符、`stdin`/`arg` 传参、`jsonl`/`text` 输出模式接入任意工具（全程 `shell: false` 防注入），且支持 JSONL 到纯文本的自动降级。
- **执行模型 / 顾问模型分工 + 可定制调度策略**：
  - **Orchestrator（编排总控）** = Antigravity 主代理（始终负责拆解边界、验收 diff 与测试，并按实时策略调度）。
  - **执行模型（`role: "execution"`）**：由用户指定的编码主力（默认 `sandbox: "workspace-write"`），负责功能实现、排错、单测、脚本与多路并发执行。
  - **顾问模型（`role: "advisor"`）**：由用户指定的高阶顾问（默认 `sandbox: "read-only"`），负责独立代码审查、架构咨询与跨模块疑难升级。
  - **可视化调度策略（Dispatch Policy）**：在 **Workers Monitor → Settings** 或 `config.json` 中随时调整外派模式（`delegationMode`：`on-demand` 按需 / `prefer-workers` 优先外派 / `strict-workers` 严格外派）、顾问审查频率（`off` / `selective` / `always`）、顾问默认/主动最高思考深度、仅限用户指令档位（`max`/`ultra`/`persistent`）、失败最大重试次数、并发开关、本地直出例外（前端 / 纯文字 / 琐碎改动）以及自定义调度备注，保存即热生效，且支持一键 **Probe CLIs** 探测本机各 CLI 安装与版本状态。
- **实时流式侧栏 — Workers Monitor（MCP App）**：
  - 在 Antigravity 右侧辅助栏（`aux_pane`）或左侧栏（`global`）实时监控最多 **10+ 路并发 Worker**；
  - 支持关键词搜索、状态筛选、**同会话/插话链路聚合分组**、事件类型开关（`Thinking` / `Tools` / `Messages` / `Errors`）、**运行中实时插话（Steer live）与可视化排队管理（行内编辑、上下调序、单条删除、清空队列与热驻留打断纠偏）**、**协议传输标记**、**静默卡死与自动降级标记**、**Token 用量统计**（输入 / 输出 / 思考 token）、一键**复制 Session ID / 复制输出 / 导出 Markdown**、**发送到对话（Send to Chat）**、**Worktree Diff、预检防冲突一键合入与清理**、终止进程树，以及跨重启的**历史任务持久化**。
- **跨平台零运行时依赖**：采用严格 TypeScript 编写，`esbuild` 打包为单个 `server.mjs`（仅使用 Node.js 内置模块），Windows / macOS / Linux 一致运行。

---

## 整体架构

```text
Antigravity 主模型（Orchestrator）
  │
  ├── 模型可见 MCP 工具（harnesses-orchestrator_run）
  │     ├── StartTask / WaitTasks / CheckTasks          （信号量并发任务池，支持 mode=all|any、零轮询 wait.mjs 与 tail_events）
  │     ├── SteerTask / CancelTask                      （轮中实时插话、热中止纠偏、可视化队列编辑与任务取消）
  │     ├── RunTask / ResumeTask                        （单任务同步/异步执行与 LiveSessionPool 热会话零冷启动续接）
  │     ├── ListHarnesses                               （动态查询已启用 Harness、模型清单与实时调度策略）
  │     └── OpenMonitor                                 （打开 Workers Monitor 侧栏面板）
  │
  ├── 三层 Harness 驱动层（原生双向常驻 + LiveSessionPool → 握手失败自动回退单轮）
  │     ├── Tier 1 · 原生驱动 (13)  Pi (rpc)、Codex (app-server)、Claude/Qwen/Amp (stream-json)、Droid (jsonrpc)、Gemini/OpenCode/DSH/Copilot/Cursor/Kimi/Goose (acp)
  │     ├── Tier 2 · ACP 通用协议   常驻多轮 JSON-RPC stdio 接入（沙箱逐工具权限裁决、session/load 续接）
  │     └── Tier 3 · 自定义模板     argsTemplate + stdin/arg + jsonl/text（自动纯文本降级与一键预设）
  │
  ├── 持久化数据目录（${PLUGIN_DATA} 或 ~/.gemini/harnesses-orchestrator/）
  │     ├── config.json   （热重载的 Harness、传输协议、模型与策略配置，0600 私有权限）
  │     ├── history.json  （自动脱敏、多实例合并的近期完成任务记录，0600 私有权限）
  │     └── live/         （基于 fs.watch 的零轮询完成信号目录，供 wait.mjs 毫秒级唤醒）
  │
  └── MCP App 前端（ui://harnesses-orchestrator/monitor.html & worker-card.html）
        └── 单文件自包含 HTML（内联 @modelcontextprotocol/ext-apps SDK）
            ├── Workers 标签页  （app_list_jobs / app_get_job / app_steer_job / app_cancel_job / app_clear_finished / app_worktree_action）
            ├── Usage 标签页    （app_usage_analytics）
            └── Settings 标签页 （app_get_config / app_save_config / app_reset_config / app_probe_harnesses / app_discover_models）
```

---

## 环境要求

- **运行时**：Antigravity 内置 Node.js（或本机 **Node.js `>= 20`**）；源码运行测试套件（`npm test`）需要 **Node.js `>= 24`**
- 至少安装并登录了一个受支持的编程 CLI（**Pi CLI**、**Codex CLI**、**DeepSeek Harness**、**Claude Code**、**Gemini CLI**、**OpenCode** 或自定义 CLI）
- **Git**（仅在并发修改同一仓库启用 `worktree: true` 时需要）

---

## 快速开始

### 方式一：通过 Antigravity CLI 一键安装（推荐）

仓库中的 `plugin/` 目录已自包含编译产物，无需本地编译即可直接安装：

```bash
agy plugin install https://github.com/Yuzuriha03/harnesses-orchestrator/tree/main/plugin
```

### 方式二：从源码编译并安装

```bash
git clone https://github.com/Yuzuriha03/harnesses-orchestrator.git
cd harnesses-orchestrator
npm run setup
```

执行 `npm run setup` 会自动完成：
1. 在 `web/` 安装前端构建依赖（`@modelcontextprotocol/ext-apps` 与 `esbuild`）。
2. 打包单文件 **Workers Monitor** 前端页面（`web/dist/monitor.html`）。
3. 打包零运行时依赖的 MCP 服务端（`mcp-server/dist/server.mjs`）。
4. 将完整插件安装到 `~/.gemini/config/plugins/harnesses-orchestrator/`（可通过环境变量 `AGY_PLUGIN_DIR` 自定义目标目录）。

安装完成后：
1. 在 Antigravity 的 **Plugins / Customizations** 中确认 **Harnesses Orchestrator** 已启用；
2. 从侧栏 `+` 菜单打开 **Workers Monitor**（或让主模型调用 `OpenMonitor`）；
3. 切到 **Settings** 标签页会自动探测已启用 CLI；需要扫描其他本机 CLI 或导入本地模型目录时，点击 **Probe CLIs** / **Discover** 显式触发即可。

---

## MCP 工具一览

### 模型可见工具

| 工具名 | 说明 |
| --- | --- |
| `StartTask` | 异步启动后台子任务（支持 `role: "execution" \| "advisor"`、`harness`、`model`、`reasoning_effort`、`sandbox`、`worktree`、`context_files`），立即返回 `job_id`。 |
| `WaitTasks` | 批量等待一个或多个 `job_ids`（支持 `timeout_seconds`、`mode: "all" \| "any"` 与 MCP 实时 `notifications/progress` 进度通知）。 |
| `CheckTasks` | 查询任务实时状态、耗时及可选 `tail_events`（最近 N 条已脱敏过程事件，便于编排模型决策插话或取消）。 |
| `RunTask` | 同步执行单个快速任务，同时在 Workers Monitor 与主对话进度条实时流式展示。 |
| `ResumeTask` | 按 `session_id` 自动路由回原 Harness 与模型续接会话（支持 `async: true` 异步后台续跑）。 |
| `SteerTask` | 对运行中、排队中或已结束的任务插话与队列编辑（`followup` 排队等本轮结束自动续接；`steer` 在支持实时注入的双向协议下直接轮中插话，否则自动插入队首；`interrupt` 通过原生协议热中止本轮并复用驻留进程立即纠偏；`clear_queue` / `edit_followup` / `remove_followup` / `replace_queue` 清空、编辑、重排或移除排队项）。 |
| `CancelTask` | 由主模型主动取消一个或多个排队/运行中的子任务，终止进程树、清空排队续接并立即释放并发槽位。 |
| `ListHarnesses` | 列出当前已启用的 Harness、模型 Profile、`defaultExecutionProfile` / `defaultAdvisorProfile`、实时调度 `policy` 与并发上限（严格过滤环境变量与敏感参数）。 |
| `OpenMonitor` | 打开或聚焦 **Workers Monitor** 侧栏面板（`aux_pane` 与 `global` 入口）。 |

### 面板专属工具（`visibility: ["app"]`，对模型隐藏）

| 工具名 | 说明 |
| --- | --- |
| `app_list_jobs` | 拉取所有任务摘要（含 Token 用量与持久化历史记录）。 |
| `app_get_job` | 基于 `since_seq` 增量拉取指定任务的实时流式事件与完整详情。 |
| `app_cancel_job` | 终止运行中的 Worker 进程树并标记为 `cancelled`。 |
| `app_steer_job` | 驱动 Workers Monitor 底部实时插话与排队管理器（`followup`、`steer`、`interrupt`、`clear_queue`、`edit_followup`、`remove_followup`、`replace_queue`）。 |
| `app_clear_finished` | 清理已完成 / 失败 / 已取消的任务卡片及历史记录。 |
| `app_get_config` | 读取当前 `UserConfig` 与配置文件路径供 Settings 面板渲染。 |
| `app_save_config` | 校验、原子写入并热重载 `config.json`（即时调整信号量 `maxWorkers`）。 |
| `app_reset_config` | 一键恢复内置默认配置。 |
| `app_probe_harnesses` | 跨平台探测所有配置 Harness 的安装状态、路径与版本。 |
| `app_discover_models` | 自动扫描已启用原生 CLI 的本机配置与模型目录，提取非敏感模型元数据与支持的思考深度供 Settings 勾选导入。 |
| `app_worktree_action` | 安全查看隔离临时 worktree（`harnesses-worktrees/`）的 `git status`/`git diff`、预检无冲突后一键合入主工作区（`apply`）或一键移除。 |
| `app_usage_analytics` | 聚合统计外部 CLI 的 Token 用量、缓存命中率、TTFT、活跃生成 TPS 以及按模型/主对话维度的明细，驱动 Usage 标签页。 |

---

## 配置说明

配置文件持久化在 `config.json`（查找顺序：`HARNESSES_CONFIG_PATH` → `${HARNESSES_DATA_DIR}/config.json` → `~/.gemini/harnesses-orchestrator/config.json`），既可在 **Workers Monitor → Settings** 界面可视化编辑，也可直接用编辑器修改（文件变动自动热重载）。

### 环境变量（`plugin/mcp_config.json`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HARNESSES_DATA_DIR` | `${PLUGIN_DATA}` | 持久化目录，存放 `config.json` 与 `history.json`。 |
| `HARNESSES_CONFIG_PATH` | `<data_dir>/config.json` | 可选显式指定 `config.json` 路径。 |
| `HARNESSES_DEFAULT_MODEL` | *（读取 `config.json`）* | 可选：尚无 `config.json` 时的初始默认执行模型覆写。 |
| `HARNESSES_MAX_WORKERS` | `10` | 尚无 `config.json` 时的初始并发上限。 |
| `PI_CLI_JS` / `PI_NODE_EXE` | 自动探测 | 可选覆写 Pi CLI 入口脚本与 Node 路径。 |
| `CODEX_CLI_PATH` | 自动探测 | 可选覆写 Codex CLI 可执行文件路径。 |
| `DSH_CLI_PATH` | 自动探测 | 可选覆写 DeepSeek Harness（`dsh` / `DeepSeek Harness.exe`）路径。 |
| `HARNESSES_APP_HTML` | `<plugin>/ui/monitor.html` | 可选覆写 UI HTML 路径，方便不重编译直接热调面板。 |

### 内置默认 Profile 与安全沙箱

- 内置 **Codex CLI**、**Claude Code**（`sonnet` / `opus`）、**Pi CLI**、**Gemini CLI**（`gemini-2.5-pro`）、**OpenCode**、**DeepSeek Harness (`dsh`)**（本地 `~/.dsh` 凭据与桌面端 `llm-pi-ai` 继承在 Settings 中按需显式开启）、**GitHub Copilot CLI**、**Cursor CLI**、**Qwen Code**、**Kimi CLI**、**Factory Droid**、**Amp CLI** 与 **Goose CLI** 模板，以及通用 **ACP** 与 **自定义模板**。
- 执行任务默认 **`sandbox: "workspace-write"`**，顾问审查默认 **`sandbox: "read-only"`**；`danger-full-access` 仅在显式指定、单个模型 Profile 中配置，或在 Settings 中显式开启对应 Harness 开关（如 Claude Code 的 `allowFullAccess`、Pi CLI 的 Windows 专用 `mapWorkspaceWriteToFullAccess`）时启用。

---

## 与 Antigravity 自带 Orchestrator 的兼容性

**本插件与 Antigravity 自带的 Orchestrator 模式技术上完全兼容**（AGY 自带 Orchestrator 是在同一会话内由规划模型如 Gemini 4 Neon / Carbon 与轻量执行模型如 Gemini 4 Hydrogen / Helium 动态交接）。所有 MCP 工具（`StartTask`、`WaitTasks`、`SteerTask`、`OpenMonitor` 等）、**Workers Monitor** 侧栏和插件规则都会正常加载与运行，不会冲突。

由于两者都包含“规划 + 执行”的分工机制，同时启用属于**两层编排叠加**：

- **互补优势**：本插件默认把前端 UI、纯文字/文档、简单改动以及本地 `git diff` / 测试验收保留在主代理本地处理（`skipFrontend` / `skipPureText` / `skipTrivial`）。搭配 AGY 自带 Orchestrator 时，这些本地工作可由轻量执行模型低成本承担，而后端重实现、隔离 Git `worktree` 多路并发与跨模型顾问审查继续由外部 CLI 承接。
- **需要注意的权衡**：
  - **两级转包**：AGY 规划模型可能先切给内置执行模型，再由其调用 `StartTask` 委派给外部 CLI，多一层中转。
  - **规则遵从度差异**：当对话切换到轻量执行模型处理工具循环时，对同轮多路并发 `StartTask` 等复杂调度细则的遵循度，有时不如直接单选前沿模型（Neon / Carbon）当主代理稳定。
- **使用建议**：
  - 希望最大限度节省前沿模型配额（让 Hydrogen 负责本地前端/文档/测试，外部 CLI 负责后端实现与跨模型审查）时，可直接搭配使用 **AGY Orchestrator + 本插件**。
  - 追求多路并行调度最稳、少一层中转时，建议直接单选 **Neon / Carbon** 作为主代理。
  - 若某次任务只想纯用 AGY 自带的 Orchestrator 而不调用外部 CLI，直接在对话中说明“本次本地完成，不调用外部 worker”，或在 Antigravity 的 **Plugins** 面板临时禁用本插件即可。

---

## 与 Antigravity Remote Control 的兼容性

当你通过浏览器（`antigravity.google.com`）使用 **[Antigravity Remote Control](https://antigravity.google/docs/remote-control)** 远程操控自己电脑上的 Antigravity 时，**本插件默认可直接工作**：

- **执行完全运行在你的电脑宿主机上**：Remote Control 只是把远程浏览器连到你电脑上的 Antigravity 实例，因此本地 `stdio` MCP 服务（`harnesses-orchestrator_run`）、你电脑上装好的各类 CLI（Pi / Codex / Claude 等）、登录凭据和 Git worktree 都在宿主机本地照常运行。
- **移动端/浏览器端适配**：**Workers Monitor** 面板已支持窄屏响应式布局（`@container` 堆叠 + 2 列 KPI）、触控滚动优化以及在受限 iframe 中自动回退的剪贴板复制机制。
- **宿主机差异提示**：连向桌面端 **Antigravity App** 时支持完整的 MCP App 交互面板；若连向的是无界面的 **Antigravity CLI (`agy`)** Remote Control 会话，所有编排工具仍会以纯文本 MCP 工具模式正常工作，但不会渲染 `ui://` iframe 面板。

---

## 本地开发、打包与上架校验

```bash
# 运行全部单元与回归测试（基于 Node 内置 node:test）
npm test

# 重新打包 UI 与 MCP 服务端（同时同步自包含的 plugin/ 目录）
npm run build

# 重新安装同步到 ~/.gemini/config/plugins/harnesses-orchestrator/
npm run install:plugin

# 生成 Marketplace 提交目录与带版本号的 .zip 包（输出到 dist/）
npm run package:plugin

# 使用官方 CLI 进行严格模式上架校验（0 error / 0 warning）
npm run validate:plugin
```

---

## 目录结构

```text
harnesses-orchestrator/
├── plugin/                  # 自包含 Antigravity 插件目录（plugin.json、mcp_config.json、AGENTS.md、bin/、ui/、assets/）
├── mcp-server/              # 跨平台 TypeScript MCP 服务端（零运行时依赖）及 node:test 测试套件
│   ├── src/bidirectional/   # 原生双向常驻驱动（pi-rpc、codex-app-server、stream-json、droid-jsonrpc、acp-persistent）与 LiveSessionPool
│   ├── src/backends/        # 13 款原生 CLI、ACP 与自定义模板的单轮回退驱动与流式解析器
│   ├── src/user-config.ts   # 持久化热重载配置存储、delegationMode 与调度策略校验
│   ├── src/probe.ts         # 跨平台 CLI 安装状态与版本探测器
│   ├── src/model-discovery.ts # 零密钥的各 CLI 模型与思考深度自动发现引擎
│   ├── src/history.ts       # 自动脱敏、多实例安全合并的任务历史存储
│   ├── src/usage-analytics.ts # 单任务与多维度 TTFT、活跃生成 TPS、缓存命中率与 Token 统计引擎
│   └── src/wait.ts          # 基于 fs.watch 的零轮询后台等待脚本（plugin/bin/wait.mjs）
├── web/                     # Workers Monitor、行内 Worker 卡片、Usage 与 Settings MCP App 前端（@modelcontextprotocol/ext-apps + esbuild）
├── scripts/                 # 跨平台插件安装脚本与 Marketplace .zip 打包脚本
├── CHANGELOG.md             # 版本发布记录
├── README.md                # 英文文档
├── README.zh-CN.md          # 简体中文文档
└── LICENSE                  # MIT 开源协议
```

---

## 开源协议

[MIT](LICENSE)
