import test from "node:test";
import assert from "node:assert/strict";
import { validateToolArguments } from "../src/validation.ts";

test("validateToolArguments enforces required fields and types", () => {
  assert.throws(() => validateToolArguments("worker_exec", {}), /'prompt' is required/);
  assert.throws(
    () => validateToolArguments("worker_exec", { prompt: "   " }),
    /non-empty string/,
  );
  assert.throws(
    () => validateToolArguments("worker_exec", { prompt: "x", timeout_seconds: 0 }),
    />= 1/,
  );
  assert.throws(
    () => validateToolArguments("worker_exec", { prompt: "x", timeout_seconds: 1.5 }),
    /integer/,
  );
  assert.throws(
    () => validateToolArguments("worker_exec", { prompt: "x", worktree: "yes" }),
    /boolean/,
  );
  assert.throws(
    () => validateToolArguments("worker_wait", { job_ids: [] }),
    /non-empty array/,
  );
  assert.throws(
    () => validateToolArguments("worker_wait", { job_ids: [1] }),
    /non-empty strings/,
  );
  assert.throws(
    () => validateToolArguments("app_get_job", { job_id: "x", since_seq: -1 }),
    />= 0/,
  );
});

test("validateToolArguments enforces schema enums", () => {
  assert.throws(
    () =>
      validateToolArguments("worker_exec", {
        prompt: "x",
        reasoning_effort: "turbo",
      }),
    /Expected one of: low, medium, high/,
  );
  assert.throws(
    () =>
      validateToolArguments("worker_exec", {
        prompt: "x",
        sandbox: "unsafe",
      }),
    /Expected one of: read-only/,
  );
  const valid = validateToolArguments("worker_exec", {
    prompt: "x",
    reasoning_effort: "max",
    sandbox: "read-only",
    timeout_seconds: 120,
    worktree: false,
    skip_git_repo_check: true,
  });
  assert.equal(valid.reasoning_effort, "max");
});

test("validateToolArguments accepts empty objects for no-arg tools", () => {
  assert.deepEqual(validateToolArguments("open_monitor", undefined), {});
  assert.deepEqual(validateToolArguments("open_monitor", {}), {});
  assert.deepEqual(validateToolArguments("app_list_jobs", {}), {});
  assert.deepEqual(validateToolArguments("app_clear_finished", {}), {});
  assert.throws(() => validateToolArguments("unknown_tool", {}), /Unknown tool/);
});
