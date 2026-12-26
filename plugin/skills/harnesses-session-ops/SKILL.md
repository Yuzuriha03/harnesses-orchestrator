---
name: harnesses-session-ops
description: >-
  Detailed operational runbook for managing harnesses-orchestrator worker sessions,
  including StartBatch parallel dispatch, plan_file mounting, 7-mode SteerTask live
  steering and queue editing, warm-session ResumeTask rework loops, native RewindSession,
  ForkSession, DeleteSession, and Workers Monitor workflows. Activate when steering active
  workers, editing follow-up queues, recovering/rewinding/forking/deleting CLI sessions,
  or dispatching multi-worker batches.
---

# Harnesses Session Operations Runbook

Use this guide when operating multi-turn, parallel, or recovery workflows on `harnesses-orchestrator_run`.

## 1. Parallel Batches (`StartBatch`) & Verbatim Plan Handoff (`plan_file`)

- When a plan splits into 2+ independent subtasks (and `policy.enableParallel` is `true`), prefer a single `StartBatch` call over repeated `StartTask` calls:
  - Set shared defaults (`workdir`, `plan_file`, `conversation_id`, `conversation_title`, `wait_mode`) once at the top level.
  - Leave `auto_worktree: true` (default) so 2+ writable tasks targeting the same Git repo automatically isolate into separate Git worktrees.
  - Run the single returned `wait_command` (`WaitMsBeforeAsync: 500`) and stop calling tools until woken.
- Always pass `plan_file` when delegating from an implementation plan (either inside `workdir` or in the current conversation's Antigravity artifact directory) so external CLIs receive the specification directly (up to 24 KiB; larger plans are truncated cleanly with a notice) instead of a lossy paraphrase.

## 2. Warm-Session Rework Loop (`ResumeTask`)

- When test runs or an independent Advisor review find non-trivial (`>5` lines or multi-spot) backend or test fixes on work produced by an Execution Worker:
  - Call `ResumeTask` with that worker's `session_id` (`async: true` for substantive fixes).
  - Reusing the warm `LiveSessionPool` process avoids cold-start overhead and keeps the worker's loaded codebase context intact.

## 3. Live Steering & Follow-Up Queue (`SteerTask`)

Inspect live state with `CheckTasks(..., tail_events: 8)` before steering:
- `mode: "steer"`: inject live mid-turn guidance when the backend supports bidirectional steering (falls back to front-of-queue otherwise).
- `mode: "followup"`: append a follow-up turn after the current turn completes.
- `mode: "interrupt"`: abort the active turn over the native protocol while keeping the warm session alive and redirect immediately (set `preserve_queue: true` to keep existing queued items).
- Queue management: `edit_followup` (update prompt/effort or reorder with `new_index`), `remove_followup`, `replace_queue`, and `clear_queue`.

## 4. Native Session Recovery & Lifecycle (`RewindSession`, `ForkSession`, `DeleteSession`)

Supported across file/DB-backed CLIs (Claude, Codex, Pi, DSH, Copilot, Gemini, Qwen, Kimi, Droid, Cursor, OpenCode, Goose; note that SQLite-backed OpenCode and Goose sessions support reading and deletion, while rewind and fork apply to JSONL/file-backed sessions):
- **`RewindSession`**: cleanly truncate a trailing error or undo turns with an automatic `.bak` backup:
  - `mode: "before_error"`: roll back a trailing API error (e.g. HTTP 402/429) without losing earlier progress.
  - `mode: "to_seq"` / `"to_line"` / `"drop_last_turns"`: roll back to a specific point.
- **`ForkSession`**: clone full or sliced session history into a fresh `session_id` (optionally launching immediately with a new `prompt`).
- **`DeleteSession`**: permanently delete a terminal session from plugin tracking, `history.json`, live signals, AND the CLI's native transcript + companion SQLite/index stores (including Codex `sqlite/codex.db`, `state_*.sqlite`, Claude `history.jsonl`, Copilot `session-store.db`, etc.). Refuses active sessions.

## 5. Workers Monitor (`OpenMonitor`)

- Call `OpenMonitor` when the user wants to view live worker streams, inspect/apply isolated Git worktrees, bulk-clean finished sessions, view external CLI Usage analytics, or change Settings (including `AGY Orchestrator mode`).
