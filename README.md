<p align="center">
  <img src="plugin/assets/logo.svg" alt="Harnesses Orchestrator Logo" width="96" height="96" />
</p>

<h1 align="center">Harnesses Orchestrator</h1>

<p align="center">
  <strong>Cross-platform Antigravity Plugin & MCP App for orchestrating parallel Pi CLI and Codex CLI workers with a live Workers Monitor side pane.</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Overview

**Harnesses Orchestrator** turns the Antigravity main model into an engineering **Orchestrator** that delegates coding, debugging, refactoring, and investigation tasks to external CLI harnesses while keeping full visibility and control:

- **Default Execution Worker — Pi CLI (`magpie/deepseek-flash`)**: Fast, cost-effective implementation, debugging, test authoring, and multi-module parallel execution (`low` / `high` / `max` thinking levels).
- **Selective Independent Review — Codex CLI (`gpt-6.3-astra`)**: High-value cross-model read-only reviews for high-risk/complex changes, concurrency/security audits, or architecture escalations (`low`–`xhigh` proactive; `max` / `ultra` / `persistent` user-commanded only).
- **Real-Time Side Pane UI — Workers Monitor (MCP App)**: Inspect up to **10 concurrent workers** live inside Antigravity's side pane (`aux_pane`) or sidebar (`global`), complete with streaming thinking blocks, tool calls, stderr logs, final outputs, one-click `session_id` copy, and process-tree cancellation.
- **Zero-Dependency Runtime Bundle**: Written in strict TypeScript and bundled with `esbuild` into a single `server.mjs` using only Node.js built-ins—runs identically across Windows, macOS, and Linux.

---

## Architecture

```text
Antigravity Main Model (Orchestrator)
  │
  ├── MCP Tools (harnesses-orchestrator_workers)
  │     ├── worker_start / worker_wait / worker_status  (Async 10-way parallel pool)
  │     ├── worker_exec / worker_resume                 (Sync single-task & session resume)
  │     └── open_monitor                                (Opens Workers Monitor side pane)
  │
  ├── Backends (Real-time LF-framed JSONL streaming)
  │     ├── Pi CLI     -> magpie/deepseek-flash  (default execution, optional detached Git worktrees)
  │     └── Codex CLI  -> gpt-6.3-astra / gpt-6.2-sol (selective review & frontier escalation)
  │
  └── MCP App UI (ui://harnesses-orchestrator/monitor.html)
        └── Single-file HTML (@modelcontextprotocol/ext-apps) polling app-only tools
            (app_list_jobs / app_get_job / app_cancel_job / app_clear_finished)
```

---

## Prerequisites

- **Node.js `>= 24`** (uses native ESM, `node:test`, and built-in TypeScript execution for tests)
- **Pi CLI** (`@earendil-works/pi-coding-agent`) configured with your DeepSeek Flash / Magpie provider
- **OpenAI Codex CLI** (standalone CLI or Codex Desktop bundled `codex.exe` on Windows) configured for `gpt-6.3-astra` / `gpt-6.2-sol`
- **Git** (required only when using `worktree: true` for isolated parallel edits)

---

## Quick Start

```bash
git clone https://github.com/Yuzuriha03/harnesses-orchestrator.git
cd harnesses-orchestrator
npm run setup
```

`npm run setup` will:
1. Install frontend build dependencies (`@modelcontextprotocol/ext-apps` and `esbuild`) in `web/`.
2. Bundle the **Workers Monitor** single-file HTML (`web/dist/monitor.html`).
3. Bundle the zero-dependency MCP server (`mcp-server/dist/server.mjs`).
4. Install the complete 6-file plugin bundle into `~/.gemini/config/plugins/harnesses-orchestrator/` (override destination via `AGY_PLUGIN_DIR`).

After installation, open **Plugins / Customizations** in Antigravity to verify **Harnesses Orchestrator** is enabled, and open **Workers Monitor** from the side pane `+` menu (or ask the agent to call `open_monitor`).

---

## Available MCP Tools

### Model-Visible Tools

| Tool | Purpose |
| --- | --- |
| `worker_start` | Launch an async background worker (up to 10 concurrent) and return `job_id` immediately. |
| `worker_wait` | Wait for one or more `job_ids` with a configurable `timeout_seconds` and collect results. |
| `worker_status` | Poll current status (`queued` / `running` / `done` / `error` / `cancelled`) and elapsed time. |
| `worker_exec` | Run a single short task synchronously while still streaming live in Workers Monitor. |
| `worker_resume` | Resume a prior Pi CLI (`--session`) or Codex CLI (`exec resume`) session by `session_id`. |
| `open_monitor` | Open or focus the **Workers Monitor** MCP App side pane (`aux_pane` & `global`). |

### App-Only Tools (Hidden from Model)

| Tool | Purpose |
| --- | --- |
| `app_list_jobs` | Fetch structured summaries of all tracked jobs for the monitor sidebar. |
| `app_get_job` | Incrementally fetch streamed events (`since_seq`) and full detail for a selected job. |
| `app_cancel_job` | Terminate a running worker's process tree and mark it `cancelled`. |
| `app_clear_finished` | Remove finished (`done` / `error` / `cancelled`) jobs from the monitor list. |

---

## Configuration (Environment Variables)

Configured in `plugin/mcp_config.json`:

| Variable | Default | Description |
| --- | --- | --- |
| `HARNESSES_DEFAULT_MODEL` | `magpie/deepseek-flash` | Default model when `model` is omitted. |
| `HARNESSES_MAX_WORKERS` | `10` | Maximum concurrent background workers (semaphore bound). |
| `PI_CLI_JS` / `PI_NODE_EXE` | Auto-detected | Optional override for Pi CLI bundle entrypoint and Node binary. |
| `CODEX_CLI_PATH` | Auto-detected | Optional override for Codex CLI binary path. |
| `HARNESSES_APP_HTML` | `<plugin>/ui/monitor.html` | Optional path override for live UI iteration without rebuilding. |

### Supported Thinking / Reasoning Effort Levels

- **`magpie/deepseek-flash`** (Pi CLI): `low`, `high` *(default)*, `max`
- **`gpt-6.3-astra`** (Codex CLI): `low`, `medium` *(default)*, `high`, `xhigh`, `max`, `ultra`, `persistent` *(3600s default timeout; `max`/`ultra`/`persistent` reserved for explicit user commands in `rules/AGENTS.md`)*
- **`gpt-6.2-sol`** (Codex CLI): `low`, `medium`, `high`, `xhigh`, `max`, `ultra`

---

## Development & Testing

```bash
# Run all 50 unit & regression tests (zero external test framework)
npm test

# Rebuild UI + MCP server bundles
npm run build

# Re-install built bundle into ~/.gemini/config/plugins/harnesses-orchestrator/
npm run install:plugin
```

---

## Project Structure

```text
harnesses-orchestrator/
├── plugin/                  # Antigravity plugin manifest, MCP config, AGENTS.md rules, SVG logo
├── mcp-server/              # Cross-platform TypeScript MCP server (zero runtime deps) + node:test suite
├── web/                     # Workers Monitor MCP App UI (@modelcontextprotocol/ext-apps + esbuild)
├── scripts/                 # Cross-platform plugin installer script
├── README.md                # English documentation
├── README.zh-CN.md          # Simplified Chinese documentation
└── LICENSE                  # MIT License
```

---

## License

[MIT](LICENSE)
