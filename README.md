<p align="center">
  <img src="plugin/assets/logo-color.svg" alt="Harnesses Orchestrator Logo" width="96" height="96" />
</p>

<h1 align="center">Harnesses Orchestrator</h1>

<p align="center">
  <strong>Cross-platform Antigravity Plugin & MCP App for orchestrating 13 native coding CLIs, ACP agents, and custom CLI templates over persistent bidirectional sessions with a live Workers Monitor, Usage Analytics, and Settings side pane.</strong>
</p>

<p align="center">
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

---

## Overview

**Harnesses Orchestrator** turns the Antigravity main model into an engineering **Orchestrator** that delegates coding, debugging, refactoring, review, and investigation tasks across **user-configurable CLI harnesses** with real-time visibility:

- **3-Tier Progressive Harness Compatibility** (native bidirectional first, automatic one-shot fallback):
  - **Tier 1 · 13 Native CLI Backends with Primary Bidirectional Sessions**: **Pi CLI** (`--mode rpc`), **OpenAI Codex CLI** (`app-server --listen stdio://`), **Claude Code** / **Qwen Code** / **Amp CLI** (bidirectional `stream-json` + stdio permission control), **Factory Droid** (`stream-jsonrpc`), and **Gemini CLI**, **OpenCode**, **DeepSeek Harness (`dsh`)**, **GitHub Copilot CLI**, **Cursor CLI**, **Kimi CLI**, and **Goose CLI** (persistent multi-turn `acp`), backed by a warm `LiveSessionPool` and automatic pre-turn fallback to each CLI's legacy one-shot driver.
  - **Tier 2 · Universal ACP Protocol** (`type: "acp"`): connects to any **Agent Client Protocol** agent over persistent JSON-RPC stdio (`initialize` → `session/new` / `session/load` → `session/set_model` → multi-turn `session/prompt`), with sandbox-enforced `session/request_permission` handling and automatic `session/cancel` teardown.
  - **Tier 3 · Enhanced Custom Templates** (`type: "custom"`): plug in any other coding CLI (with built-in Settings presets for **Aider**, **Continue CLI**, **Kiro CLI**, **Mistral Vibe**, or blank) via `command` + `argsTemplate` (`{{prompt}}`, `{{model}}`, `{{effort}}`, `{{workdir}}`, `{{session_id}}`, `{{sandbox}}`), `stdin`/`arg` prompt delivery, `jsonl`/`text` output mode, shell-free execution (`shell: false`), and automatic JSONL → plain-text degradation.
- **Execution / Advisor Role Split & Customizable Dispatch Policy**:
  - **Orchestrator** = Antigravity Main Agent (always frames goals, verifies diffs/tests, and routes dynamically).
  - **Execution Model (`role: "execution"`)**: User-selected worker for coding, debugging, tests, scripts, and parallel fan-out (defaults to `sandbox: "workspace-write"`).
  - **Advisor Model (`role: "advisor"`)**: User-selected senior model for independent code reviews, architecture consultation, and escalations (defaults to `sandbox: "read-only"`).
  - **Configurable Dispatch Policy**: Tune delegation aggressiveness (`delegationMode`: `on-demand` / `prefer-workers` / `strict-workers`), Advisor review frequency (`off` / `selective` / `always`), Advisor default & max proactive effort, user-gated efforts (`max`/`ultra`/`persistent`), max failure retries, parallel fan-out, local-only exceptions (`skipFrontend` / `skipPureText` / `skipTrivial`), and freeform `customNotes`—all editable in **Workers Monitor → Settings** or `config.json` with instant hot reload.
- **Real-Time Side Pane — Workers Monitor (MCP App)**:
  - Watch up to **10+ concurrent workers** stream live inside Antigravity's side pane (`aux_pane`) or sidebar (`global`).
  - Features search & status filters, **grouped session/steer chains**, event-kind toggles (`Thinking` / `Tools` / `Messages` / `Errors`), **live mid-turn Steer (`Steer live`) + editable Follow-up Queue** (inline edit, reorder up/down, delete, clear queue, & warm `Interrupt & Steer`), **protocol transport badges**, **idle stall & fallback badges**, **token usage telemetry** (`input` / `output` / `reasoning`), one-click **Copy Session ID / Output / Export Markdown**, **Send to Chat**, **Worktree Diff, Conflict-Checked Apply & Cleanup**, process-tree cancellation, and **persistent job history** across restarts.
