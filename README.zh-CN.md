<p align="center">
  <img src="plugin/assets/logo.svg" alt="Harnesses Orchestrator Logo" width="96" height="96" />
</p>

<h1 align="center">Harnesses Orchestrator</h1>

<p align="center">
  <strong>跨平台 Antigravity 插件与 MCP App：统一编排 Pi CLI 与 Codex CLI 并发子智能体，并提供实时流式 Workers Monitor 侧栏监控面板。</strong>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

---

## 项目简介

**Harnesses Orchestrator** 将 Antigravity 主模型升级为工程 **Orchestrator（总控调度器）**，把编码实现、排错重构与深度代码调研自动委派给外部 CLI Harness，同时保持全程可控与实时可视化：

- **默认执行模型 — Pi CLI（`magpie/deepseek-flash`）**：高效承担日常编码、单测、脚本、Bug 修复以及多模块并发任务（支持 `low` / `high` / `max` 三档思考深度）。
- **按需独立审查 — Codex CLI（`gpt-6.3-astra`）**：针对安全鉴权、并发锁、`unsafe`/FFI、大型跨模块重构等高风险改动提供异构只读代码审查（主模型可主动指派 `low`–`xhigh`，常规审查默认 `medium`；`max` / `ultra` / `persistent` 仅在用户显式下令时启用）。
- **实时侧栏面板 — Workers Monitor（MCP App）**：在 Antigravity 右侧辅助栏（`aux_pane`）或左侧全局栏（`global`）中实时查看最多 **10 路并发 Worker** 的运行状态、流式思考过程、工具调用、报错日志与最终输出，支持一键复制 `session_id` 和直接终止子进程树。
- **跨平台零运行时依赖**：后端采用严格 TypeScript 编写，使用 `esbuild` 打包为单个 `server.mjs`（仅依赖 Node.js 内置模块），在 Windows、macOS、Linux 上开箱即用。

---

## 整体架构

```text
Antigravity 主模型（Orchestrator）
  │
  ├── MCP 工具层（harnesses-orchestrator_workers）
  │     ├── worker_start / worker_wait / worker_status  （异步 10 路并发任务池）
  │     ├── worker_exec / worker_resume                 （单任务同步执行与原后端会话续接）
  │     └── open_monitor                                （打开 Workers Monitor 侧栏面板）
  │
  ├── 底层 CLI 适配（严格 LF 分帧的实时 JSONL 流式解析）
  │     ├── Pi CLI     -> magpie/deepseek-flash         （默认执行引擎，支持独立 detached Git worktree 隔离）
  │     └── Codex CLI  -> gpt-6.3-astra / gpt-6.2-sol   （选择性独立审查与前沿架构升级）
  │
  └── MCP App 前端（ui://harnesses-orchestrator/monitor.html）
        └── 单文件自包含 HTML（内联 @modelcontextprotocol/ext-apps SDK），轮询面板专属工具
            （app_list_jobs / app_get_job / app_cancel_job / app_clear_finished）
```

---

## 环境要求

- **Node.js `>= 24`**（使用原生 ESM、`node:test` 以及内置 TypeScript 执行能力）
- **Pi CLI**（`@earendil-works/pi-coding-agent`）并已配置好 DeepSeek Flash / Magpie 模型提供商
- **OpenAI Codex CLI**（独立 CLI 或 Windows 版 Codex Desktop 内置 `codex.exe`）并已配置 `gpt-6.3-astra` / `gpt-6.2-sol`
- **Git**（仅在并发修改同一仓库启用 `worktree: true` 时需要）

---

## 快速开始

```bash
git clone https://github.com/Yuzuriha03/harnesses-orchestrator.git
cd harnesses-orchestrator
npm run setup
```

执行 `npm run setup` 会自动完成：
1. 在 `web/` 中安装前端构建依赖（`@modelcontextprotocol/ext-apps` 与 `esbuild`）。
2. 打包单文件 **Workers Monitor** 前端页面（`web/dist/monitor.html`）。
3. 打包零依赖 MCP 服务端（`mcp-server/dist/server.mjs`）。
4. 将完整的插件文件安装至 `~/.gemini/config/plugins/harnesses-orchestrator/`（可通过环境变量 `AGY_PLUGIN_DIR` 自定义安装目录）。

