# Harnesses Orchestrator

Orchestrate external coding CLIs in parallel from Antigravity with a real-time **Workers Monitor**, **Usage** analytics, and **Settings** side pane.

## Features

- **3-Tier Progressive CLI Compatibility**
  - **13 Native CLI Drivers**: Pi CLI, OpenAI Codex CLI, Claude Code, DeepSeek Harness (`dsh`), Gemini CLI, OpenCode, GitHub Copilot CLI, Cursor CLI, Qwen Code, Kimi CLI, Factory Droid, Amp CLI, and Goose CLI.
  - **Universal ACP Protocol (`type: "acp"`)**: Connect any Agent Client Protocol coding agent over JSON-RPC stdio with sandbox-enforced permissions and session resume.
  - **Custom CLI Templates (`type: "custom"`)**: Plug in any other CLI (with built-in presets for Aider, Continue CLI, Kiro CLI, and Mistral Vibe) via shell-free `argsTemplate` execution (`shell: false`).
- **Execution & Advisor Role Split**
  - Route routine coding, debugging, refactoring, tests, and parallel fan-out to your chosen **Execution** model (`role: "execution"`).
  - Escalate high-risk diffs, architecture questions, or second-opinion audits to an independent **Advisor** model (`role: "advisor"`), with configurable review frequency (`off` / `selective` / `always`), proactive effort caps, and user-gated efforts.
- **Live Workers Monitor, Usage Analytics & Settings (MCP App)**
  - Stream multiple concurrent workers grouped by main conversation, inspect clean AGY-style tool/terminal steps, send mid-run **Follow-up** or **Interrupt & Steer** instructions, and review or conflict-check isolated Git `worktree` changes.
  - Track external CLI token consumption, cache hit rates, TTFT, active generation TPS, and per-conversation breakdowns in the **Usage** tab.
  - Auto-detect installed CLIs and selectively import local models in **Settings** (undetected built-in CLIs stay hidden unless added manually).

## Prerequisites

- **Antigravity App** (for interactive **Workers Monitor** side pane and inline worker cards) or **Antigravity CLI** (runs all orchestration tools as standard MCP tools).
- At least one supported coding CLI installed and signed in on your machine (for example `codex`, `claude`, `pi`, `gemini`, `opencode`, `dsh`, or any ACP/custom CLI).
- **Git** (optional, required only when delegating parallel workers with `worktree: true`).

## Quickstart

1. Install and enable **Harnesses Orchestrator** in Antigravity.
2. Open **Workers Monitor** from the side pane (`+` / **Plugins**) or ask the agent to *"Open the Workers Monitor side pane"*.
3. Switch to the **Settings** tab — your installed CLIs are probed automatically. Choose your preferred **Execution** and **Advisor** models and click **Save**.
4. Ask Antigravity to delegate parallel tasks, run tests, or perform an independent advisor review on your current git diff.

## Included MCP Tools (`harnesses-orchestrator_run`)

| Tool | Purpose |
| --- | --- |
| `StartTask` | Launch an async background worker (`role`, `harness`, `model`, `reasoning_effort`, `sandbox`, `worktree`, `context_files`). |
| `WaitTasks` | Wait for one or more workers (`mode: "all" \| "any"`) with live progress notifications. |
| `CheckTasks` | Inspect worker status, elapsed time, and recent redacted events (`tail_events`). |
| `SteerTask` | Queue a follow-up (`followup`) or interrupt and redirect (`interrupt`) an active worker session. |
| `CancelTask` | Stop queued or running workers and release pool slots immediately. |
| `RunTask` / `ResumeTask` | Run a single fast task synchronously or resume an existing worker session by `session_id`. |
| `ListHarnesses` | Inspect enabled harnesses, model profiles, and live dispatch policy. |
| `OpenMonitor` | Open the **Workers Monitor** side pane (`aux_pane` and `global`). |

## Remote Control & CLI Support

- **Antigravity Remote Control (`antigravity.google.com`)**: Because Remote Control connects your remote browser directly to your desktop Antigravity App or CLI, all local CLI harnesses, `stdio` MCP tools, and workspace worktrees continue executing locally on your host machine.
- **Antigravity CLI (`agy`)**: Runs all orchestration tools cleanly in plain-text MCP mode without requiring iframe views.

## Security & Privacy

- **100% Local Execution**: Runs as a zero-dependency local `stdio` Node.js MCP server (`bin/server.mjs`) with no external telemetry or cloud relay. Optional conversation title resolution communicates strictly with the local loopback Antigravity `ConversationService`.
- **Shell-Free Subprocess Execution**: Spawns configured CLIs directly (`shell: false`) with Windows `.cmd` shim resolution to prevent shell injection, and never installs binaries automatically.
- **Explicit Sandbox & CLI Transparency**: Each task accepts an explicit `sandbox` policy (`read-only`, `workspace-write`, or `danger-full-access`). Settings auto-probes local CLI `--version` metadata and read-only local model catalogs without reading credentials. When DeepSeek Harness (`dsh`) is explicitly invoked, a temporary `0600` `--patch` overlay file is created in the OS temp directory and removed on exit.
- **Secret Redaction & Restricted Permissions**: Configuration (`config.json`) and redacted job history (`history.json`) are stored locally inside `${PLUGIN_DATA}` with `0600` file permissions; configured harness environment secrets are never exposed to the model, history files, or progress streams.

## License

MIT — [github.com/Yuzuriha03/harnesses-orchestrator](https://github.com/Yuzuriha03/harnesses-orchestrator)