- **Zero-Dependency Cross-Platform Runtime**: Written in strict TypeScript and bundled with `esbuild` into a single `server.mjs` using only Node.js built-ins—runs identically on Windows, macOS, and Linux.

---

## Architecture

```text
Antigravity Main Model (Orchestrator)
  │
  ├── Model-Visible MCP Tools (harnesses-orchestrator_run)
  │     ├── StartTask / WaitTasks / CheckTasks          (Async parallel pool, mode=all|any, zero-poll wait.mjs, tail_events)
  │     ├── SteerTask / CancelTask                      (Live mid-turn steer, warm interrupt, editable queue & cancellation)
  │     ├── RunTask / ResumeTask                        (Sync/async single-task & warm LiveSessionPool session resume)
  │     ├── ListHarnesses                               (Live discovery of enabled harnesses, models & dispatch policy)
  │     └── OpenMonitor                                 (Opens Workers Monitor side pane)
  │
  ├── 3-Tier Harness Drivers (Primary Bidirectional + LiveSessionPool → Automatic One-Shot Fallback)
  │     ├── Tier 1 · Native (13)  Pi (rpc), Codex (app-server), Claude/Qwen/Amp (stream-json), Droid (jsonrpc), Gemini/OpenCode/DSH/Copilot/Cursor/Kimi/Goose (acp)
  │     ├── Tier 2 · ACP          Persistent multi-turn JSON-RPC stdio adapter (sandbox permissions, session/load resume)
  │     └── Tier 3 · Custom       argsTemplate + stdin/arg + jsonl/text (with automatic plain-text fallback & presets)
  │
  ├── Persistent Data Directory (${PLUGIN_DATA} or ~/.gemini/harnesses-orchestrator/)
  │     ├── config.json   (Hot-reloaded harness, transport, model & policy configuration, 0600 permissions)
  │     ├── history.json  (Bounded & secret-redacted finished job history, 0600 permissions)
  │     └── live/         (Event-driven fs.watch completion signals for zero-poll wait.mjs wakeup)
  │
  └── MCP App UI (ui://harnesses-orchestrator/monitor.html & worker-card.html)
        └── Single-file HTML (@modelcontextprotocol/ext-apps)
            ├── Workers Tab  (app_list_jobs / app_get_job / app_steer_job / app_cancel_job / app_clear_finished / app_worktree_action)
            ├── Usage Tab    (app_usage_analytics)
            └── Settings Tab (app_get_config / app_save_config / app_reset_config / app_probe_harnesses / app_discover_models)
```

---

## Prerequisites

- **Runtime**: Antigravity's bundled Node.js (or system **Node.js `>= 20`**); running the source test suite (`npm test`) requires **Node.js `>= 24`**
- At least one supported coding CLI installed and authenticated (**Pi CLI**, **Codex CLI**, **DeepSeek Harness**, **Claude Code**, **Gemini CLI**, **OpenCode**, or your own custom CLI)
- **Git** (required only when using `worktree: true` for isolated parallel edits)

---

## Quick Start

### Option A: Direct Install via Antigravity CLI (Recommended)

The `plugin/` folder is self-contained and ready to install directly without building from source:

```bash
agy plugin install https://github.com/Yuzuriha03/harnesses-orchestrator/tree/main/plugin
```

### Option B: Build & Install from Source

```bash
git clone https://github.com/Yuzuriha03/harnesses-orchestrator.git
cd harnesses-orchestrator
npm run setup
```

`npm run setup` will:
1. Install frontend build dependencies (`@modelcontextprotocol/ext-apps` and `esbuild`) in `web/`.
2. Bundle the **Workers Monitor** single-file HTML (`web/dist/monitor.html`).
3. Bundle the zero-dependency MCP server (`mcp-server/dist/server.mjs`).
4. Install the plugin bundle into `~/.gemini/config/plugins/harnesses-orchestrator/` (override with `AGY_PLUGIN_DIR`).

