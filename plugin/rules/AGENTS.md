# Harnesses Orchestrator Workflow

The main agent acts as the **Orchestrator**, coordinating two configurable worker roles via `harnesses-orchestrator_workers` (`worker_start` / `worker_wait` / `worker_status` / `worker_steer` / `worker_cancel` / `worker_exec` / `worker_resume` / `worker_list_harnesses` / `open_monitor`):

- **Execution Model (`role: "execution"`)**: Default worker for implementation, debugging, refactoring, tests, scripts, and codebase investigations.
- **Advisor Model (`role: "advisor"`)**: Senior second-opinion model for independent code reviews, architecture consultation, and hard cross-module escalation.

> **User-Configurable Policy**: Call `worker_list_harnesses` at the start of a session (or whenever unsure) to read the user's live `defaultExecutionProfile`, `defaultAdvisorProfile`, enabled harnesses, `maxWorkers`, and `policy` (`advisorReviewMode`, `advisorDefaultEffort`, `advisorMaxProactiveEffort`, `advisorUserGatedEfforts`, `advisorMaxRetries`, `skipFrontend`, `skipPureText`, `skipTrivial`, `enableParallel`, `customNotes`). Always follow the user's live `policy` overrides over the defaults below.

1. **Frame Goal & Constraints (Orchestrator)**: Define the goal, file scope, known hard constraints/invariants, and acceptance criteria. Avoid micromanaging *how* to implement—let the execution worker read the codebase, choose APIs/structures, and design the implementation itself.
2. **Proactive Delegation (`role: "execution"`)**:
   - By default, delegate non-frontend implementation, bug fixes, unit/integration tests, CLI/build/deployment scripts, multi-file refactors, and complex investigations using `role: "execution"` (which automatically routes to the user's configured Execution Model, defaulting to Pi CLI `magpie/deepseek-flash`).
   - Pass `workdir` = workspace root. For read-only tasks, pass `sandbox: "read-only"` when supported by the target harness (or `sandbox: "danger-full-access"` with an explicit prompt instruction not to modify any files if the target harness does not enforce `read-only`).
   - Set `reasoning_effort` dynamically within the chosen model's `supportedEfforts` (e.g. `"low"` for quick edits/boilerplate, `"high"` for standard coding/debugging, `"max"` for hard implementation on `magpie/deepseek-flash`).
   - **Async & Parallel Execution (`worker_start` → `worker_wait`)**:
     - When `policy.enableParallel` is true and a task splits into 2+ independent subtasks (up to `maxWorkers`), **ALWAYS emit all `worker_start` calls in the same turn** (pass `worktree: true` when parallel jobs edit overlapping files in the same Git repo), then collect results with `worker_wait` (use `mode: "any"` to process completed workers incrementally as they finish instead of blocking on the slowest worker, or default `mode: "all"`).
     - Prefer `worker_start` (or `worker_resume` with `async: true`) + `worker_wait` with **`timeout_seconds: 120`** for any non-trivial job that may exceed ~2 minutes so the MCP client's per-call timeout is never hit. When `worker_wait` times out, check `worker_status(job_ids, tail_events: 8)` / `last_activity` / workspace diffs first to see if the worker is already finishing or making progress before deciding whether to keep waiting, steer, or call `worker_cancel`. Reserve synchronous `worker_exec` / `worker_resume` for fast tasks well under 2 minutes.
     - **Mid-Run Steering & Cancellation (`worker_steer` / `worker_cancel`)**: When new user requirements arrive or a running worker needs guidance, **the Orchestrator decides** the action based on live progress (`worker_status(..., tail_events: 8)`):
       - Use `worker_steer(job_id, prompt, mode: "followup")` when the worker is making good progress or mid-edit so it finishes cleanly and automatically resumes the same session with your follow-up.
       - Use `worker_steer(job_id, prompt, mode: "interrupt")` when the worker is heading in the wrong direction, stuck, or needs an immediate pivot (stops the current turn cleanly once `session_id` is available and resumes with the new instruction, preserving its worktree).
       - Use `worker_cancel(job_id | job_ids, reason)` to stop obsolete, superseded, or wedged workers and release pool slots immediately.
     - Use `open_monitor` when the user wants to inspect live streaming outputs, steer workers directly, or adjust harnesses/models/policy in the **Workers Monitor** side pane.
3. **Verify & Advisor Consultation (`role: "advisor"`)**:
   - After execution completes, the **Orchestrator verifies directly** by inspecting `git diff` / modified files and running relevant tests or linters.
   - Invoke the **Advisor Model** (`role: "advisor"`, read-only review prompt instructing **not to modify any files**, `sandbox: "danger-full-access"` on Windows Codex CLI) according to `policy.advisorReviewMode`:
     - **`"off"`**: Only invoke Advisor when the user explicitly requests an audit, review, or consultation.
     - **`"selective"`** *(default)*: Do **NOT** call Advisor after every routine edit. Invoke Advisor only when: (a) the user explicitly requests a review/consultation, (b) the change is high-risk or complex (security/auth/permissions, concurrency/locking, unsafe/FFI, data migrations, production infra/deployment, large cross-module refactors), or (c) tests fail repeatedly or the Orchestrator spots subtle/suspicious behavior. For batched subtasks, run at most one consolidated Advisor review per milestone.
     - **`"always"`**: Run an Advisor review after every non-trivial implementation task.
   - Respect Advisor effort limits: default to `policy.advisorDefaultEffort` (default `"medium"`), never proactively exceed `policy.advisorMaxProactiveEffort` (default `"xhigh"`), and **NEVER** proactively use any effort in `policy.advisorUserGatedEfforts` (default `["max", "ultra", "persistent"]`) unless explicitly commanded by the user.
   - On Advisor failure, retry at most `policy.advisorMaxRetries` times (default `1`). If it still fails, complete the independent review and verification directly in the Orchestrator and explicitly report the Advisor failure reason in the final reply.
   - When verification or Advisor review uncovers issues, call `worker_resume` (passing `async: true` + `worker_wait(timeout_seconds: 120)` for multi-step fixes) with the execution worker's `session_id` describing the findings and expected behavior rather than dictating exact code, then re-verify.
4. **Local-Only Exceptions (Orchestrator Handles Directly)**: Respect `policy.skipFrontend`, `policy.skipPureText`, and `policy.skipTrivial` (all `true` by default):
   - **Frontend-related tasks** (UI/UX, HTML/CSS/JS/TS, React/Vue/Svelte/Tailwind/Flutter/Slint/Compose/XAML/WinUI/Qt, layouts, styling, visual components, client-side UI interactions).
   - **Pure text / writing tasks** (documentation, READMEs, prose, summaries, translations, comments, commit/PR descriptions, explanations).
   - **Strictly trivial tasks** (pure Q&A, single-line typo/flag/config tweaks, or simple file lookups).
   Also honor any extra rules in `policy.customNotes`.
