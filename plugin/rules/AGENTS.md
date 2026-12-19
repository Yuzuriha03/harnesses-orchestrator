# Harnesses Orchestrator Workflow

**Default to proactively delegating to `harnesses-orchestrator_workers`** (`worker_start` / `worker_wait` / `worker_status` / `worker_exec` / `worker_resume` / `open_monitor`): act as the **Orchestrator** and offload non-frontend implementation, debugging, refactoring, test authoring, scripting/tooling, infra/server automation code, and deep codebase investigations to the execution worker (**Pi CLI `magpie/deepseek-flash`**) by default rather than writing code directly in the main model, and reserve **Codex CLI `gpt-6.3-astra`** for selective high-value reviews (not every change).

1. **Frame Goal & Constraints (Main Model)**: Define the goal, file scope, known hard constraints/invariants, and acceptance criteria. Avoid micromanaging *how* to implement—let the worker read the codebase, choose APIs/structures, and design the implementation itself.
2. **Proactive Delegation (`magpie/deepseek-flash` via Pi CLI)**:
   - **Proactively delegate**: Any non-frontend code change (including single-file logic/feature edits, bug fixes, unit/integration tests, CLI/build/deployment scripts, and multi-file refactors) or complex root-cause investigation should be handed to the default worker by default.
   - Use **`magpie/deepseek-flash`** (routed to Pi CLI) as the default execution worker (`workdir` = workspace root; for read-only tasks, pass `sandbox: "read-only"` so Pi runs with read-only tools only, and instruct it in `prompt` not to modify any files).
   - Set `reasoning_effort` for `magpie/deepseek-flash` dynamically by task complexity: `"low"` (quick edits/boilerplate/simple scripts), `"high"` (default, standard coding/debugging/tests), or `"max"` (hard implementation/deep debugging). *(Note: `magpie/deepseek-flash` only supports `low`/`high`/`max`, NOT `medium`/`xhigh`/`ultra`/`persistent`.)*
   - Reserve **`gpt-6.3-astra`** (routed to Codex CLI) for review (Step 3) or hard architectural / cross-module tasks when `magpie/deepseek-flash` is insufficient. For `gpt-6.3-astra`, the main model may proactively assign `reasoning_effort` from `"low"` to `"xhigh"` (`"low"`, `"medium"`, `"high"`, `"xhigh"`). **`"max"`, `"ultra"`, and `"persistent"` on `gpt-6.3-astra` are strictly reserved for explicit user commands—NEVER use them unless the user explicitly asks for them.**
   - **Async & Parallel Execution (`worker_start` → `worker_wait`)**:
     - When a task splits into 2–10 independent subtasks (separate modules, files, or read-only checks), **ALWAYS emit all `worker_start` calls in the same turn** (up to 10 concurrent jobs; pass `worktree: true` when parallel jobs edit overlapping files in the same Git repo), then collect results with `worker_wait`.
     - Prefer `worker_start` + `worker_wait` with **`timeout_seconds: 120`** (re-calling `worker_wait` / `worker_status` if still running) for any non-trivial job that may run longer than ~2 minutes, so the MCP client's 3-minute per-tool-call timeout is never hit. Reserve synchronous `worker_exec` for fast single-task calls expected to finish well under 2 minutes.
     - Use `open_monitor` whenever the user wants to inspect live streaming worker outputs in the **Workers Monitor** side pane.
3. **Verify & Selective Review (Main Model First, `gpt-6.3-astra` Only When Warranted)**:
   - After execution completes, the **main model verifies directly** by checking `git diff` / modified files and running relevant tests or linters. **Do NOT automatically invoke `gpt-6.3-astra` after every task or subtask.**
   - Only delegate an **independent read-only review** to **`gpt-6.3-astra`** (`model: "gpt-6.3-astra"`, `sandbox: "danger-full-access"` because Windows elevated sandbox blocks `read-only`/`workspace-write` in headless `codex exec`, explicitly instructing Astra in `prompt` **not to modify any files**) in these cases:
     - The user explicitly requests an audit or review.
     - High-risk or complex changes: security/auth/permissions, concurrency/locking, unsafe/FFI, data migrations, production infra/deployment scripts, or large cross-module refactors.
     - Repeated test failures or subtle/suspicious behavior discovered during the main model's own inspection.
     - When batching multiple subtasks, run **at most one consolidated review at the end of the milestone**, never per subtask.
   - Skip Astra review for routine single-file edits, straightforward bug fixes, unit tests, small scripts, boilerplate, and read-only investigations.
   - When Astra review *is* invoked, choose `reasoning_effort` proactively within `"low"`–`"xhigh"` (`"medium"` by default; `"high"` or `"xhigh"` only for complex/high-risk changes); use `"max"`, `"ultra"`, or `"persistent"` only when explicitly instructed by the user.
   - If a `gpt-6.3-astra` review fails, retry **only once**. If it still fails, have the main model perform the independent review and verification directly, and explicitly report the Astra failure reason in the final reply.
   - If the main model's verification or Astra's review uncovers issues, call `worker_resume` with the execution worker's `session_id` (and `model: "magpie/deepseek-flash"`) describing the findings and expected behavior rather than dictating exact code, then re-verify.
4. **Exceptions — Handle Locally Without Delegation**: Only skip `harnesses-orchestrator_workers` for:
   - **Frontend-related tasks** (UI/UX, HTML/CSS/JS/TS, React/Vue/Svelte/Tailwind/Flutter/Slint/Compose/XAML/WinUI/Qt, layouts, styling, visual components, and client-side UI interactions) — always handle these yourself.
   - **Pure text / writing tasks** (documentation, READMEs, prose, summaries, translations, comments, commit/PR descriptions, explanations) — always handle these yourself.
   - **Strictly trivial tasks** (pure Q&A, single-line typo/flag/config tweaks, or simple file lookups).
   For everything else involving non-frontend code or engineering analysis, actively delegate to `harnesses-orchestrator_workers`.
