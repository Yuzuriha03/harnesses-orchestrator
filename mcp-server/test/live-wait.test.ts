import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LiveSignalStore } from "../src/live-signals.ts";
import { OrchestratorServer } from "../src/server.ts";
import { getToolDefinition } from "../src/tool-definitions.ts";
import type { JsonRpcResponse } from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAIT_SCRIPT = path.resolve(__dirname, "..", "dist", "wait.mjs");

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function asSingle(
  response: JsonRpcResponse | JsonRpcResponse[] | null,
): JsonRpcResponse {
  assert.ok(response);
  assert.ok(!Array.isArray(response));
  return response;
}

function runWaitCli(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [WAIT_SCRIPT, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

test("LiveSignalStore writes redacted job states and rejects unsafe job IDs", () => {
  const dir = tmpDir("harnesses-live-sig-");
  try {
    const secret = "sk-live-super-secret-value-99999";
    const store = new LiveSignalStore({
      dir,
      redactSecrets: () => [secret],
    });
    assert.equal(store.signalPath("../escape"), null);
    assert.equal(store.signalPath("a"), null);

    store.writeJob({
      job_id: "job123456789",
      status: "running",
      agent_name: "Bug Pattern Auditor",
      label: "Audit",
      backend: "codex",
      model: "gpt-6.3-astra",
      session_id: "sess-1",
      worktree: null,
      started_at_ms: 1000,
      finished_at_ms: null,
      last_activity: `Using token ${secret}`,
      error: `Failed with ${secret}: ${"x".repeat(2000)}`,
      summary: () => ({ elapsed_seconds: 12.5 }),
    });

    const p = store.signalPath("job123456789");
    assert.ok(p && fs.existsSync(p));
    const raw = fs.readFileSync(p, "utf8");
    assert.equal(raw.includes(secret), false, "signal file must redact secrets");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(parsed.status, "running");
    assert.equal(parsed.terminal, false);
    assert.equal(parsed.agent_name, "Bug Pattern Auditor");
    assert.equal(parsed.error, `Failed with [REDACTED]: ${"x".repeat(2000)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wait.mjs exits immediately on terminal jobs and wakes immediately on completion (all and any modes)", async () => {
  assert.ok(
    fs.existsSync(WAIT_SCRIPT),
    `Expected built wait script at ${WAIT_SCRIPT}`,
  );
  const dir = tmpDir("harnesses-wait-cli-");
  try {
    const store = new LiveSignalStore({ dir });
    const makeJob = (
      id: string,
      status: "running" | "done" | "error",
    ) => ({
      job_id: id,
      status,
      agent_name: `Worker ${id}`,
      label: null,
      backend: "pi",
      model: "pi-default",
      session_id: `sess-${id}`,
      worktree: null,
      started_at_ms: Date.now() - 1000,
      finished_at_ms: status === "running" ? null : Date.now(),
      last_activity: status === "done" ? "Completed in 1.0s." : "Running",
      error: status === "error" ? "boom" : null,
      summary: () => ({ elapsed_seconds: 1 }),
    });

    // 1. Already terminal -> exits immediately
    store.writeJob(makeJob("done0001", "done"));
    const immediate = await runWaitCli(["--dir", dir, "--mode", "all", "done0001"]);
    assert.equal(immediate.code, 0, immediate.stderr);
    assert.match(immediate.stdout, /done0001.*\[done\]/);

    // 2. Transitions from running -> done -> wakes quickly in mode=all
    store.writeJob(makeJob("live0001", "running"));
    store.writeJob(makeJob("live0002", "running"));
    const waitAll = runWaitCli([
      "--dir",
      dir,
      "--mode",
      "all",
      "live0001",
      "live0002",
    ]);
    setTimeout(() => store.writeJob(makeJob("live0001", "done")), 150);
    setTimeout(() => store.writeJob(makeJob("live0002", "error")), 350);
    const allRes = await waitAll;
    assert.equal(allRes.code, 0, allRes.stderr);
    assert.match(allRes.stdout, /live0001.*\[done\]/);
    assert.match(allRes.stdout, /live0002.*\[error\]/);
    assert.ok(allRes.ms < 4000, `Expected fast wakeup, took ${allRes.ms}ms`);

    // 3. mode=any wakes as soon as first job finishes while second stays running
    store.writeJob(makeJob("any00001", "running"));
    store.writeJob(makeJob("any00002", "running"));
    const waitAny = runWaitCli([
      "--dir",
      dir,
      "--mode",
      "any",
      "any00001",
      "any00002",
    ]);
    setTimeout(() => store.writeJob(makeJob("any00001", "done")), 180);
    const anyRes = await waitAny;
    assert.equal(anyRes.code, 0, anyRes.stderr);
    assert.match(anyRes.stdout, /any00001.*\[done\]/);
    assert.match(anyRes.stdout, /any00002.*\[running\]/);
    assert.ok(anyRes.ms < 4000, `Expected fast mode=any wakeup, took ${anyRes.ms}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wait.mjs --mode all wakes early on worker failure by default and waits for siblings with --no-fail-fast", async () => {
  assert.ok(
    fs.existsSync(WAIT_SCRIPT),
    `Expected built wait script at ${WAIT_SCRIPT}`,
  );
  const dir = tmpDir("harnesses-wait-failfast-");
  try {
    const store = new LiveSignalStore({ dir });
    const makeJob = (
      id: string,
      status: "running" | "done" | "error",
    ) => ({
      job_id: id,
      status,
      agent_name: `Worker ${id}`,
      label: null,
      backend: "pi",
      model: "pi-default",
      session_id: `sess-${id}`,
      worktree: null,
      started_at_ms: Date.now() - 1000,
      finished_at_ms: status === "running" ? null : Date.now(),
      last_activity: status === "running" ? "Running" : "Finished",
      error: status === "error" ? "worker exploded" : null,
      summary: () => ({ elapsed_seconds: 1 }),
    });

    // 1. Job A errors while job B stays running -> wakes immediately with early-failure alert.
    store.writeJob(makeJob("fail0001", "running"));
    store.writeJob(makeJob("sib00001", "running"));
    const earlyWait = runWaitCli([
      "--dir",
      dir,
      "--mode",
      "all",
      "--timeout",
      "20",
      "fail0001",
      "sib00001",
    ]);
    setTimeout(() => store.writeJob(makeJob("fail0001", "error")), 200);
    const earlyRes = await earlyWait;
    assert.equal(earlyRes.code, 0, earlyRes.stderr);
    assert.ok(
      earlyRes.ms < 3000,
      `Expected immediate early-failure wakeup, took ${earlyRes.ms}ms`,
    );
    assert.match(earlyRes.stdout, /EARLY FAILURE ALERT/);
    assert.match(earlyRes.stdout, /fail0001.*\[error\].*worker exploded/);
    assert.match(earlyRes.stdout, /sib00001.*\[running\]/);
    const lastLine = earlyRes.stdout.trim().split(/\r?\n/).pop() ?? "";
    assert.match(lastLine, /Remaining active job_ids/);
    assert.ok(lastLine.includes("sib00001"));
    assert.ok(!lastLine.includes("fail0001"));

    // 2. --no-fail-fast keeps waiting until sibling B also finishes.
    store.writeJob(makeJob("nf000001", "error"));
    store.writeJob(makeJob("nf000002", "running"));
    let finishedB = false;
    const noFfWait = runWaitCli([
      "--dir",
      dir,
      "--mode",
      "all",
      "--timeout",
      "20",
      "--no-fail-fast",
      "nf000001",
      "nf000002",
    ]).then((res) => ({ ...res, settledBeforeB: !finishedB }));

    // While B is still running (past the 200ms failure point), wait must still be pending.
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(finishedB, false);
    store.writeJob(makeJob("nf000002", "done"));
    finishedB = true;

    const noFfRes = await noFfWait;
    assert.equal(noFfRes.code, 0, noFfRes.stderr);
    assert.equal(noFfRes.settledBeforeB, false);
    assert.ok(!noFfRes.stdout.includes("EARLY FAILURE ALERT"));
    assert.match(noFfRes.stdout, /nf000001.*\[error\]/);
    assert.match(noFfRes.stdout, /nf000002.*\[done\]/);
    assert.match(noFfRes.stdout, /Workers finished/);

    // 3. --help documents --no-fail-fast
    const help = await runWaitCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--no-fail-fast/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OrchestratorServer writes live signals, exposes wait_command, and defaults WaitTasks timeout to 150s", async () => {
  const dir = tmpDir("harnesses-srv-live-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const cli = path.join(dir, "slow-pi.mjs");
  fs.writeFileSync(
    cli,
    `
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "finished cleanly" }],
      stopReason: "stop",
    },
  }) + "\\n");
  process.exit(0);
}, 350);
`,
    "utf8",
  );
  const env = { ...process.env, HARNESSES_DATA_DIR: dataDir, PI_CLI_JS: cli };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const waitDef = getToolDefinition("WaitTasks")?.inputSchema as Record<string, any>;
    assert.match(String(waitDef.properties.timeout_seconds?.description ?? ""), /150/);

    const listResp = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "ListHarnesses", arguments: {} },
      }),
    );
    const listSc = (listResp.result as Record<string, any>).structuredContent as Record<
      string,
      any
    >;
    assert.equal(listSc.live_dir, path.join(dataDir, "live"));
    assert.ok(typeof listSc.wait_script === "string" && listSc.wait_script.endsWith("wait.mjs"));

    const startResp = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "StartTask",
          arguments: {
            prompt: "quick signal test",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: dir,
          },
        },
      }),
    );
    const startSc = (startResp.result as Record<string, any>).structuredContent as Record<
      string,
      any
    >;
    const jobId = String(startSc.job_id);
    assert.ok(typeof startSc.wait_command === "string");
    assert.ok(startSc.wait_command.includes("wait.mjs"));
    assert.ok(startSc.wait_command.includes(jobId));

    const waited = await runWaitCli([
      "--dir",
      path.join(dataDir, "live"),
      "--mode",
      "all",
      jobId,
    ]);
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, new RegExp(`${jobId}.*\\[done\\]`));
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
