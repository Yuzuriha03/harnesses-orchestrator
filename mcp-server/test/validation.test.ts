import test from "node:test";
import assert from "node:assert/strict";
import { validateToolArguments } from "../src/validation.ts";

test("validateToolArguments enforces required fields and types", () => {
  assert.throws(() => validateToolArguments("RunTask", {}), /'prompt' is required/);
  assert.throws(
    () => validateToolArguments("RunTask", { prompt: "   " }),
    /non-empty string/,
  );
  assert.doesNotThrow(() =>
    validateToolArguments("RunTask", { prompt: "x", timeout_seconds: 0 }),
  );
  assert.throws(
    () => validateToolArguments("RunTask", { prompt: "x", timeout_seconds: -1 }),
    />= 0/,
  );
  assert.throws(
    () => validateToolArguments("RunTask", { prompt: "x", timeout_seconds: 1.5 }),
    /integer/,
  );
  assert.throws(
    () => validateToolArguments("RunTask", { prompt: "x", worktree: "yes" }),
    /boolean/,
  );
  assert.throws(
    () => validateToolArguments("WaitTasks", { job_ids: [] }),
    /non-empty array/,
  );
  assert.throws(
    () => validateToolArguments("WaitTasks", { job_ids: [1] }),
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
      validateToolArguments("RunTask", {
        prompt: "x",
        reasoning_effort: "turbo",
      }),
    /Expected one of: low, medium, high/,
  );
  assert.throws(
    () =>
      validateToolArguments("RunTask", {
        prompt: "x",
        sandbox: "unsafe",
      }),
    /Expected one of: read-only/,
  );
  const valid = validateToolArguments("RunTask", {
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
  assert.deepEqual(validateToolArguments("OpenMonitor", undefined), {});
  assert.deepEqual(validateToolArguments("OpenMonitor", {}), {});
  assert.deepEqual(validateToolArguments("app_list_jobs", {}), {});
  assert.deepEqual(validateToolArguments("app_clear_finished", {}), {});
  assert.throws(() => validateToolArguments("unknown_tool", {}), /Unknown tool/);
});
