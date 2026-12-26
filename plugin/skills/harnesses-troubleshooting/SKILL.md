---
name: harnesses-troubleshooting
description: >-
  Troubleshooting and policy reference for harnesses-orchestrator CLI sandboxes,
  permissions, safety-filter false positives, fallback decisions, and background
  waiter wakeups. Activate when a Pi or Claude worker hits permission or sandbox
  errors, when an Advisor review hits HTTP 403 cyber_policy refusals, when deciding
  retry vs fallback under autoFallback=false, or when an External Executor PreToolUse
  hook blocks a direct file edit.
---

# Harnesses Troubleshooting & Guardrail Reference

## 1. Pi CLI Sandbox on Windows

- Pi CLI restricts `read-only` to read-only tools and rejects explicit or per-profile `workspace-write` by default (downgrading inherited `workspace-write` defaults to `read-only`).
- On Windows (`win32`), enabling **Settings → CLI Harnesses → Pi CLI → Map workspace-write to full-access on Windows** (`mapWorkspaceWriteToFullAccess`) maps non-advisor execution tasks with `workspace-write` to `danger-full-access` while keeping `workspace-write` as `originSandbox` (never escalating fallback into Pi).

## 2. Claude Code Headless Permissions

- Claude Code uses `--permission-mode acceptEdits` for `workspace-write` by default; `--dangerously-skip-permissions` is disabled behind **Settings → CLI Harnesses → Claude Code → Allow full-access mode**.
- If a Claude worker fails with `"Auto mode is unavailable"` or headless Bash permission denials, do **not** retry blindly — inform the user and suggest enabling **Allow full-access mode** in Settings if they trust the workspace.

## 3. Neutral Audit Phrasing (Avoiding `cyber_policy` HTTP 403 False Positives)

- When prompting Advisor workers (especially Codex/GPT models), phrase reviews in neutral engineering terms:
  - Prefer: *"code correctness, permission-boundary, and regression review"*, *"verify edge cases and input validation"*.
  - Avoid adversarial jargon such as *"red-team"*, *"exploit"*, *"attack"*, or *"bypass"*, which can trigger upstream `cyber_policy` 403 refusals.

## 4. Orchestrator-Controlled Fallback (`policy.autoFallback: false`)

When a primary worker fails, inspect the error and `[fallback_candidate: ...]` yourself:
- **Retry same primary model**: prompt/safety-filter refusal (`cyber_policy` / `invalid_prompt` 403 — rephrase neutrally), transient network glitch, or when the user explicitly required that specific model.
- **Dispatch fallback profile**: primary model/provider genuinely unavailable (HTTP 404 unknown model, quota exhausted, sustained outage). Preserve `workdir`, `worktree`, and original `sandbox`.
- **Non-blocking reporting**: concisely state both (a) the primary error and (b) your recovery action (retry vs fallback) while continuing execution. Pause only for unrecoverable errors or missing credentials/user-gated decisions.

## 5. Zero-Poll Background Waiter (`wait.mjs`)

- Run `node "<wait_script>" --dir "<live_dir>" --mode all|any <job_ids...>` with `WaitMsBeforeAsync: 500` and stop calling tools.
- In `--mode all`, `wait.mjs` wakes immediately on **any** watched worker failing (`error`/`lost`) so you can recover failed workers right away while slower siblings continue (pass `--no-fail-fast` only if you want to ignore failures until all finish).

## 6. External Executor `PreToolUse` Guardrail

- When `policy.agyOrchestratorMode` is `"external-executor"`, the plugin's `PreToolUse` hook denies direct `edit_file` / `write_file` edits to non-exempt workspace code files so AGY's built-in Executor delegates them via `StartTask` / `StartBatch` / `ResumeTask`.
- Exempt files (frontend when `skipFrontend: true`, docs/text when `skipPureText: true`, tiny 1–5 line single-spot edits when `skipTrivial: true`, and artifact/scratch files outside the workspace) remain allowed locally.
- Switch to `"hybrid"` or `"off"` in **Workers Monitor → Settings** to relax direct editing.

## 7. Per-Model Thinking Effort Restrictions

- Thinking effort limits (`allowedEfforts`, `defaultEffort`, and `userGatedEfforts`) are configured **per model** under **Workers Monitor → Settings → Model Profiles**.
- If a call fails because `reasoning_effort` is not allowed on a model, inspect `ListHarnesses` (or `SessionStart`) for that model's `allowedEfforts` and choose one of its permitted efforts (or pass `allow_user_gated_effort: true` only when the user explicitly requested a gated effort).
