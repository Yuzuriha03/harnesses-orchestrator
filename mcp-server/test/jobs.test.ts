import test from "node:test";
import assert from "node:assert/strict";
import { JobManager, isTerminalStatus } from "../src/jobs.ts";
import { SessionStore } from "../src/sessions.ts";
import { MAX_ACTIVITY_CHARS, MAX_EVENTS_PER_JOB } from "../src/config.ts";

function createManager(options: Record<string, unknown> = {}) {
  let now = 10_000;
  const manager = new JobManager({
    now: () => now,
    env: {},
    maxWorkers: 2,
    ...options,
  });
  return {
    manager,
    advance(ms: number) {
      now += ms;
    },
  };
}

test("JobManager creates queued jobs with summaries newest-first", () => {
  const { manager, advance } = createManager();
  const first = manager.createJob({
    prompt: "First prompt",
    label: "first",
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: "high",
    workdir: "/work",
    worktree: null,
  });
  advance(2500);
  const second = manager.createJob({
    prompt: "Second prompt",
    label: null,
    backend: "codex",
    model: "gpt-6.3-astra",
    reasoning_effort: "medium",
    workdir: null,
    worktree: "/tmp/wt",
  });

  assert.equal(first.status, "queued");
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0]?.kind, "status");
  assert.ok(first.last_activity.startsWith("Queued"));

  const summaries = manager.listSummaries();
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]?.job_id, second.job_id);
  assert.equal(summaries[1]?.job_id, first.job_id);
  assert.equal(summaries[0]?.worktree, "/tmp/wt");
  assert.equal(summaries[1]?.reasoning_effort, "high");

  first.status = "done";
  first.finished_at_ms = first.started_at_ms + 3000;
  const summary = first.summary();
  assert.equal(summary.elapsed_seconds, 3);
  assert.equal(isTerminalStatus("done"), true);
  assert.equal(isTerminalStatus("queued"), false);

  advance(1000);
  assert.equal(second.summary().elapsed_seconds, 1);
});

test("Job events preserve full text, increment seq, and bound event count", () => {
  const { manager } = createManager();
  const job = manager.createJob({
    prompt: "events",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });

  for (const kind of ["message", "tool_result"] as const) {
    const text = kind + "\n" + "a".repeat(20_000) + "\nend";
    const seq = job.lastSeq + 1;
    job.addEvent(kind, "Message", text);
    assert.equal(job.lastSeq, seq);
    assert.equal(job.events.at(-1)?.seq, seq);
    assert.equal(job.events.at(-1)?.text, text);
    assert.ok(job.last_activity.length <= MAX_ACTIVITY_CHARS);
    assert.ok(!job.last_activity.includes("\n"));
  }

  for (let i = 0; i < MAX_EVENTS_PER_JOB + 25; i += 1) {
    job.addEvent("stderr", "stderr", `line ${i}`);
  }
  assert.equal(job.events.length, MAX_EVENTS_PER_JOB);
  assert.equal(job.lastSeq, 3 + MAX_EVENTS_PER_JOB + 25);
  assert.equal(job.events[0]?.seq, job.lastSeq - MAX_EVENTS_PER_JOB + 1);

  const since = job.events.filter((event) => event.seq > job.lastSeq - 5);
  assert.equal(since.length, 5);
});

test("JobManager evicts oldest finished jobs when maxStoredJobs is reached", () => {
  const { manager, advance } = createManager({ maxStoredJobs: 2 });
  const job1 = manager.createJob({
    prompt: "one",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  job1.status = "done";
  job1.finished_at_ms = 11_000;
  advance(100);
  const job2 = manager.createJob({
    prompt: "two",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  assert.equal(manager.size, 2);

  const job3 = manager.createJob({
    prompt: "three",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  assert.equal(manager.size, 2);
  assert.equal(manager.get(job1.job_id), undefined);
  assert.ok(manager.get(job2.job_id));
  assert.ok(manager.get(job3.job_id));
});

test("JobManager throws when all stored slots are active", () => {
  const { manager } = createManager({ maxStoredJobs: 1 });
  manager.createJob({
    prompt: "active",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  assert.throws(
    () =>
      manager.createJob({
        prompt: "overflow",
        label: null,
        backend: "pi",
        model: "magpie/deepseek-flash",
        reasoning_effort: null,
        workdir: null,
        worktree: null,
      }),
    /Job queue is full/,
  );
});

test("JobManager cancel resolves done, records cancellation, and is idempotent", async () => {
  const { manager, advance } = createManager();
  const job = manager.createJob({
    prompt: "cancel me",
    label: null,
    backend: "codex",
    model: "gpt-6.3-astra",
    reasoning_effort: "high",
    workdir: null,
    worktree: null,
  });

  const first = manager.cancelJob(job);
  assert.deepEqual(first, { cancelled: true, status: "cancelled" });
  assert.equal(job.status, "cancelled");
  assert.equal(job.error, "Cancelled by user.");
  assert.equal(job.events.at(-1)?.title, "Cancelled");
  assert.ok(job.finished_at_ms !== null);
  await job.done;

  advance(500);
  const second = manager.cancelJob(job);
  assert.deepEqual(second, { cancelled: false, status: "cancelled" });
});

test("JobManager clearFinished keeps active jobs and returns removed count", () => {
  const { manager } = createManager();
  const make = (prompt: string) =>
    manager.createJob({
      prompt,
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });

  const done = make("done");
  done.status = "done";
  const error = make("error");
  error.status = "error";
  const cancelled = make("cancelled");
  cancelled.status = "cancelled";
  const queued = make("queued");
  const running = make("running");
  running.status = "running";

  const removed = manager.clearFinished();
  assert.equal(removed, 3);
  assert.equal(manager.size, 2);
  assert.ok(manager.get(queued.job_id));
  assert.ok(manager.get(running.job_id));
  assert.equal(manager.get(done.job_id), undefined);
  assert.equal(manager.get(error.job_id), undefined);
  assert.equal(manager.get(cancelled.job_id), undefined);
});

test("JobManager shutdown cancels active jobs and resolves their done promises", async () => {
  const { manager } = createManager();
  const running = manager.createJob({
    prompt: "run",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  running.status = "running";
  const done = manager.createJob({
    prompt: "finished",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  done.status = "done";

  manager.shutdown();
  assert.equal(running.status, "cancelled");
  assert.equal(done.status, "done");
  await running.done;
});

test("SessionStore records backend/model routing with LRU eviction", () => {
  const store = new SessionStore(2);
  store.set("s1", { backend: "pi", model: "magpie/deepseek-flash" });
  store.set("s2", { backend: "codex", model: "gpt-6.3-astra" });
  assert.deepEqual(store.get("s1"), { backend: "pi", model: "magpie/deepseek-flash" });
  store.set("s3", { backend: "codex", model: "gpt-6.2-sol" });
  assert.equal(store.size, 2);
  assert.ok(store.get("s1"), "recently accessed s1 should be retained");
  assert.equal(store.get("s2"), undefined);
});

test("JobManager records session ids emitted by jobs", () => {
  const sessions = new SessionStore();
  const { manager } = createManager({ sessions });
  const job = manager.createJob({
    prompt: "session task",
    label: null,
    backend: "codex",
    model: "gpt-6.3-astra",
    reasoning_effort: "medium",
    workdir: null,
    worktree: null,
  });
  job.setSessionId("  sess-777  ");
  assert.equal(job.session_id, "sess-777");
  assert.deepEqual(sessions.get("sess-777"), {
    backend: "codex",
    model: "gpt-6.3-astra",
    reasoning_effort: "medium",
  });
});