After installation:
1. Open **Plugins / Customizations** in Antigravity and verify **Harnesses Orchestrator** is enabled.
2. Open **Workers Monitor** from the side pane `+` menu (or ask the agent to call `OpenMonitor`).
3. Switch to the **Settings** tab — enabled CLIs are probed automatically; click **Probe CLIs** or **Discover** when you want to scan additional local CLIs and selectively import models from local CLI catalogs.

---

## Available MCP Tools

### Model-Visible Tools

| Tool | Purpose |
| --- | --- |
| `StartTask` | Launch an async background worker (supports `role: "execution" \| "advisor"`, `harness`, `model`, `reasoning_effort`, `sandbox`, `worktree`, `context_files`, `plan_file`) and return `job_id` immediately. |
| `StartBatch` | Launch 1–10 parallel workers in a single call with shared defaults (`workdir`, `plan_file`, `conversation_id`), automatic `worktree: true` isolation when writable tasks target the same Git repo, and one unified `wait_command`. |
| `WaitTasks` | Wait for one or more `job_ids` with configurable `timeout_seconds` and `mode: "all" \| "any"`. |
| `CheckTasks` | Poll current status (`queued` / `running` / `done` / `error` / `cancelled`), elapsed time, and optional `tail_events` (last N redacted events) to inspect live progress. |
| `RunTask` | Run a single fast task synchronously while streaming live in Workers Monitor. |
| `ResumeTask` | Resume a prior session by `session_id` (supports `async: true` for long follow-ups; auto-routes back to the original harness & model). |
| `SteerTask` | Steer an active, queued, or finished worker: `followup` queues after the current turn; `steer` injects live mid-turn steering when supported (falling back to front-of-queue); `interrupt` aborts the active turn over the native protocol while keeping the warm session alive and resumes immediately; `clear_queue`, `edit_followup`, `remove_followup`, and `replace_queue` manage the waiting follow-up queue. |
| `CancelTask` | Cancel one or more queued or running worker jobs (terminates process trees, clears queued follow-ups, and frees pool slots immediately). |
| `RewindSession` / `ForkSession` / `DeleteSession` | Rewind a CLI session before a trailing error or turn (`.bak` backup), fork history into a fresh `session_id`, or permanently delete a terminal session across plugin history and native CLI files/SQLite stores (including Codex `sqlite/codex.db`, Claude `history.jsonl`, Copilot `session-store.db`, etc.). |
| `ListHarnesses` | Inspect currently enabled harnesses, model profiles, `defaultExecutionProfile` / `defaultAdvisorProfile`, live `policy` (including `delegationMode` and `agyOrchestratorMode`), and concurrency limits (credentials/env strictly redacted). |
| `OpenMonitor` | Open or focus the **Workers Monitor** MCP App side pane (`aux_pane` & `global`). |

### App-Only Tools (`visibility: ["app"]`, Hidden from Model)

| Tool | Purpose |
| --- | --- |
| `app_list_jobs` | Fetch structured summaries (including token usage & history) for the monitor sidebar. |
| `app_get_job` | Incrementally fetch streamed events (`since_seq`) and full detail for a selected job. |
| `app_cancel_job` | Terminate a running worker's process tree and mark it `cancelled`. |
| `app_steer_job` | Power the Workers Monitor live Steer composer & editable Follow-up Queue (`followup`, `steer`, `interrupt`, `clear_queue`, `edit_followup`, `remove_followup`, `replace_queue`). |
| `app_clear_finished` | Remove finished (`done` / `error` / `cancelled`) jobs from the monitor and history. |
| `app_bulk_delete_sessions` | Bulk-clean finished worker sessions by scope (`all`, `conversation`, `older_than`, `job_ids`), optionally deleting native CLI transcripts and sidebar databases via `DeleteSession`. |
| `app_get_config` | Load current `UserConfig` and config file path for the Settings tab. |
| `app_save_config` | Validate, atomically write, and hot-reload `config.json` (updates semaphore `maxWorkers` live). |
| `app_reset_config` | Reset `config.json` back to built-in defaults. |
| `app_probe_harnesses` | Cross-platform probe of configured CLI executables and versions. |
| `app_discover_models` | Automatically scan local CLI configs/catalogs across enabled native harnesses for non-secret model metadata & reasoning efforts for selective import in Settings. |
| `app_worktree_action` | Safely view `git status`/`git diff`, conflict-check & apply changes cleanly back to the main workspace (`apply`), or remove a tracked detached temp worktree (`harnesses-worktrees/`). |
| `app_usage_analytics` | Aggregate external CLI token usage, cache hit rate, TTFT, active generation TPS, and per-model / per-conversation breakdowns for the Usage tab. |