安装完成后，在 Antigravity 的 **Plugins / Customizations** 中确认 **Harnesses Orchestrator** 已启用，即可从侧栏 `+` 菜单打开 **Workers Monitor**（或直接让主模型调用 `open_monitor`）。

---

## MCP 工具一览

### 模型可见工具

| 工具名 | 说明 |
| --- | --- |
| `worker_start` | 异步启动后台子任务（最多 10 并发），立即返回 `job_id`。 |
| `worker_wait` | 批量等待一个或多个 `job_ids` 完成（支持 `timeout_seconds` 分段等待）并汇总输出。 |
| `worker_status` | 查询指定或全部任务的实时状态（`queued` / `running` / `done` / `error` / `cancelled`）与耗时。 |
| `worker_exec` | 同步执行单个快速任务，同时接入 Workers Monitor 实时流式展示。 |
| `worker_resume` | 按 `session_id` 自动路由回原后端续接会话（Pi `--session` 或 Codex `exec resume`）。 |
| `open_monitor` | 打开或聚焦 **Workers Monitor** 侧栏面板（支持 `aux_pane` 与 `global` 入口）。 |

### 面板专属工具（对模型隐藏，`visibility: ["app"]`）

| 工具名 | 说明 |
| --- | --- |
| `app_list_jobs` | 拉取全部任务的摘要列表供侧栏展示。 |
| `app_get_job` | 基于 `since_seq` 增量拉取指定任务的实时事件流与完整详情。 |
| `app_cancel_job` | 立即终止运行中的 Worker 进程树并标记为 `cancelled`。 |
| `app_clear_finished` | 清理已完成 / 失败 / 已取消的历史任务卡片。 |

---

## 环境变量配置

在 `plugin/mcp_config.json` 中配置：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HARNESSES_DEFAULT_MODEL` | `magpie/deepseek-flash` | 未指定 `model` 时的默认执行模型。 |
| `HARNESSES_MAX_WORKERS` | `10` | 信号量控制的最大并发 Worker 数量。 |
| `PI_CLI_JS` / `PI_NODE_EXE` | 自动探测 | 可选覆盖 Pi CLI 脚本入口与 Node 路径。 |
| `CODEX_CLI_PATH` | 自动探测 | 可选覆盖 Codex CLI 可执行文件路径。 |
| `HARNESSES_APP_HTML` | `<plugin>/ui/monitor.html` | 可选覆盖 UI HTML 路径，方便不重编译直接热调面板。 |

### 支持的模型与思考深度档位

- **`magpie/deepseek-flash`**（Pi CLI）：`low`、`high` *（默认）*、`max`
- **`gpt-6.3-astra`**（Codex CLI）：`low`、`medium` *（默认）*、`high`、`xhigh`、`max`、`ultra`、`persistent` *（默认超时 3600 秒；在 `rules/AGENTS.md` 中约定 `max`/`ultra`/`persistent` 仅限用户显式指令使用）*
- **`gpt-6.2-sol`**（Codex CLI）：`low`、`medium`、`high`、`xhigh`、`max`、`ultra`

---

## 本地开发与测试

```bash
# 运行全部 50 项单元与回归测试（基于 Node 内置 node:test，零第三方测试依赖）
npm test

# 重新打包 UI 与 MCP 服务端
npm run build

# 重新同步插件到 ~/.gemini/config/plugins/harnesses-orchestrator/
npm run install:plugin
```

---

## 目录结构

```text
harnesses-orchestrator/
├── plugin/                  # Antigravity 插件清单、MCP 配置、AGENTS.md 编排规则与 SVG Logo
├── mcp-server/              # 跨平台 TypeScript MCP 服务端（零运行时依赖）及 node:test 测试套件
├── web/                     # Workers Monitor MCP App 前端（@modelcontextprotocol/ext-apps + esbuild）
├── scripts/                 # 跨平台一键安装插件脚本
├── README.md                # 英文文档
├── README.zh-CN.md          # 简体中文文档
└── LICENSE                  # MIT 开源协议
```

---

## 开源协议

[MIT](LICENSE)
