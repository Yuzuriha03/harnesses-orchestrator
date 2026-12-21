import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 5000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function asSingle(
  response: JsonRpcResponse | JsonRpcResponse[] | null,
): JsonRpcResponse {
  assert.ok(response, "expected a response");
  assert.ok(!Array.isArray(response), "expected a single response");
  return response;
}

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = asSingle(
    await server.handleMessage({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

const MOCK_PI_SCRIPT = `
import fs from "node:fs";

const args = process.argv.slice(2);
const sessionIdx = args.indexOf("--session");
const resume = sessionIdx !== -1;
const argSession = resume ? args[sessionIdx + 1] : null;
let prompt = "";
try {
  prompt = fs.readFileSync(0, "utf8");
} catch {}
const sessionId = argSession || process.env.MOCK_SESSION || ("mock-" + process.pid);
const logFile = process.env.MOCK_LOG;
if (logFile) {
  fs.appendFileSync(
    logFile,
    JSON.stringify({
      pid: process.pid,
      args,
      cwd: process.cwd(),
      prompt,
      sessionId,
      at: Date.now(),
    }) + "\\n",
  );
}
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
if (process.env.MOCK_NO_SESSION !== "1") {
  emit({ type: "session", id: sessionId });
}
const finishWith = (text) => {
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
    },
  });
  setTimeout(() => process.exit(0), 10);
};

if (resume) {
  finishWith(
    process.env.MOCK_RESUME_TEXT || ("resumed:" + argSession + ":" + prompt.trim()),
  );
} else if (process.env.MOCK_HOLD === "1") {
  const release = process.env.MOCK_RELEASE;
  const tick = () => {
    if (release && fs.existsSync(release)) {
      finishWith(process.env.MOCK_TURN1_TEXT || ("turn1:" + prompt.trim()));
      return;
    }
    setTimeout(tick, 25);
  };
  tick();
} else {
  finishWith(process.env.MOCK_TURN1_TEXT || ("done:" + prompt.trim()));
}
`;

interface MockEnvSetup {
  dir: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  releasePath: string;
  cliPath: string;
  cleanup: () => void;
}

function makeMockEnv(extra: Record<string, string> = {}): MockEnvSetup {
  const dir = tmpDir("harnesses-steer-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const cliPath = path.join(dir, "mock-pi.mjs");
  fs.writeFileSync(cliPath, MOCK_PI_SCRIPT, "utf8");
  const logPath = path.join(dir, "invocations.jsonl");
  const releasePath = path.join(dir, "release.flag");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: cliPath,
    MOCK_LOG: logPath,
    MOCK_RELEASE: releasePath,
    ...extra,
  };
  return {
    dir,
    env,
    logPath,
    releasePath,
    cliPath,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures
      }
    },
  };
}

function readLog(logPath: string): Array<Record<string, any>> {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

test("SteerTask(mode=followup) queues on a running job and auto-resumes the same session", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_SESSION: "sess-steer-followup",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 2,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "turn one work",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    assert.notEqual(started.isError, true);
    const jobId = started.structuredContent.job_id as string;
    const original = server.manager.get(jobId);
    assert.ok(original);

    await waitFor(
      () =>
        original.status === "running" &&
        original.session_id === "sess-steer-followup",
    );

    const steered = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "turn two instruction",
      mode: "followup",
      reasoning_effort: "low",
      label: "steered-followup",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "queued_followup");
    assert.equal(payload.mode, "followup");
    assert.equal(payload.job_id, jobId);
    assert.equal(payload.queued_count, 1);
    assert.equal(payload.job.pending_followups, 1);
    assert.equal(original.pendingFollowups.length, 1);
    assert.ok(
      original.events.some(
        (event) =>
          event.kind === "status" && event.title === "Follow-up queued",
      ),
    );

    fs.writeFileSync(mock.releasePath, "go", "utf8");

    await waitFor(() => original.status === "done");
    await waitFor(() => original.steered_to_job_id !== null);
    const nextId = original.steered_to_job_id as string;
    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.steered_from_job_id, jobId);
    await waitFor(() => nextJob.status === "done");

    assert.equal(nextJob.session_id, "sess-steer-followup");
    assert.equal(nextJob.final_output, "resumed:sess-steer-followup:turn two instruction");
    assert.equal(nextJob.label, "steered-followup");
    assert.equal(nextJob.reasoning_effort, "low");
    assert.equal(nextJob.summary().steered_from_job_id, jobId);
    assert.equal(original.summary().steered_to_job_id, nextId);
    assert.equal(original.summary().pending_followups, 0);
    assert.ok(
      original.events.some(
        (event) =>
          event.kind === "status" &&
          event.title === "Follow-up started" &&
          event.text.includes(nextId),
      ),
    );

    const log = readLog(mock.logPath);
    assert.equal(log.length, 2);
    assert.ok(!log[0]?.args.includes("--session"));
    assert.ok(log[1]?.args.includes("--session"));
    assert.equal(log[1]?.sessionId, "sess-steer-followup");
    assert.equal(log[1]?.prompt, "turn two instruction");
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("SteerTask(mode=interrupt) terminates a running job, waits for exit, and resumes the same session", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_SESSION: "sess-steer-interrupt",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 2,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "long original turn",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const original = server.manager.get(jobId);
    assert.ok(original);
    await waitFor(
      () =>
        original.status === "running" &&
        original.session_id === "sess-steer-interrupt",
    );
    const oldChild = original.child;
    assert.ok(oldChild);

    const steered = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "redirect the work immediately",
      mode: "interrupt",
      label: "steered-interrupt",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "started");
    assert.equal(payload.mode, "interrupt");
    assert.equal(payload.interrupted_job_id, jobId);
    const nextId = payload.job_id as string;
    assert.deepEqual(payload.job_ids, [nextId]);

    assert.equal(original.status, "cancelled");
    assert.equal(original.error, "Interrupted for steering.");
    assert.ok(
      original.events.some(
        (event) =>
          event.kind === "status" &&
          event.title === "Cancelled" &&
          event.text === "Interrupted for steering.",
      ),
    );
    assert.ok(
      oldChild.exitCode !== null || oldChild.signalCode !== null,
      "old child should have exited before steering returned",
    );
    assert.equal(original.steered_to_job_id, nextId);

    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.steered_from_job_id, jobId);
    await waitFor(() => nextJob.status === "done");
    assert.equal(nextJob.session_id, "sess-steer-interrupt");
    assert.equal(
      nextJob.final_output,
      "resumed:sess-steer-interrupt:redirect the work immediately",
    );

    const log = readLog(mock.logPath);
    assert.equal(log.length, 2);
    assert.equal(log[1]?.sessionId, "sess-steer-interrupt");
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("SteerTask(mode=interrupt) refuses to kill a running job without a session_id", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_NO_SESSION: "1",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 2,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "starting without session yet",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const original = server.manager.get(jobId);
    assert.ok(original);
    await waitFor(() => original.status === "running");
    assert.equal(original.session_id, null);

    const steered = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "too early to interrupt",
      mode: "interrupt",
    });
    assert.equal(steered.isError, true);
    assert.match(steered.content[0].text, /has not reported a session_id yet/);
    assert.equal(original.status, "running");
    assert.equal(server.manager.size, 1);
    assert.equal(server.manager.listSummaries().length, 1);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("SteerTask(mode=interrupt) on a queued job cancels it and starts a combined-prompt job", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_SESSION: "sess-queued-steer",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 1,
    disableHistory: true,
  });
  try {
    const blocker = await callTool(server, 1, "StartTask", {
      prompt: "occupy the only worker",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const blockerJob = server.manager.get(
      blocker.structuredContent.job_id as string,
    );
    assert.ok(blockerJob);
    await waitFor(() => blockerJob.status === "running");

    const queuedStart = await callTool(server, 2, "StartTask", {
      prompt: "original queued task",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
      reasoning_effort: "low",
      label: "queued-task",
    });
    const queuedId = queuedStart.structuredContent.job_id as string;
    const queuedJob = server.manager.get(queuedId);
    assert.ok(queuedJob);
    assert.equal(queuedJob.status, "queued");

    const steered = await callTool(server, 3, "SteerTask", {
      job_id: queuedId,
      prompt: "updated steering policy",
      mode: "interrupt",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "started");
    assert.equal(payload.mode, "interrupt");
    assert.equal(payload.interrupted_job_id, queuedId);
    const nextId = payload.job_id as string;
    assert.deepEqual(payload.job_ids, [nextId]);

    assert.equal(queuedJob.status, "cancelled");
    assert.equal(queuedJob.error, "Interrupted for steering.");
    assert.equal(queuedJob.steered_to_job_id, nextId);

    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.steered_from_job_id, queuedId);
    assert.equal(
      nextJob.prompt,
      "original queued task\n\n[Updated Steering Instruction]\nupdated steering policy",
    );
    assert.equal(nextJob.harness_id, queuedJob.harness_id);
    assert.equal(nextJob.model, queuedJob.model);
    assert.equal(nextJob.workdir, queuedJob.workdir);
    assert.equal(nextJob.reasoning_effort, "low");

    fs.writeFileSync(mock.releasePath, "go", "utf8");
    await waitFor(() => blockerJob.status === "done");
    await waitFor(() => nextJob.status === "done");
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("SteerTask on a finished job immediately resumes the session in background", async () => {
  const mock = makeMockEnv({});
  const manager = new JobManager({ env: mock.env, maxWorkers: 2 });
  const server = new OrchestratorServer({
    env: mock.env,
    manager,
    disableHistory: true,
  });
  try {
    const finished = manager.createJob({
      prompt: "finished prompt",
      label: "finished",
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      originSandbox: "read-only",
      reasoning_effort: "high",
      workdir: mock.dir,
      worktree: null,
    });
    finished.status = "done";
    finished.session_id = "sess-finished";
    finished.finished_at_ms = Date.now();
    finished.final_output = "first turn done";

    const steered = await callTool(server, 1, "SteerTask", {
      job_id: finished.job_id,
      prompt: "continue after finish",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "started");
    assert.equal(payload.mode, "followup");
    assert.equal(payload.parent_job_id, finished.job_id);
    const nextId = payload.job_id as string;
    assert.deepEqual(payload.job_ids, [nextId]);
    assert.equal(finished.steered_to_job_id, nextId);

    const nextJob = manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.steered_from_job_id, finished.job_id);
    await waitFor(() => nextJob.status === "done");
    assert.equal(nextJob.session_id, "sess-finished");
    assert.equal(
      nextJob.final_output,
      "resumed:sess-finished:continue after finish",
    );

    const log = readLog(mock.logPath);
    assert.equal(log.length, 1);
    assert.equal(log[0]?.sessionId, "sess-finished");
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("explicit cancel and shutdown clear queued follow-ups without spawning orphan jobs", async () => {
  // Explicit user cancel clears pending follow-ups.
  {
    const mock = makeMockEnv({ MOCK_HOLD: "1", MOCK_SESSION: "sess-cancel" });
    const server = new OrchestratorServer({
      env: mock.env,
      maxWorkers: 2,
      disableHistory: true,
    });
    try {
      const started = await callTool(server, 1, "StartTask", {
        prompt: "cancel me",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: mock.dir,
      });
      const jobId = started.structuredContent.job_id as string;
      const job = server.manager.get(jobId);
      assert.ok(job);
      await waitFor(
        () => job.status === "running" && job.session_id === "sess-cancel",
      );

      const steered = await callTool(server, 2, "SteerTask", {
        job_id: jobId,
        prompt: "queued follow-up should be dropped",
      });
      assert.notEqual(steered.isError, true);
      assert.equal(job.pendingFollowups.length, 1);

      const cancelled = await callTool(server, 3, "app_cancel_job", {
        job_id: jobId,
      });
      assert.equal(cancelled.structuredContent.cancelled, true);
      assert.equal(job.status, "cancelled");
      assert.equal(job.pendingFollowups.length, 0);
      assert.equal(job.steered_to_job_id, null);

      await delay(250);
      assert.equal(server.manager.size, 1);
      assert.equal(readLog(mock.logPath).length, 1);
    } finally {
      await server.shutdownAndWait(2500);
      mock.cleanup();
    }
  }

  // Shutdown clears pending follow-ups on all jobs.
  {
    const mock = makeMockEnv({ MOCK_HOLD: "1", MOCK_SESSION: "sess-shutdown" });
    const server = new OrchestratorServer({
      env: mock.env,
      maxWorkers: 2,
      disableHistory: true,
    });
    try {
      const started = await callTool(server, 1, "StartTask", {
        prompt: "shutdown me",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: mock.dir,
      });
      const jobId = started.structuredContent.job_id as string;
      const job = server.manager.get(jobId);
      assert.ok(job);
      await waitFor(
        () => job.status === "running" && job.session_id === "sess-shutdown",
      );
      const steered = await callTool(server, 2, "SteerTask", {
        job_id: jobId,
        prompt: "queued follow-up should not spawn on shutdown",
      });
      assert.notEqual(steered.isError, true);
      assert.equal(job.pendingFollowups.length, 1);

      server.shutdown();
      assert.equal(job.pendingFollowups.length, 0);
      await delay(250);
      assert.equal(server.manager.size, 1);
      assert.equal(job.steered_to_job_id, null);
      assert.equal(readLog(mock.logPath).length, 1);
    } finally {
      await server.shutdownAndWait(2500);
      mock.cleanup();
    }
  }
});

test("app_steer_job is app-only, works via RPC, and preserves worktree paths across resumes", async () => {
  const toolNames = TOOL_DEFINITIONS.map((tool) => tool.name);
  assert.ok(toolNames.includes("SteerTask"));
  assert.ok(toolNames.includes("app_steer_job"));
  const workerSteer = TOOL_DEFINITIONS.find((tool) => tool.name === "SteerTask");
  const appSteer = TOOL_DEFINITIONS.find((tool) => tool.name === "app_steer_job");
  assert.ok(workerSteer);
  assert.ok(appSteer);
  assert.equal(
    (workerSteer._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri,
    "ui://harnesses-orchestrator/worker-card.html",
  );
  assert.equal(
    (workerSteer._meta?.ui as { visibility?: unknown } | undefined)?.visibility,
    undefined,
  );
  const appMeta = appSteer._meta as Record<string, any>;
  assert.deepEqual(appMeta.ui.visibility, ["app"]);
  const steerSchema = appSteer.inputSchema as Record<string, any>;
  assert.deepEqual(steerSchema.required, ["job_id"]);
  assert.deepEqual(steerSchema.properties.mode.enum, [
    "followup",
    "steer",
    "interrupt",
    "clear_queue",
    "edit_followup",
    "remove_followup",
    "replace_queue",
  ]);
  assert.equal(steerSchema.properties.mode.default, "followup");

  const mock = makeMockEnv({
    MOCK_RESUME_TEXT: "resumed in preserved worktree",
  });
  const worktreeDir = path.join(mock.dir, "isolated-worktree");
  fs.mkdirSync(worktreeDir, { recursive: true });
  const manager = new JobManager({ env: mock.env, maxWorkers: 2 });
  const server = new OrchestratorServer({
    env: mock.env,
    manager,
    disableHistory: true,
  });
  try {
    const finished = manager.createJob({
      prompt: "worktree task",
      label: "worktree-job",
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      originSandbox: "read-only",
      reasoning_effort: "high",
      workdir: mock.dir,
      worktree: path.resolve(worktreeDir),
    });
    finished.status = "done";
    finished.session_id = "sess-worktree";
    finished.finished_at_ms = Date.now();

    const response = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "app_steer_job",
        arguments: {
          job_id: finished.job_id,
          prompt: "keep working in the worktree",
          mode: "followup",
        },
      },
    });
    const rpcResponse = asSingle(response);
    assert.equal(rpcResponse.error, undefined);
    const result = rpcResponse.result as Record<string, any>;
    assert.notEqual(result.isError, true);
    const nextId = result.structuredContent.job_id as string;
    const nextJob = manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.worktree, path.resolve(worktreeDir));
    assert.equal(nextJob.workdir, path.resolve(worktreeDir));
    assert.equal(nextJob.steered_from_job_id, finished.job_id);
    assert.equal(finished.steered_to_job_id, nextId);
    await waitFor(() => nextJob.status === "done");
    assert.equal(nextJob.final_output, "resumed in preserved worktree");
    assert.equal(nextJob.worktree, path.resolve(worktreeDir));

    const log = readLog(mock.logPath);
    assert.equal(log.length, 1);
    assert.equal(log[0]?.cwd, path.resolve(worktreeDir));
    assert.equal(log[0]?.sessionId, "sess-worktree");

    const emptyPrompt = await callTool(server, 2, "app_steer_job", {
      job_id: finished.job_id,
      prompt: "   ",
    });
    assert.equal(emptyPrompt.isError, true);
    assert.equal(emptyPrompt.content[0].text, "'prompt' is required.");

    const missing = await callTool(server, 3, "SteerTask", {
      job_id: "missing-job",
      prompt: "hello",
    });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /Job not found: missing-job/);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("concurrent interrupt steering calls spawn at most one resumed job", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_SESSION: "sess-concurrent-steer",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 2,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "concurrent steer target",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const original = server.manager.get(jobId);
    assert.ok(original);
    await waitFor(
      () =>
        original.status === "running" &&
        original.session_id === "sess-concurrent-steer",
    );

    const [first, second] = await Promise.all([
      callTool(server, 2, "SteerTask", {
        job_id: jobId,
        prompt: "first interrupt instruction",
        mode: "interrupt",
      }),
      callTool(server, 3, "SteerTask", {
        job_id: jobId,
        prompt: "second interrupt instruction",
        mode: "interrupt",
      }),
    ]);
    const results = [first, second];
    const successes = results.filter((result) => result.isError !== true);
    const errors = results.filter((result) => result.isError === true);
    assert.equal(successes.length, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0]?.content[0].text, /already being steered/);

    const nextId = successes[0]?.structuredContent.job_id as string;
    assert.ok(nextId);
    const ids = server.manager
      .listSummaries()
      .map((summary) => summary.job_id)
      .sort();
    assert.deepEqual(ids, [jobId, nextId].sort());

    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    await waitFor(() => nextJob.status === "done");
    await delay(100);
    assert.equal(server.manager.size, 2);
    assert.equal(original.steered_to_job_id, nextId);
    assert.equal(readLog(mock.logPath).length, 2);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("shutdown while interrupt steering awaits settlement does not spawn a resumed job", async () => {
  const mock = makeMockEnv({
    MOCK_HOLD: "1",
    MOCK_SESSION: "sess-shutdown-steer",
  });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 2,
    disableHistory: true,
  });
  let releaseGate: (() => void) | undefined;
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "shutdown during steer",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(
      () =>
        job.status === "running" && job.session_id === "sess-shutdown-steer",
    );

    const originalAwait = server.manager.awaitJobSettled.bind(server.manager);
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    server.manager.awaitJobSettled = async (
      targetId: string,
      timeoutMs?: number,
    ): Promise<boolean> => {
      await gate;
      return originalAwait(targetId, timeoutMs);
    };

    const steerPromise = callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "should not spawn after shutdown",
      mode: "interrupt",
    });
    await waitFor(() => job.status === "cancelled");
    await delay(20);

    assert.equal(server.manager.isShuttingDown(), false);
    server.shutdown();
    assert.equal(server.manager.isShuttingDown(), true);
    releaseGate?.();

    const result = await steerPromise;
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, "Server is shutting down.");
    await delay(100);
    assert.equal(server.manager.size, 1);
    assert.equal(job.steered_to_job_id, null);
    assert.equal(readLog(mock.logPath).length, 1);
  } finally {
    releaseGate?.();
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("interrupt steering refuses to overlap when awaitJobSettled times out", async () => {
  const mock = makeMockEnv({});
  const manager = new JobManager({ env: mock.env, maxWorkers: 2 });
  const server = new OrchestratorServer({
    env: mock.env,
    manager,
    disableHistory: true,
  });
  try {
    const job = manager.createJob({
      prompt: "unresponsive running job",
      label: "unresponsive",
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      originSandbox: "read-only",
      reasoning_effort: "high",
      workdir: mock.dir,
      worktree: null,
    });
    job.status = "running";
    job.session_id = "sess-unresponsive";

    const fakeChild = new EventEmitter() as any;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.pid = undefined;
    fakeChild.kill = () => {};
    job.child = fakeChild;

    const originalAwait = manager.awaitJobSettled.bind(manager);
    manager.awaitJobSettled = (
      targetId: string,
      timeoutMs?: number,
    ): Promise<boolean> => originalAwait(targetId, timeoutMs ?? 80);

    const result = await callTool(server, 1, "SteerTask", {
      job_id: job.job_id,
      prompt: "must not overlap old process",
      mode: "interrupt",
    });
    assert.equal(result.isError, true);
    assert.match(
      result.content[0].text,
      /did not exit cleanly in time; refusing to resume/,
    );
    assert.equal(manager.size, 1);
    assert.equal(job.steered_to_job_id, null);
    assert.equal(readLog(mock.logPath).length, 0);
    job.child = null;
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});
