# Harnesses Orchestrator

Orchestrate external coding CLIs in parallel from Antigravity with a real-time **Workers Monitor**, **Usage** analytics, and **Settings** side pane.

## Features

- **3-Tier Progressive CLI Compatibility**
  - **13 Native CLI Drivers**: Pi CLI, OpenAI Codex CLI, Claude Code, DeepSeek Harness (`dsh`), Gemini CLI, OpenCode, GitHub Copilot CLI, Cursor CLI, Qwen Code, Kimi CLI, Factory Droid, Amp CLI, and Goose CLI.
  - **Universal ACP Protocol (`type: "acp"`)**: Connect any Agent Client Protocol coding agent over JSON-RPC stdio with sandbox-enforced permissions and session resume.
  - **Custom CLI Templates (`type: "custom"`)**: Plug in any other CLI (with built-in presets for Aider, Continue CLI, Kiro CLI, and Mistral Vibe) via shell-free `argsTemplate` execution (`shell: false`).
- **Execution & Advisor Role Split**
  - Route coding, debugging, refactoring, tests, and parallel fan-out to your configured **Execution** model (`role: "execution"`, defaults to `sandbox: "workspace-write"`).
  - Escalate high-risk diffs, architecture questions, or second-opinion audits to an independent **Advisor** model (`role: "advisor"`, defaults to `sandbox: "read-only"`), with configurable review frequency (`off` / `selective` / `always`), proactive effort caps, and user-gated efforts.
- **Live Workers Monitor, Usage Analytics & Settings (MCP App)**
  - Stream multiple concurrent workers grouped by main conversation, inspect active `sandbox` badges and AGY-style tool/terminal steps, send mid-run **Follow-up** or **Interrupt & Steer** instructions, and review or conflict-check isolated Git `worktree` changes.
  - Track external CLI token consumption, cache hit rates, TTFT, active generation TPS, and per-conversation breakdowns in the **Usage** tab.
  - Configure harnesses, models, default sandbox, and dispatch policies in **Settings** (automatic probing is limited to enabled CLIs; full multi-CLI probing and local model discovery run only on explicit user action).

## Prerequisites

- **Antigravity App** (for interactive **Workers Monitor** side pane and inline worker cards) or **Antigravity CLI** (runs model-visible orchestration tools cleanly as standard MCP tools).
- At least one supported coding CLI installed and signed in on your machine (for example `codex`, `claude`, `pi`, `gemini`, `opencode`, `dsh`, or any ACP/custom CLI).
- **Git** (optional, required only when delegating parallel workers with `worktree: true`).

## Quickstart

1. Install and enable **Harnesses Orchestrator** in Antigravity.
2. Open **Workers Monitor** from the side pane (`+` / **Plugins**) or ask the agent to *"Open the Workers Monitor side pane"*.
3. Switch to the **Settings** tab, click **Probe CLIs** / **Discover** if you want to detect additional local CLIs/models, pick your **Execution** and **Advisor** models and default **Sandbox**, and click **Save**.
4. Ask Antigravity to delegate parallel tasks, run tests, or perform an independent advisor review on your current git diff.

## Included MCP Tools (`harnesses-orchestrator_run`)

| Tool | Purpose |
| --- | --- |
| `StartTask` | Launch an async background worker (`role`, `harness`, `model`, `reasoning_effort`, `sandbox`, `worktree`, `context_files`). |
| `WaitTasks` | Wait for one or more workers (`mode: "all" \| "any"`) with live progress notifications. |
| `CheckTasks` | Inspect worker status, elapsed time, sandbox mode, and recent redacted events (`tail_events`). |
| `SteerTask` | Queue a follow-up (`followup`) or interrupt and redirect (`interrupt`) an active worker session. |
| `CancelTask` | Stop queued or running workers and release pool slots immediately. |
| `RunTask` / `ResumeTask` | Run a single fast task synchronously or resume an existing worker session by `session_id`. |
| `ListHarnesses` | Inspect enabled harnesses, model profiles, default sandbox, and live dispatch policy. |
| `OpenMonitor` | Open the **Workers Monitor** side pane (`aux_pane` and `global`). |

## Remote Control & CLI Support

- **Antigravity Remote Control (`antigravity.google.com`)**: Because Remote Control connects your remote browser directly to your desktop Antigravity App or CLI, all local CLI harnesses, `stdio` MCP tools, and workspace worktrees continue executing locally on your host machine.
- **Antigravity CLI (`agy`)**: Runs all model-visible orchestration tools in plain-text MCP mode; app-only UI helper tools (`app_*`) are automatically hidden and blocked on non-UI hosts.

## Security & Privacy

- **100% Local Execution & Strict CSP**: Runs as a zero-dependency local `stdio` Node.js MCP server (`bin/server.mjs`) with zero telemetry or cloud relay and strict default-deny Content Security Policy (`connectDomains: []`, `resourceDomains: []`, `frameDomains: []`). Optional conversation title lookup communicates strictly with the local loopback Antigravity `ConversationService`.
- **Safe Sandbox Defaults & Explicit Opt-In**: Execution tasks default to `sandbox: "workspace-write"` and Advisor reviews default to `sandbox: "read-only"`. `danger-full-access` (which passes CLI-specific non-interactive bypass flags) is opt-in per task or per model profile.
- **Shell-Free Subprocess Execution**: Spawns configured CLIs directly (`shell: false`) with Windows `.cmd` shim resolution and never installs binaries automatically.
- **Opt-In Probing & DSH Overlay**: Settings automatically probes only enabled CLIs; scanning disabled CLIs or local model catalogs runs only when triggered by the user. DeepSeek Harness (`dsh`) local `~/.dsh` credential/desktop-provider inheritance is disabled by default and requires explicit opt-in in Settings or env vars.
- **Secret Redaction & Restricted Local Storage**: `config.json` and `history.json` are written inside `${PLUGIN_DATA}` with `0600` permissions. Configured `harness.env` secrets and common sensitive `process.env` / API-key patterns are redacted across history, progress streams, and tool outputs; `app_get_config` masks `harness.env` values in the UI, and raw chain-of-thought (`thinking`) events are omitted from `history.json` by default.

## License

MIT — [github.com/Yuzuriha03/harnesses-orchestrator](https://github.com/Yuzuriha03/harnesses-orchestrator)