---

## Configuration

Settings are persisted to `config.json` (resolution order: `HARNESSES_CONFIG_PATH` → `${HARNESSES_DATA_DIR}/config.json` → `~/.gemini/harnesses-orchestrator/config.json`) and can be edited either in **Workers Monitor → Settings** or directly on disk (auto-reloads on file change).

### Environment Variables (`plugin/mcp_config.json`)

| Variable | Default | Description |
| --- | --- | --- |
| `HARNESSES_DATA_DIR` | `${PLUGIN_DATA}` | Persistent directory storing `config.json` and `history.json`. |
| `HARNESSES_CONFIG_PATH` | `<data_dir>/config.json` | Optional explicit path override for `config.json`. |
| `HARNESSES_DEFAULT_MODEL` | *(from `config.json`)* | Optional initial fallback model override when no `config.json` exists yet. |
| `HARNESSES_MAX_WORKERS` | `10` | Initial concurrency limit when no `config.json` exists yet. |
| `PI_CLI_JS` / `PI_NODE_EXE` | Auto-detected | Optional override for Pi CLI bundle entrypoint and Node binary. |
| `CODEX_CLI_PATH` | Auto-detected | Optional override for Codex CLI binary path. |
| `DSH_CLI_PATH` | Auto-detected | Optional override for DeepSeek Harness (`dsh` / `DeepSeek Harness.exe`) path. |
| `HARNESSES_APP_HTML` | `<plugin>/ui/monitor.html` | Optional path override for live UI iteration without rebuilding. |

### Default Built-in Profiles

- Starter profiles are provided for **Codex CLI**, **Claude Code** (`sonnet` / `opus`), **Pi CLI**, **Gemini CLI** (`gemini-2.5-pro`), **OpenCode**, **DeepSeek Harness (`dsh`)** (local `~/.dsh` credential and desktop `llm-pi-ai` provider inheritance are opt-in in Settings), **GitHub Copilot CLI**, **Cursor CLI**, **Qwen Code**, **Kimi CLI**, **Factory Droid**, **Amp CLI**, and **Goose CLI** — plus **ACP** and **Custom** templates.
- Execution defaults to **`sandbox: "workspace-write"`** and Advisor defaults to **`sandbox: "read-only"`**; `danger-full-access` is explicit opt-in per task, per model profile, or via harness toggles in Settings (e.g. Claude Code `allowFullAccess`, Pi CLI Windows-only `mapWorkspaceWriteToFullAccess`).

---

## Compatibility with Antigravity's Built-in Orchestrator

**Harnesses Orchestrator is fully compatible with Antigravity's built-in Orchestrator model mode** (which dynamically hands off turns between a planner model such as Gemini 4 Neon / Carbon and a faster executor model such as Gemini 4 Hydrogen / Helium). All MCP tools (`StartTask`, `WaitTasks`, `SteerTask`, `OpenMonitor`, etc.), the **Workers Monitor** side pane, and plugin rules work normally without conflicts.

Because both systems coordinate planning and execution, combining them creates a **two-layer orchestration stack**:

- **Where they complement each other**: By default, Harnesses Orchestrator keeps frontend/UI edits, pure text/docs, trivial changes, diff inspection, and test verification local (`skipFrontend` / `skipPureText` / `skipTrivial`). When paired with Antigravity's built-in Orchestrator, the built-in fast executor handles those local tasks and verification loops cheaply, while heavy backend implementation, isolated Git `worktree` parallelism, and cross-model Advisor reviews continue to route through your external CLI harnesses.
- **Trade-offs to keep in mind**:
  - **Double handoff**: Antigravity's planner may hand off to its built-in executor, which then delegates again to an external CLI via `StartTask`.
  - **Rule-adherence variance**: Lightweight built-in executor models occasionally adhere less strictly to complex multi-worker dispatch rules (such as emitting parallel `StartTask` calls in one turn) than running a single frontier model (Neon / Carbon) directly as the main agent.
