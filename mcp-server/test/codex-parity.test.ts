import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { findCodexExeInInstallLocations } from "../src/backends/codex.ts";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.ts";
import { defaultUserConfig, saveUserConfig } from "../src/user-config.ts";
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

let prompt = "";
try {
  prompt = fs.readFileSync(0, "utf8");
} catch {}
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
const sessionId = "sess-" + process.pid;
emit({ type: "session", id: sessionId });
const logFile = process.env.MOCK_LOG;
if (logFile) {
  fs.appendFileSync(
    logFile,
    JSON.stringify({ pid: process.pid, prompt, at: Date.now() }) + "\\n",
  );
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

const holdForRelease = (text) => {
  const release = process.env.MOCK_RELEASE;
  const tick = () => {
    if (release && fs.existsSync(release)) {
      finishWith(text);
      return;
    }
    setTimeout(tick, 25);
  };
  tick();
};

if (prompt.includes("[SLOW]")) {
  holdForRelease("slow done");
} else if (prompt.includes("[FAST_DELAY]")) {
  const ms = Number(process.env.MOCK_FAST_DELAY_MS || "350");
  setTimeout(() => finishWith("fast done"), ms);
} else if (process.env.MOCK_HOLD === "1") {
  holdForRelease("held done");
} else {
  finishWith("done:" + prompt.trim());
}
`;

interface MockEnvSetup {
  dir: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  releasePath: string;
  cleanup: () => void;
}

function makeMockEnv(extra: Record<string, string> = {}): MockEnvSetup {
  const dir = tmpDir("harnesses-parity-");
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
    dataDir,
    env,
    logPath,
    releasePath,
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

test("tools/list exposes CancelTask, WaitTasks.mode, CheckTasks.tail_events, titles, and annotations", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  try {
    const response = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    );
    assert.equal(response.error, undefined);
    const tools = (response.result as { tools: Array<Record<string, any>> })
      .tools;

    const cancelTool = tools.find((tool) => tool.name === "CancelTask");
    assert.ok(cancelTool, "missing CancelTask");
    assert.equal(
      cancelTool._meta?.ui?.resourceUri,
      "ui://harnesses-orchestrator/worker-card.html",
    );
    assert.equal(cancelTool.title, "Cancel task");
    assert.deepEqual(cancelTool.annotations, {
      title: "Cancel task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.match(
      cancelTool.description,
      /Cancel one or more queued or running worker jobs/,
    );
    const cancelProps = cancelTool.inputSchema.properties as Record<string, any>;
    assert.equal(cancelProps.job_id.type, "string");
    assert.equal(cancelProps.job_ids.type, "array");
    assert.equal(cancelProps.job_ids.items.type, "string");
    assert.equal(cancelProps.reason.type, "string");

    const waitTool = tools.find((tool) => tool.name === "WaitTasks");
    assert.ok(waitTool, "missing WaitTasks");
    assert.equal(waitTool.title, "Wait for tasks");
    assert.deepEqual(waitTool.annotations, {
      title: "Wait for tasks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const waitProps = waitTool.inputSchema.properties as Record<string, any>;
    assert.equal(waitProps.mode.type, "string");
    assert.deepEqual(waitProps.mode.enum, ["all", "any"]);
    assert.equal(waitProps.mode.default, "all");

    const statusTool = tools.find((tool) => tool.name === "CheckTasks");
    assert.ok(statusTool, "missing CheckTasks");
    assert.equal(statusTool.title, "Check task status");
    assert.deepEqual(statusTool.annotations, {
      title: "Check task status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const statusProps = statusTool.inputSchema.properties as Record<string, any>;
    assert.equal(statusProps.tail_events.type, "integer");
    assert.equal(statusProps.tail_events.minimum, 0);
    assert.equal(statusProps.tail_events.maximum, 50);

    // CancelTask is model-visible, not app-only.
    assert.ok(
      TOOL_DEFINITIONS.some(
        (definition) =>
          definition.name === "CancelTask" &&
          !(
            Array.isArray((definition._meta?.ui as { visibility?: unknown })?.visibility) &&
            ((definition._meta?.ui as { visibility?: unknown[] }).visibility ?? []).includes("app")
          ),
      ),
    );
  } finally {
    server.shutdown();
  }
});

test("CancelTask cancels a single job_id with default reason and handles finished/missing/invalid input", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 1,
    disableHistory: true,
  });
  try {
    const invalid = await callTool(server, 1, "CancelTask", {});
    assert.equal(invalid.isError, true);
    assert.equal(
      invalid.content[0].text,
      "Provide 'job_id' or a non-empty 'job_ids' array.",
    );

    const invalidBlank = await callTool(server, 2, "CancelTask", {
      job_id: "   ",
      job_ids: ["  "],
    });
    assert.equal(invalidBlank.isError, true);
    assert.equal(
      invalidBlank.content[0].text,
      "Provide 'job_id' or a non-empty 'job_ids' array.",
    );

    const started = await callTool(server, 3, "StartTask", {
      prompt: "quick task",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const doneId = started.structuredContent.job_id as string;
    const doneJob = server.manager.get(doneId);
    assert.ok(doneJob);
    await waitFor(() => doneJob.status === "done");

    const cancelFinished = await callTool(server, 4, "CancelTask", {
      job_id: doneId,
    });
    assert.equal(cancelFinished.isError, undefined);
    assert.equal(cancelFinished.structuredContent.action, "cancel");
    assert.equal(cancelFinished.structuredContent.cancelled_count, 0);
    assert.deepEqual(
      cancelFinished.structuredContent.results.map(
        ({ job_id, cancelled, status }: Record<string, unknown>) => ({
          job_id,
          cancelled,
          status,
        }),
      ),
      [{ job_id: doneId, cancelled: false, status: "done" }],
    );
    assert.match(cancelFinished.content[0].text, /already done/);

    const slowStart = await callTool(server, 5, "StartTask", {
      prompt: "[SLOW] single cancel",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const slowId = slowStart.structuredContent.job_id as string;
    const slowJob = server.manager.get(slowId);
    assert.ok(slowJob);
    await waitFor(
      () => slowJob.status === "running" && slowJob.session_id !== null,
    );
    await waitFor(() => server.manager.semaphore.active === 1);

    const queued = await callTool(server, 6, "SteerTask", {
      job_id: slowId,
      prompt: "queued follow-up should be cleared",
      mode: "followup",
    });
    assert.equal(queued.structuredContent.status, "queued_followup");
    assert.equal(slowJob.pendingFollowups.length, 1);

    const cancelSingle = await callTool(server, 7, "CancelTask", {
      job_id: slowId,
    });
    assert.equal(cancelSingle.isError, undefined);
    assert.equal(cancelSingle.structuredContent.action, "cancel");
    assert.equal(cancelSingle.structuredContent.cancelled_count, 1);
    assert.deepEqual(
      cancelSingle.structuredContent.results.map(
        ({ job_id, cancelled, status }: Record<string, unknown>) => ({
          job_id,
          cancelled,
          status,
        }),
      ),
      [{ job_id: slowId, cancelled: true, status: "cancelled" }],
    );
    assert.equal(slowJob.status, "cancelled");
    assert.equal(slowJob.error, "Cancelled by orchestrator.");
    assert.equal(slowJob.pendingFollowups.length, 0);
    assert.equal(slowJob.events.at(-1)?.title, "Cancelled");
    assert.equal(slowJob.events.at(-1)?.text, "Cancelled by orchestrator.");
    await server.manager.awaitJobSettled(slowId);
    await waitFor(() => server.manager.semaphore.active === 0);

    const missing = await callTool(server, 8, "CancelTask", {
      job_id: "missing-only",
    });
    assert.equal(missing.isError, undefined);
    assert.equal(missing.structuredContent.action, "cancel");
    assert.deepEqual(missing.structuredContent.results, []);
    assert.equal(missing.structuredContent.cancelled_count, 0);
    assert.deepEqual(missing.structuredContent.missing, ["missing-only"]);
    assert.match(missing.content[0].text, /Missing job ids: missing-only/);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("CancelTask accepts multiple job_ids, dedupes them, trims/clips reason, clears follow-ups, and releases pool slots", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 1,
    disableHistory: true,
  });
  try {
    const runningStart = await callTool(server, 1, "StartTask", {
      prompt: "[SLOW] running job",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const runningId = runningStart.structuredContent.job_id as string;
    const runningJob = server.manager.get(runningId);
    assert.ok(runningJob);
    await waitFor(
      () => runningJob.status === "running" && runningJob.session_id !== null,
    );
    await waitFor(() => server.manager.semaphore.active === 1);

    const steered = await callTool(server, 2, "SteerTask", {
      job_id: runningId,
      prompt: "queued follow-up must be dropped",
      mode: "followup",
    });
    assert.equal(steered.structuredContent.status, "queued_followup");
    assert.equal(runningJob.pendingFollowups.length, 1);

    const queuedStart = await callTool(server, 3, "StartTask", {
      prompt: "queued behind the only slot",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const queuedId = queuedStart.structuredContent.job_id as string;
    const queuedJob = server.manager.get(queuedId);
    assert.ok(queuedJob);
    assert.equal(queuedJob.status, "queued");
    await waitFor(() => server.manager.semaphore.pending === 1);

    const longReason = `  ${"r".repeat(240)}  `;
    const cancelled = await callTool(server, 4, "CancelTask", {
      job_id: `  ${runningId}  `,
      job_ids: [queuedId, runningId, queuedId],
      reason: longReason,
    });
    assert.equal(cancelled.isError, undefined);
    const payload = cancelled.structuredContent;
    assert.equal(payload.cancelled_count, 2);
    assert.equal(payload.missing, undefined);
    assert.deepEqual(
      payload.results.map((entry: any) => entry.job_id),
      [runningId, queuedId],
    );
    assert.deepEqual(
      payload.results.map(
        ({ job_id, cancelled, status }: Record<string, unknown>) => ({
          job_id,
          cancelled,
          status,
        }),
      ),
      [
        { job_id: runningId, cancelled: true, status: "cancelled" },
        { job_id: queuedId, cancelled: true, status: "cancelled" },
      ],
    );
    assert.equal(runningJob.status, "cancelled");
    assert.equal(queuedJob.status, "cancelled");
    assert.equal(runningJob.error, "r".repeat(200));
    assert.equal(queuedJob.error, "r".repeat(200));
    assert.equal(runningJob.pendingFollowups.length, 0);
    assert.equal(queuedJob.pendingFollowups.length, 0);

    await server.manager.awaitJobSettled(runningId);
    await waitFor(
      () =>
        server.manager.semaphore.active === 0 &&
        server.manager.semaphore.pending === 0,
    );
    // The queued job was cancelled before acquiring a slot or spawning a process.
    await delay(150);
    assert.equal(readLog(mock.logPath).length, 1);

    // Pool slot is immediately reusable after cancellation.
    const nextStart = await callTool(server, 5, "StartTask", {
      prompt: "after cancel",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const nextJob = server.manager.get(nextStart.structuredContent.job_id);
    assert.ok(nextJob);
    await waitFor(() => nextJob.status === "done");

    const mixed = await callTool(server, 6, "CancelTask", {
      job_ids: [runningId, "not-found"],
      reason: "  already stopped  ",
    });
    assert.equal(mixed.isError, undefined);
    assert.equal(mixed.structuredContent.action, "cancel");
    assert.equal(mixed.structuredContent.cancelled_count, 0);
    assert.deepEqual(mixed.structuredContent.missing, ["not-found"]);
    assert.deepEqual(
      mixed.structuredContent.results.map(
        ({ job_id, cancelled, status }: Record<string, unknown>) => ({
          job_id,
          cancelled,
          status,
        }),
      ),
      [{ job_id: runningId, cancelled: false, status: "cancelled" }],
    );
    assert.equal(runningJob.error, "r".repeat(200));
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("WaitTasks(mode='any') returns when the fast job finishes while the slow job keeps running, and returns immediately for already-terminal jobs", async () => {
  const mock = makeMockEnv({ MOCK_FAST_DELAY_MS: "400" });
  const server = new OrchestratorServer({
    env: mock.env,
    maxWorkers: 3,
    disableHistory: true,
  });
  try {
    const slowStart = await callTool(server, 1, "StartTask", {
      prompt: "[SLOW] background task",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const fastStart = await callTool(server, 2, "StartTask", {
      prompt: "[FAST_DELAY] quick task",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: mock.dir,
    });
    const slowId = slowStart.structuredContent.job_id as string;
    const fastId = fastStart.structuredContent.job_id as string;
    const slowJob = server.manager.get(slowId);
    const fastJob = server.manager.get(fastId);
    assert.ok(slowJob);
    assert.ok(fastJob);
    await waitFor(
      () => slowJob.status === "running" && fastJob.status === "running",
    );

    const started = Date.now();
    const waited = await callTool(server, 3, "WaitTasks", {
      job_ids: [slowId, fastId],
      timeout_seconds: 30,
      mode: "any",
    });
    const elapsed = Date.now() - started;
    assert.equal(waited.isError, undefined);
    assert.ok(elapsed < 5000, `expected early return, elapsed ${elapsed}ms`);

    const payload = waited.structuredContent;
    assert.equal(payload.mode, "any");
    assert.equal(payload.timed_out, false);
    assert.equal(payload.cancelled, undefined);
    assert.equal(fastJob.status, "done");
    assert.ok(payload.completed_ids.includes(fastId));
    assert.ok(!payload.completed_ids.includes(slowId));
    assert.deepEqual(payload.active_ids, [slowId]);
    assert.equal(payload.jobs.length, 2);
    const summaryById = new Map<string, any>(
      payload.jobs.map((summary: any) => [summary.job_id, summary]),
    );
    assert.equal(summaryById.get(fastId)?.status, "done");
    assert.equal(summaryById.get(slowId)?.status, "running");

    const text = waited.content[0].text as string;
    assert.ok(text.includes("fast done"));
    assert.ok(text.includes(slowId));
    assert.ok(text.includes("still active"));

    // Slow job continues undisturbed in the background.
    await delay(150);
    assert.equal(slowJob.status, "running");
    assert.equal(slowJob.final_output, null);

    // Passing an already-terminal job returns immediately without waiting for slow.
    const startedImmediate = Date.now();
    const immediate = await callTool(server, 4, "WaitTasks", {
      job_ids: [slowId, fastId],
      timeout_seconds: 30,
      mode: "any",
    });
    const immediateElapsed = Date.now() - startedImmediate;
    assert.ok(immediateElapsed < 1000, `expected immediate return, got ${immediateElapsed}ms`);
    assert.equal(immediate.structuredContent.mode, "any");
    assert.equal(immediate.structuredContent.timed_out, false);
    assert.ok(immediate.structuredContent.completed_ids.includes(fastId));
    assert.ok(immediate.structuredContent.active_ids.includes(slowId));
    assert.ok(immediate.content[0].text.includes("fast done"));
    assert.equal(slowJob.status, "running");

    fs.writeFileSync(mock.releasePath, "go", "utf8");
    await waitFor(() => slowJob.status === "done");
    assert.equal(slowJob.final_output, "slow done");
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("Codex AppX discovery skips higher-version runtime packages that do not contain codex.exe", () => {
  const root = tmpDir("harnesses-codex-appx-");
  try {
    const runtimeDir = path.join(
      root,
      "OpenAI.CodexPrimaryRuntime.v26-1218-836-0",
    );
    const codexDir = path.join(root, "OpenAI.Codex");
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(path.join(codexDir, "app", "resources"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(runtimeDir, "runtime.dat"), "stub", "utf8");
    const codexExe = path.join(codexDir, "app", "resources", "codex.exe");
    fs.writeFileSync(codexExe, "stub", "utf8");

    assert.equal(
      findCodexExeInInstallLocations([runtimeDir, codexDir]),
      codexExe,
    );

    // Also supports the direct <install>/codex.exe layout and skips missing dirs.
    const directDir = path.join(root, "direct");
    fs.mkdirSync(directDir, { recursive: true });
    const directExe = path.join(directDir, "codex.exe");
    fs.writeFileSync(directExe, "stub", "utf8");
    assert.equal(
      findCodexExeInInstallLocations([
        path.join(root, "missing"),
        runtimeDir,
        directDir,
      ]),
      directExe,
    );
    assert.equal(findCodexExeInInstallLocations([runtimeDir]), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CheckTasks(tail_events) returns bounded redacted recent events while omitting it preserves summaries", async () => {
  const dir = tmpDir("harnesses-parity-status-");
  const secret = ["very", "secret", "token", "value"].join("-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const config = defaultUserConfig(env);
  config.harnesses.pi = {
    ...config.harnesses.pi!,
    env: { API_TOKEN: secret },
  };
  saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });

  let now = 10_000;
  const manager = new JobManager({ now: () => now, env, maxWorkers: 2 });
  const server = new OrchestratorServer({
    env,
    manager,
    disableHistory: true,
  });
  try {
    const job = manager.createJob({
      prompt: "inspect my progress",
      label: "status-job",
      backend: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
    });
    now += 100;
    job.addEvent("thinking", "Thinking", `thinking about ${secret}`);
    now += 100;
    job.addEvent("tool_call", "Tool call", `run with ${secret}`);
    now += 100;
    job.addEvent(
      "tool_result",
      `Result ${secret}`,
      `prefix ${secret} ${"x".repeat(600)}`,
    );
    now += 100;
    job.addEvent("error", "Error", `failed with ${secret}`);
    now += 100;
    job.addEvent("message", "Message", `final answer uses ${secret}`);

    // Omitting tail_events keeps the exact JobSummary response shape.
    const plain = await callTool(server, 1, "CheckTasks", {
      job_ids: [job.job_id],
    });
    assert.equal(plain.isError, undefined);
    const plainJob = plain.structuredContent.jobs[0];
    assert.equal("recent_events" in plainJob, false);
    assert.deepEqual(
      Object.keys(plainJob).sort(),
      Object.keys(job.summary()).sort(),
    );
    const zero = await callTool(server, 2, "CheckTasks", {
      job_ids: [job.job_id],
      tail_events: 0,
    });
    assert.equal("recent_events" in zero.structuredContent.jobs[0], false);
    assert.deepEqual(
      Object.keys(zero.structuredContent.jobs[0]).sort(),
      Object.keys(job.summary()).sort(),
    );

    const tailed = await callTool(server, 3, "CheckTasks", {
      job_ids: [job.job_id],
      tail_events: 3,
    });
    assert.equal(tailed.isError, undefined);
    const tailedJob = tailed.structuredContent.jobs[0];
    assert.equal(tailedJob.job_id, job.job_id);
    const recent = tailedJob.recent_events as Array<Record<string, any>>;
    assert.equal(recent.length, 3);
    const lastThree = job.events.slice(-3);
    assert.deepEqual(
      recent.map((event) => event.seq),
      lastThree.map((event) => event.seq),
    );
    assert.deepEqual(
      recent.map((event) => event.kind),
      ["tool_result", "error", "message"],
    );
    for (const event of recent) {
      assert.deepEqual(
        Object.keys(event).sort(),
        ["kind", "seq", "text", "title", "ts_ms"],
      );
      assert.ok(event.text.length <= 400);
      assert.equal(String(event.text).includes(secret), false);
      assert.equal(String(event.title).includes(secret), false);
    }
    assert.ok(recent[0]?.text.endsWith("…"));
    assert.equal(recent[0]?.text.length, 400);
    assert.ok(recent[0]?.text.includes("[REDACTED]"));
    assert.ok(recent[1]?.text.includes("[REDACTED]"));
    assert.ok(recent[2]?.text.includes("[REDACTED]"));
    const serialized = JSON.stringify(tailed);
    assert.equal(serialized.includes(secret), false);
    assert.ok(serialized.includes("[REDACTED]"));

    // No job_ids also supports tail_events.
    const allJobs = await callTool(server, 4, "CheckTasks", {
      tail_events: 2,
    });
    assert.equal(allJobs.structuredContent.jobs.length, 1);
    assert.equal(
      allJobs.structuredContent.jobs[0].recent_events.length,
      2,
    );
    assert.equal(JSON.stringify(allJobs).includes(secret), false);

    // tail_events is clamped to at most 50.
    const noisy = manager.createJob({
      prompt: "many events",
      label: "noisy",
      backend: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
    });
    for (let index = 0; index < 60; index += 1) {
      noisy.addEvent("tool_call", `call-${index}`, `payload ${index}`);
    }
    const clamped = await callTool(server, 5, "CheckTasks", {
      job_ids: [noisy.job_id],
      tail_events: 999,
    });
    const clampedEvents = clamped.structuredContent.jobs[0]
      .recent_events as Array<Record<string, any>>;
    assert.equal(clampedEvents.length, 50);
    assert.equal(clampedEvents.at(-1)?.title, "call-59");
    assert.equal(clampedEvents[0]?.title, "call-10");

    // Missing ids still reported alongside tail events.
    const missing = await callTool(server, 6, "CheckTasks", {
      job_ids: [job.job_id, "nope"],
      tail_events: 1,
    });
    assert.deepEqual(missing.structuredContent.missing, ["nope"]);
    assert.equal(
      missing.structuredContent.jobs[0].recent_events.length,
      1,
    );
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
