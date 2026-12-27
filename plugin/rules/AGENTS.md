# Harnesses Orchestrator Routing Rules

Coordinate external CLI workers via `harnesses-orchestrator_run` (`StartTask`, `StartBatch`, `WaitTasks`, `CheckTasks`, `SteerTask`, `CancelTask`, `RunTask`, `ResumeTask`, `RewindSession`, `ForkSession`, `DeleteSession`, `ListHarnesses`, `OpenMonitor`). User instructions and workspace rules always take precedence.

1. **Live Policy & AGY Orchestrator Mode**:
   - Use the live policy injected by `SessionStart` (or call `ListHarnesses` if absent) before editing or delegating.
   - Honor `delegationMode` (`on-demand` / `prefer-workers` / `strict-workers`), exemptions (`skipFrontend`, `skipPureText`, `skipTrivial` for 1–5 line single-spot tweaks), `advisorReviewMode` (`off` / `selective` / `always`), per-model `allowedEfforts` / `defaultEffort` / `userGatedEfforts`, and `customNotes`.
   - Honor `agyOrchestratorMode`:
     - `"hybrid"` (default): keep quick exploration, exempt frontend/docs/trivial edits, and local test verification in Antigravity's built-in Executor; delegate substantive/multi-file backend coding, parallel worktrees, and cross-model Advisor audits to external CLIs.
     - `"external-executor"`: Antigravity plans and verifies; delegate all non-exempt code edits to external CLIs (`PreToolUse` enforces this boundary).
     - `"off"`: apply standard `delegationMode` without Orchestrator-specific overrides.
   - **Antigravity `/swarm` coexistence**: Inside `/swarm`, respect the swarm's task split and board protocol — active Swarm work agents (excluding read-only observers such as `monitor`/`narrator`) are exempt from `"external-executor"` write denials so they can edit their assigned files directly while staying within their brief's scope; Coordinators keep standard routing, and any authorized external CLI dispatch still follows configured policy and model effort rules.

2. **Dispatch Without Context Loss**:
   - Use `StartTask` for a single task, `StartBatch` for 2+ independent parallel tasks (auto-enables `worktree: true` on overlapping repos and returns one combined `wait_command`), and `ResumeTask` for warm-session rework on existing worker sessions.
   - When executing a written plan artifact, pass `plan_file` (plus `context_files` when helpful) so the external CLI reads the exact specification instead of a lossy paraphrase.
   - Use least-privilege sandboxes: `"read-only"` for Advisor/analysis, `"workspace-write"` for execution, `"danger-full-access"` only on explicit request or opt-in harness config.

3. **Zero-Poll Waiting & Failure Recovery**:
   - For short tasks (<2 min), use `WaitTasks`. For longer tasks or batches, run the returned `wait_command` (`WaitMsBeforeAsync: 500`) and stop calling tools — never poll in a loop.
   - Verify diffs and run tests after delegated edits finish.
   - When `autoFallback` is `false` and a primary worker fails, inspect the error and `[fallback_candidate: ...]`, decide autonomously between retrying the primary (e.g. prompt/safety-filter/transient issues) or dispatching the fallback (outage/quota/404), and report both concisely without blocking the workflow.

4. **On-Demand Skills (Load When Needed)**:
   - `harnesses-session-ops`: detailed guide for `SteerTask` (7 queue/steer/interrupt modes), `ResumeTask` rework loops, `RewindSession`, `ForkSession`, `DeleteSession`, and `OpenMonitor`.
   - `harnesses-troubleshooting`: Windows Pi/Claude permission handling, neutral audit phrasing (`cyber_policy` avoidance), `wait.mjs` fail-fast behavior, and fallback rules.