- **Recommended usage**:
  - Use **Antigravity Orchestrator + Harnesses Orchestrator** when you want to conserve frontier quota on local frontend/docs/testing work while still offloading backend work and cross-model reviews to external CLIs.
  - Switch to a **single frontier model (Neon / Carbon)** when you want the strictest parallel dispatch control with zero extra handoff layer.
  - To run a single turn or task purely with Antigravity's built-in Orchestrator without external CLIs, simply tell the agent to handle it locally without invoking external workers (or temporarily disable the plugin in Antigravity's **Plugins** panel).

---

## Antigravity Remote Control

**Harnesses Orchestrator works with [Antigravity Remote Control](https://antigravity.google/docs/remote-control)** when controlling your desktop Antigravity App or CLI instance from a remote browser (`antigravity.google.com`):

- **Execution stays on your desktop host**: Because Remote Control connects your browser to your local Antigravity session, the local `stdio` MCP server (`harnesses-orchestrator_run`), all configured external CLIs, credentials, and Git worktrees run directly on your computer.
- **UI & Mobile friendliness**: The **Workers Monitor** UI adapts automatically to narrow viewports via CSS container queries (`@container`), includes touch-friendly scrolling, and uses a clipboard fallback when browser iframes restrict `navigator.clipboard`.
- **Host caveat**: Interactive MCP App side-pane views (`Workers Monitor`) are rendered when driving the **Antigravity App** (on **Antigravity CLI** Remote Control sessions, all orchestration tools still run cleanly in plain-text MCP mode without `ui://` iframes).

---

## Development, Packaging & Validation

```bash
# Run all unit & regression tests (Node built-in node:test)
npm test

# Rebuild UI + MCP server bundles (also syncs self-contained plugin/)
npm run build

# Re-install built bundle into ~/.gemini/config/plugins/harnesses-orchestrator/
npm run install:plugin

# Build staged Marketplace directory + versioned .zip under dist/
npm run package:plugin

# Validate the plugin strictly against Antigravity's official validator
npm run validate:plugin
```

---

## Project Structure

```text
harnesses-orchestrator/
├── plugin/                  # Self-contained Antigravity plugin (plugin.json, mcp_config.json, AGENTS.md, bin/, ui/, assets/)
├── mcp-server/              # Cross-platform TypeScript MCP server (zero runtime deps) + node:test suite
│   ├── src/bidirectional/   # Primary bidirectional drivers (pi-rpc, codex-app-server, stream-json, droid-jsonrpc, acp-persistent) + LiveSessionPool
│   ├── src/backends/        # One-shot fallback drivers & stream parsers across all 13 native CLIs, ACP, and custom templates
│   ├── src/user-config.ts   # Persistent hot-reloaded config store, delegationMode & dispatch policy validation
│   ├── src/probe.ts         # Cross-platform CLI health & version prober
│   ├── src/model-discovery.ts # Secret-free automatic CLI model & effort discovery
│   ├── src/history.ts       # Secret-redacted, multi-instance-safe job history store
│   ├── src/usage-analytics.ts # Per-job & aggregated TTFT, active generation TPS, cache-hit, and token analytics
│   └── src/wait.ts          # Zero-poll fs.watch background completion waiter CLI (plugin/bin/wait.mjs)
├── web/                     # Workers Monitor, Inline Worker Card, Usage & Settings MCP App UI (@modelcontextprotocol/ext-apps + esbuild)
├── scripts/                 # Cross-platform plugin installer & Marketplace .zip packager
├── CHANGELOG.md             # Release history
├── README.md                # English documentation
├── README.zh-CN.md          # Simplified Chinese documentation
└── LICENSE                  # MIT License
```

---

## License

[MIT](LICENSE)
