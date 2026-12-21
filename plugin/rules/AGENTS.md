# Harnesses Orchestrator Guidelines

When the user asks to delegate work to external coding CLIs, run parallel workers, or request an independent second-opinion review, coordinate configured worker roles via `harnesses-orchestrator_run` (`StartTask`, `WaitTasks`, `CheckTasks`, `SteerTask`, `CancelTask`, `RunTask`, `ResumeTask`, `ListHarnesses`, `OpenMonitor`). Always respect the user's explicit instructions and local workspace rules first.

1. **Discover Live Configuration First**:
   - Call `ListHarnesses` before delegating to inspect enabled harnesses, configured models, `defaultSandbox`, `maxWorkers`, and the user's live `policy` (`advisorReviewMode`, `advisorDefaultEffort`, `advisorMaxProactiveEffort`, `advisorUserGatedEfforts`, `executionMaxRetries`, `advisorMaxRetries`, `skipFrontend`, `skipPureText`, `skipTrivial`, `enableParallel`, `customNotes`).
   - Honor every `policy` flag and `customNotes` entry. Keep frontend/UI edits, pure text/documentation, and trivial single-line edits local when `skipFrontend`, `skipPureText`, or `skipTrivial` is `true`.

2. **Safe Sandbox Defaults (Least Privilege)**:
   - Use **`sandbox: "read-only"`** for read-only analysis, audits, and Advisor reviews (`role: "advisor"` defaults to `"read-only"`).
   - Use **`sandbox: "workspace-write"`** (the default for `role: "execution"`) for implementation, refactoring, and test tasks.
   - Only pass **`sandbox: "danger-full-access"`** when the user explicitly requests it or when invoking a user-configured CLI harness that requires full access in headless mode and the user has approved its use.

3. **Execution & Parallel Delegation (`role: "execution"`)**:
   - Frame clear goals, file scope, constraints, and acceptance criteria; pass `workdir`, a concise 2–4 word `agent_name`, and `context_files` when relevant.
   - For independent parallel subtasks (when `policy.enableParallel` is `true`), emit `StartTask` calls together (using `worktree: true` when parallel workers modify overlapping files in the same Git repository) and collect results with `WaitTasks` (`timeout_seconds: 120`, `mode: "any"` or `"all"`).
   - Use `CheckTasks(..., tail_events: 8)` before deciding to `SteerTask` (`mode: "followup"` or `"interrupt"`) or `CancelTask`.
   - Use `OpenMonitor` when the user wants to inspect live worker streams, usage analytics, or Settings.

4. **Verification & Independent Advisor Review (`role: "advisor"`)**:
   - After delegated edits finish, verify diffs and run relevant tests directly before reporting completion.
   - Follow `policy.advisorReviewMode`: `"off"` (only on explicit user request), `"selective"` (only on explicit request, high-risk/cross-module changes, or repeated failures), or `"always"` (after non-trivial implementation tasks).
   - Respect `policy.advisorDefaultEffort`, `policy.advisorMaxProactiveEffort`, and `policy.advisorUserGatedEfforts` (set `allow_user_gated_effort: true` only when the user explicitly requests a gated effort).
   - If an Advisor call fails, report the failure reason transparently to the user instead of silently swallowing it.

5. **Ambiguity & Concise Reporting**:
   - Ask the user when requirements or destructive actions are ambiguous rather than guessing.
   - Present verified outcomes, key file links, and test results concisely without pasting raw worker logs or tool JSON into chat.
