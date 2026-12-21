import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { OrchestratorServer, attachStdio } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { runPreparedJob } from "../src/runner.ts";
import { spawnProcess, terminateChild, resolveWindowsShim } from "../src/process-utils.ts";
import { buildPiArgs } from "../src/backends/pi.ts";
import { buildClaudeArgs } from "../src/backends/claude.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { SessionStore } from "../src/sessions.ts";
import { defaultUserConfig } from "../src/user-config.ts";
import { CodexStreamParser } from "../src/backends/codex.ts";
import { Semaphore } from "../src/semaphore.ts";
import { PROTOCOL_VERSION } from "../src/config.ts";
import { getToolDefinition } from "../src/tool-definitions.ts";
import type { Job } from "../src/jobs.ts";
import type { EventKind, PreparedRun, StreamSink } from "../src/types.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 3000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createRunningJob(manager: JobManager, backend: "pi" | "codex" = "pi"): Job {
  const job = manager.createJob({
    prompt: "test",
    label: null,
    backend,
    model: backend === "pi" ? "pi-default" : "gpt-5.4",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  job.status = "running";
  return job;
}

function fakePrep(
  script: string,
  backend: "pi" | "codex" = "pi",
): PreparedRun {
  return {
    backend,
    model: backend === "pi" ? "pi-default" : "gpt-5.4",
    reasoning_effort: null,
    prompt: "test",
    label: null,
    workdir: process.cwd(),
    worktree: null,
    cwd: process.cwd(),
    timeoutSeconds: 10,
    sandbox: "danger-full-access",
    resumeSessionId: null,
    createCommand: () => [process.execPath, "-e", script],
  };
}

function asSingle(response: JsonRpcResponse | JsonRpcResponse[] | null): JsonRpcResponse {
  assert.ok(response);
  assert.ok(!Array.isArray(response));
  return response;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("runner finalizes bounded pipe close when an orphan grandchild holds stdout", async () => {
  const dir = tmpDir("harnesses-pipe-");
  const pidFile = path.join(dir, "grandchild.pid");
  const script = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
  stdio: ["ignore", 1, 2],
  detached: true,
  windowsHide: true,
});
if (g.pid) fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
g.unref();
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" },
}) + "\\n");
process.exit(0);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRunningJob(manager, "pi");
  const started = Date.now();
  try {
    const outcome = await runPreparedJob(job, fakePrep(script, "pi"), {});
    assert.equal(outcome.isError, false);
    assert.equal(outcome.finalOutput, "done");
    assert.ok(
      Date.now() - started < 2500,
      "job should resolve shortly after exit instead of waiting on orphaned pipes",
    );
  } finally {
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      if (Number.isInteger(pid) && pid > 0) process.kill(pid);
    } catch {
      // ignore cleanup
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminateChild terminates the spawned process tree", async () => {
  const dir = tmpDir("harnesses-tree-");
  const pidFile = path.join(dir, "grandchild.pid");
  const script = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  windowsHide: true,
});
if (g.pid) fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);
`;
  /** @type {import("node:child_process").ChildProcess | null} */
  let child: import("node:child_process").ChildProcess | null = null;
  let grandchildPid = 0;
  try {
    child = spawnProcess([process.execPath, "-e", script], {
      stdio: "ignore",
      windowsHide: true,
    });
    await waitFor(() => fs.existsSync(pidFile), 3000);
    grandchildPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(grandchildPid > 0);
    assert.equal(isProcessAlive(grandchildPid), true);
    terminateChild(child);
    await new Promise<void>((resolve) => {
      if (child!.exitCode !== null || child!.signalCode !== null) resolve();
      else child!.once("exit", () => resolve());
      setTimeout(resolve, 2500).unref();
    });
    await waitFor(() => !isProcessAlive(grandchildPid), 2000);
  } finally {
    try {
      if (grandchildPid > 0) process.kill(grandchildPid);
    } catch {
      // ignore cleanup
    }
    try {
      child?.kill();
    } catch {
      // ignore cleanup
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notifications/cancelled cancels an in-flight RunTask job", async () => {
  const dir = tmpDir("harnesses-cancel-");
  const cli = path.join(dir, "fake-pi.mjs");
  fs.writeFileSync(cli, "setInterval(() => {}, 1000);\n", "utf8");
  const env = { ...process.env, PI_CLI_JS: cli };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const requestPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: {
        name: "RunTask",
        arguments: {
          prompt: "long task",
          model: "pi-default",
          harness: "pi",
          sandbox: "read-only",
        },
      },
    });
    await waitFor(() => {
      for (const job of server.manager.jobs.values()) {
        if (job.child) return true;
      }
      return false;
    });
    const cancelResponse = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 42 },
    });
    assert.equal(cancelResponse, null);
    const response = asSingle(
      await Promise.race([
        requestPromise,
        delay(2500).then(() => {
          throw new Error("RunTask did not cancel promptly");
        }),
      ]),
    );
    const result = response.result as Record<string, any>;
    assert.equal(result.structuredContent?.status, "cancelled");
    assert.equal(result.isError, true);
    const job = [...server.manager.jobs.values()][0];
    assert.equal(job?.status, "cancelled");
    assert.equal(job?.error, "Cancelled by host (request cancelled).");
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notifications/cancelled detaches an in-flight WaitTasks", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const server = new OrchestratorServer({ env: {}, manager });
  try {
    const job = createRunningJob(manager, "pi");
    const waitPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "WaitTasks",
        arguments: { job_ids: [job.job_id], timeout_seconds: 30 },
      },
    });
    await delay(20);
    assert.equal(
      await server.handleMessage({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 7 },
      }),
      null,
    );
    const started = Date.now();
    const response = asSingle(
      await Promise.race([
        waitPromise,
        delay(2000).then(() => {
          throw new Error("WaitTasks was not detached on cancellation");
        }),
      ]),
    );
    assert.ok(Date.now() - started < 1000);
    const result = response.result as Record<string, any>;
    assert.equal(result.structuredContent.cancelled, true);
    assert.equal(result.structuredContent.timed_out, false);
    assert.equal(job.status, "running");
  } finally {
    server.shutdown();
  }
});

test("stdin EOF cancels running jobs and unblocks disconnected waits", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const server = new OrchestratorServer({ env: {}, manager });
  const input = new PassThrough();
  const output = new PassThrough();
  let ended = false;
  attachStdio(server, input, output, {
    onEnd: () => {
      ended = true;
    },
  });
  try {
    const job = createRunningJob(manager, "pi");
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "WaitTasks",
          arguments: { job_ids: [job.job_id], timeout_seconds: 600 },
        },
      })}\n`,
    );
    await delay(20);
    input.end();
    await waitFor(() => ended, 2000);
    assert.equal(job.status, "cancelled");
  } finally {
    input.end();
    server.shutdown();
  }
});

test("Windows .cmd/.bat shims resolve npm entries and preserve quoted arguments", { skip: process.platform !== "win32" }, async () => {
  const dir = tmpDir("harnesses-cmd-");
  try {
    const tool = path.join(dir, "echo-args.tool");
    fs.writeFileSync(tool, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");
    const rawShim = path.join(dir, "echo-raw.cmd");
    fs.writeFileSync(
      rawShim,
      `@echo off\r\n"${process.execPath}" "%~dp0echo-args.tool" %*\r\n`,
      "utf8",
    );
    assert.equal(resolveWindowsShim(rawShim, [], process.env), null);

    const run = (command: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawnProcess(command, {
          stdio: ["ignore", "pipe", "pipe"],
          env: process.env,
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
      });

    // Unresolvable .cmd/.bat shims must not fall back to cmd.exe with
    // caller-controlled arguments.
    await assert.rejects(
      () => run([rawShim, "hello world", "a&b", 'say "hi"']),
      /Refusing to execute Windows command shim/,
    );

    const entry = path.join(dir, "node_modules", "fake", "bin", "cli.js");
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, "console.log(JSON.stringify(process.argv.slice(2)));\n", "utf8");
    const npmShim = path.join(dir, "fake-npm.cmd");
    fs.writeFileSync(
      npmShim,
      [
        "@ECHO off",
        "SET dp0=%~dp0",
        'if exist "%dp0%\\node.exe" ( set "_prog=%dp0%\\node.exe" ) else ( set "_prog=node" )',
        '"%_prog%" "%dp0%\\node_modules\\fake\\bin\\cli.js" %*',
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    const resolved = resolveWindowsShim(npmShim, ["arg one"], process.env);
    assert.ok(resolved);
    assert.equal(resolved?.[1], entry);
    assert.deepEqual(resolved?.slice(1), [entry, "arg one"]);

    const npmRun = await run([npmShim, "hello world", 'say "hi"']);
    assert.equal(npmRun.code, 0, npmRun.stderr);
    assert.deepEqual(JSON.parse(npmRun.stdout), ["hello world", 'say "hi"']);

    // Native binary .cmd shims (e.g. Claude Code / Codex npm wrappers) resolve
    // directly to the underlying .exe without invoking cmd.exe.
    const nativeExe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    fs.mkdirSync(path.dirname(nativeExe), { recursive: true });
    fs.writeFileSync(nativeExe, "", "utf8");
    const nativeShim = path.join(dir, "claude.cmd");
    fs.writeFileSync(
      nativeShim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    assert.deepEqual(
      resolveWindowsShim(nativeShim, ["--version"], process.env),
      [nativeExe, "--version"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows .cmd shims preserve fixed args, support if-exist guards, and reject unsafe hosts", { skip: process.platform !== "win32" }, () => {
  const dir = tmpDir("harnesses-shim-native-");
  try {
    const toolExe = path.join(dir, "tool.exe");
    fs.writeFileSync(toolExe, "", "utf8");

    const fixedShim = path.join(dir, "fixed.cmd");
    fs.writeFileSync(
      fixedShim,
      '@echo off\r\n"%dp0%\\tool.exe" --profile default "two words" %*\r\n',
      "utf8",
    );
    assert.deepEqual(
      resolveWindowsShim(fixedShim, ["--run", "x y"], process.env),
      [toolExe, "--profile", "default", "two words", "--run", "x y"],
    );

    const guardedShim = path.join(dir, "guarded.cmd");
    fs.writeFileSync(
      guardedShim,
      '@echo off\r\nif exist "%dp0%\\tool.exe" ("%dp0%\\tool.exe" --profile default %*)\r\n',
      "utf8",
    );
    assert.deepEqual(
      resolveWindowsShim(guardedShim, ["arg"], process.env),
      [toolExe, "--profile", "default", "arg"],
    );

    const guardedPlainShim = path.join(dir, "guarded-plain.cmd");
    fs.writeFileSync(
      guardedPlainShim,
      '@echo off\r\nif exist "%~dp0tool.exe" "%~dp0tool.exe" %*\r\n',
      "utf8",
    );
    assert.deepEqual(
      resolveWindowsShim(guardedPlainShim, ["a"], process.env),
      [toolExe, "a"],
    );

    for (const host of ["wscript.exe", "mshta.exe", "cscript.exe", "rundll32.exe"]) {
      const hostExe = path.join(dir, host);
      fs.writeFileSync(hostExe, "", "utf8");
      const hostShim = path.join(dir, `${host}.cmd`);
      fs.writeFileSync(
        hostShim,
        `@echo off\r\n"%dp0%\\${host}" "%~dp0script" %*\r\n`,
        "utf8",
      );
      assert.equal(resolveWindowsShim(hostShim, [], process.env), null);
    }

    const bareHostShim = path.join(dir, "bare-host.cmd");
    fs.writeFileSync(
      bareHostShim,
      '@echo off\r\nwscript.exe //B "%~dp0script.vbs" %*\r\n',
      "utf8",
    );
    assert.equal(resolveWindowsShim(bareHostShim, [], process.env), null);

    const unsafeShim = path.join(dir, "unsafe.cmd");
    fs.writeFileSync(
      unsafeShim,
      '@echo off\r\n"%dp0%\\tool.exe" --profile default %* && echo done\r\n',
      "utf8",
    );
    assert.equal(resolveWindowsShim(unsafeShim, [], process.env), null);

    const unsafeArgShim = path.join(dir, "unsafe-arg.cmd");
    fs.writeFileSync(
      unsafeArgShim,
      '@echo off\r\n"%dp0%\\tool.exe" --flag=a&b %*\r\n',
      "utf8",
    );
    assert.equal(resolveWindowsShim(unsafeArgShim, [], process.env), null);

    const envArgShim = path.join(dir, "env-arg.cmd");
    fs.writeFileSync(
      envArgShim,
      '@echo off\r\n"%dp0%\\tool.exe" "%USERPROFILE%" %*\r\n',
      "utf8",
    );
    assert.equal(resolveWindowsShim(envArgShim, [], process.env), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Pi rejects workspace-write sandbox and documents the limitation", () => {
  assert.throws(
    () =>
      buildPiArgs({
        model: "pi-default",
        effort: null,
        sandbox: "workspace-write",
      }),
    /workspace-write/,
  );
  assert.throws(
    () =>
      prepareExec(
        {
          prompt: "x",
          harness: "pi",
          model: "pi-default",
          sandbox: "workspace-write",
        },
        {},
      ),
    /workspace-write.*Codex|Pi CLI does not support sandbox 'workspace-write'/,
  );
  const schema = getToolDefinition("RunTask")?.inputSchema as Record<string, any>;
  const description = schema.properties.sandbox.description as string;
  assert.match(description, /Pi CLI supports only 'read-only'/);
  assert.match(description, /workspace-write.*rejected/);
});

test("runner uses LF-only JSONL framing and flushes a trailing record", async () => {
  const script = `
const sep = "\\u2028\\u2029";
const line1 = JSON.stringify({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta: "hello" + sep + "world" },
});
const line2 = JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "final" + sep + "ok" }],
    stopReason: "stop",
  },
});
process.stdout.write(line1 + "\\n" + line2);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRunningJob(manager, "pi");
  const outcome = await runPreparedJob(job, fakePrep(script, "pi"), {});
  assert.equal(outcome.isError, false, outcome.error ?? "");
  assert.equal(outcome.finalOutput, "final\u2028\u2029ok");
});

test("Codex retry errors are cleared on a clean terminal turn but kept in event log", async () => {
  class Sink implements StreamSink {
    events: Array<{ kind: EventKind; title: string; text: string }> = [];
    addEvent(kind: EventKind, title: string, text: string): void {
      this.events.push({ kind, title, text });
    }
    updateActivity(): void {}
    setSessionId(): void {}
  }
  const sink = new Sink();
  const parser = new CodexStreamParser(sink);
  parser.feedLine(JSON.stringify({ type: "error", message: "transient retry" }));
  assert.equal(parser.error, "transient retry");
  assert.ok(sink.events.some((e) => e.kind === "error" && e.text === "transient retry"));
  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "m1", type: "agent_message", text: "Recovered" },
    }),
  );
  assert.equal(parser.finalMessage, "Recovered");
  parser.feedLine(JSON.stringify({ type: "turn.completed" }));
  assert.equal(parser.error, "");
  assert.ok(sink.events.some((e) => e.kind === "error" && e.text === "transient retry"));

  const script = `
process.stdout.write(JSON.stringify({ type: "error", message: "retry warning" }) + "\\n");
process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "clean final" } }) + "\\n");
process.exit(0);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRunningJob(manager, "codex");
  const outcome = await runPreparedJob(job, fakePrep(script, "codex"), {});
  assert.equal(outcome.isError, false, outcome.error ?? "");
  assert.equal(outcome.finalOutput, "clean final");
  assert.ok(job.events.some((e) => e.kind === "error" && e.text === "retry warning"));
});

test("Semaphore aborts queued waiters immediately without leaking them", async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  const first = new AbortController();
  const second = new AbortController();
  const p1 = sem.acquire(first.signal);
  const p2 = sem.acquire(second.signal);
  assert.equal(sem.pending, 2);
  second.abort();
  assert.equal(sem.pending, 1);
  await assert.rejects(p2, /aborted/i);
  first.abort();
  assert.equal(sem.pending, 0);
  await assert.rejects(p1, /aborted/i);
  assert.equal(sem.active, 1);
  release();
  assert.equal(sem.active, 0);
  const next = await sem.acquire();
  next();
  assert.equal(sem.active, 0);
});

test("queued job cancellation removes semaphore waiter and defers workspace creation", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const release = await manager.semaphore.acquire();
  try {
    let prepareCalls = 0;
    const prep: PreparedRun = {
      ...fakePrep(
        'process.stdout.write(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"ok"}],stopReason:"stop"}})+"\\n");',
        "pi",
      ),
      prepareWorkspace: () => {
        prepareCalls += 1;
        return { worktree: "/tmp/deferred-worktree", cwd: process.cwd() };
      },
    };
    const queued = manager.createJob({
      prompt: "queued",
      label: null,
      backend: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    const queuedRun = manager.startJob(queued, prep);
    await delay(10);
    assert.equal(manager.semaphore.pending, 1);
    manager.cancelJob(queued);
    assert.equal(manager.semaphore.pending, 0);
    await queuedRun;
    assert.equal(queued.status, "cancelled");
    assert.equal(prepareCalls, 0);
    assert.equal(queued.worktree, null);

    release();
    const admitted = manager.createJob({
      prompt: "admitted",
      label: null,
      backend: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    await manager.startJob(admitted, prep);
    assert.equal(prepareCalls, 1);
    assert.equal(admitted.worktree, "/tmp/deferred-worktree");
    assert.equal(admitted.status, "done");
  } finally {
    release();
  }
});

test("Pi worktree add is deferred so cancelled-before-start creates no orphan", async () => {
  const git = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  if (git.status !== 0) return;
  const repo = tmpDir("harnesses-wt-repo-");
  const cliDir = tmpDir("harnesses-wt-cli-");
  try {
    const init = spawnSync("git", ["init"], { cwd: repo, encoding: "utf8", windowsHide: true });
    if (init.status !== 0) return;
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, windowsHide: true });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo, windowsHide: true });
    const commit = spawnSync("git", ["commit", "--allow-empty", "-m", "init"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    if (commit.status !== 0) return;
    const cli = path.join(cliDir, "fake-pi.mjs");
    fs.writeFileSync(cli, "setInterval(() => {}, 1000);\n", "utf8");
    const env = { ...process.env, PI_CLI_JS: cli };
    const prep = prepareExec(
      {
        prompt: "worktree task",
        harness: "pi",
        model: "pi-default",
        workdir: repo,
        worktree: true,
        sandbox: "read-only",
      },
      env,
    );
    assert.equal(prep.worktree, null);
    assert.equal(typeof prep.prepareWorkspace, "function");

    const manager = new JobManager({ env: {}, maxWorkers: 1 });
    const release = await manager.semaphore.acquire();
    try {
      const job = manager.createJob({
        prompt: prep.prompt,
        label: null,
        backend: prep.backend,
        model: prep.model,
        reasoning_effort: prep.reasoning_effort,
        workdir: prep.workdir,
        worktree: prep.worktree,
      });
      const run = manager.startJob(job, prep);
      await delay(10);
      manager.cancelJob(job);
      await run;
      assert.equal(job.status, "cancelled");
      assert.equal(job.worktree, null);
      const wtRoot = path.join(os.tmpdir(), "harnesses-worktrees");
      if (fs.existsSync(wtRoot)) {
        const created = fs
          .readdirSync(wtRoot)
          .filter((name) => name.startsWith(`${path.basename(repo)}-`));
        assert.deepEqual(created, []);
      }
    } finally {
      release();
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});

test("JSON-RPC envelope validation rejects invalid jsonrpc and id types", async () => {
  const server = new OrchestratorServer({ env: {} });
  try {
    const badVersion = asSingle(
      await server.handleMessage({ jsonrpc: "1.0", id: 1, method: "ping" }),
    );
    assert.equal(badVersion.error?.code, -32600);

    for (const badId of [true, {}, [], 1.5e0 && { nested: 1 }]) {
      const response = asSingle(
        await server.handleMessage({ jsonrpc: "2.0", id: badId, method: "ping" }),
      );
      assert.equal(response.error?.code, -32600);
      assert.equal(response.id, null);
    }
    const boolId = asSingle(
      await server.handleMessage({ jsonrpc: "2.0", id: false, method: "ping" }),
    );
    assert.equal(boolId.error?.code, -32600);

    const valid = asSingle(
      await server.handleMessage({ jsonrpc: "2.0", id: null, method: "ping" }),
    );
    assert.deepEqual(valid.result, {});
  } finally {
    server.shutdown();
  }
});

test("MCP protocol version negotiation returns latest supported for unknown versions", async () => {
  const server = new OrchestratorServer({ env: {} });
  try {
    const unknown = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "9999-99-99", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    );
    assert.equal(
      (unknown.result as Record<string, unknown>).protocolVersion,
      PROTOCOL_VERSION,
    );
    assert.equal(PROTOCOL_VERSION, "2025-11-25");

    const known = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    );
    assert.equal(
      (known.result as Record<string, unknown>).protocolVersion,
      "2025-06-18",
    );

    // After initialize without a UI extension capability, app-only tools are hidden.
    const hiddenTools = asSingle(
      await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    );
    const hiddenList = (hiddenTools.result as { tools: Array<Record<string, any>> })
      .tools;
    for (const name of ["app_list_jobs", "app_get_job", "app_cancel_job", "app_clear_finished"]) {
      assert.equal(
        hiddenList.some((entry) => entry.name === name),
        false,
        `${name} must be hidden on non-UI hosts`,
      );
    }

    // Re-initialize as a UI-capable MCP App host: app-only tools are visible.
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { extensions: { "io.modelcontextprotocol/ui": {} } },
        clientInfo: { name: "ui-host", version: "1" },
      },
    });
    const tools = asSingle(await server.handleMessage({ jsonrpc: "2.0", id: 5, method: "tools/list" }));
    const list = (tools.result as { tools: Array<Record<string, any>> }).tools;
    for (const name of ["app_list_jobs", "app_get_job", "app_cancel_job", "app_clear_finished"]) {
      const tool = list.find((entry) => entry.name === name);
      assert.ok(tool, `missing ${name}`);
      assert.deepEqual(tool._meta.ui.visibility, ["app"]);
    }
  } finally {
    server.shutdown();
  }
});

test("cancellation reasons distinguish user cancel and shutdown", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const server = new OrchestratorServer({
    env: {},
    manager,
    disableHistory: true,
  });
  try {
    const userJob = createRunningJob(manager, "pi");
    const response = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "app_cancel_job",
          arguments: { job_id: userJob.job_id },
        },
      }),
    );
    const result = response.result as Record<string, any>;
    assert.equal(result.structuredContent?.cancelled, true);
    assert.equal(userJob.status, "cancelled");
    assert.equal(userJob.error, "Cancelled by user.");
    const userEvent = userJob.events.at(-1);
    assert.equal(userEvent?.title, "Cancelled");
    assert.equal(userEvent?.text, "Cancelled by user.");

    const shutdownJob = createRunningJob(manager, "pi");
    manager.shutdown();
    assert.equal(shutdownJob.status, "cancelled");
    assert.equal(
      shutdownJob.error,
      "Interrupted by server shutdown / reload.",
    );
    const shutdownEvent = shutdownJob.events.find(
      (event) => event.title === "Shutdown",
    );
    assert.ok(shutdownEvent);
    assert.equal(
      shutdownEvent?.text,
      "Interrupted by server shutdown / reload.",
    );
  } finally {
    server.shutdown();
  }
});

test("notifications/cancelled with timeout reason detaches RunTask without killing worker", async () => {
  const dir = tmpDir("harnesses-timeout-detach-");
  const cli = path.join(dir, "slow-pi.mjs");
  fs.writeFileSync(
    cli,
    `
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "finished after detach" }],
      stopReason: "stop",
    },
  }) + "\\n");
  process.exit(0);
}, 700);
`,
    "utf8",
  );
  const env = { ...process.env, PI_CLI_JS: cli };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const requestPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 43,
      method: "tools/call",
      params: {
        name: "RunTask",
        arguments: {
          prompt: "long task",
          model: "pi-default",
          harness: "pi",
          sandbox: "read-only",
        },
      },
    });
    let targetJob: Job | undefined;
    await waitFor(() => {
      for (const candidate of server.manager.jobs.values()) {
        if (candidate.child) {
          targetJob = candidate;
          return true;
        }
      }
      return false;
    });
    assert.ok(targetJob);
    const started = Date.now();
    const cancelResponse = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 43, reason: "context deadline exceeded" },
    });
    assert.equal(cancelResponse, null);
    const response = asSingle(
      await Promise.race([
        requestPromise,
        delay(2000).then(() => {
          throw new Error("RunTask was not detached on timeout cancellation");
        }),
      ]),
    );
    assert.ok(Date.now() - started < 1500);
    const result = response.result as Record<string, any>;
    assert.equal(result.structuredContent?.status, "running");
    assert.equal(result.structuredContent?.detached, true);
    assert.equal(targetJob.status, "running");
    assert.ok(
      targetJob.events.some(
        (event) =>
          event.title === "Detached" &&
          /continues running in background/.test(event.text),
      ),
    );
    await waitFor(() => targetJob!.status === "done", 4000);
    assert.equal(targetJob.final_output, "finished after detach");
    assert.equal(targetJob.error, null);
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runner timeout completes cleanly when final message was already parsed", async () => {
  const script = `
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "finished before timeout" }],
    stopReason: "stop",
  },
}) + "\\n");
setInterval(() => {}, 1000);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRunningJob(manager, "pi");
  const outcome = await runPreparedJob(
    job,
    { ...fakePrep(script, "pi"), timeoutSeconds: 1.5 },
    {},
  );
  assert.equal(outcome.isError, false, outcome.error ?? "");
  assert.equal(outcome.finalOutput, "finished before timeout");
  assert.equal(outcome.error, null);
  assert.ok(
    job.events.some(
      (event) =>
        event.kind === "status" &&
        event.title === "Completed at timeout check" &&
        /finishing cleanly/.test(event.text),
    ),
  );
  assert.ok(
    !job.events.some(
      (event) => event.kind === "error" && event.title === "Timeout",
    ),
  );
});

test("ResumeTask async starts background job and completes via WaitTasks", async () => {
  const dir = tmpDir("harnesses-resume-async-");
  const cli = path.join(dir, "fake-resume-pi.mjs");
  fs.writeFileSync(
    cli,
    `
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "resumed async result" }],
      stopReason: "stop",
    },
  }) + "\\n");
  process.exit(0);
}, 150);
`,
    "utf8",
  );
  const env = { ...process.env, PI_CLI_JS: cli };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const schema = getToolDefinition("ResumeTask")?.inputSchema as Record<
      string,
      any
    >;
    assert.equal(schema.properties.async?.type, "boolean");
    assert.equal(schema.properties.async?.default, false);

    const started = Date.now();
    const response = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 51,
        method: "tools/call",
        params: {
          name: "ResumeTask",
          arguments: {
            prompt: "follow up",
            session_id: "sess-async-1",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            async: true,
          },
        },
      }),
    );
    assert.equal(response.error, undefined);
    const result = response.result as Record<string, any>;
    const jobId = result.structuredContent?.job_id as string;
    assert.ok(jobId);
    assert.equal(result.structuredContent?.job_id, jobId);
    assert.deepEqual(result.structuredContent?.job_ids, [jobId]);
    assert.ok(result.structuredContent?.job);
    assert.ok(Date.now() - started < 2000);

    const waitResponse = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 52,
        method: "tools/call",
        params: {
          name: "WaitTasks",
          arguments: { job_ids: [jobId], timeout_seconds: 10 },
        },
      }),
    );
    const waitResult = waitResponse.result as Record<string, any>;
    assert.notEqual(waitResult.isError, true);
    const waited = waitResult.structuredContent?.jobs?.[0];
    assert.equal(waited?.status, "done");
    const job = server.manager.get(jobId);
    assert.equal(job?.status, "done");
    assert.equal(job?.final_output, "resumed async result");
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runner timeout does NOT fake done when Claude emitted only a mid-turn assistant message before tool calls", async () => {
  const script = `
process.stdout.write(JSON.stringify({
  type: "assistant",
  message: {
    id: "msg_1",
    stop_reason: "tool_use",
    content: [
      { type: "text", text: "Continuing with history/job detail redaction..." },
      { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "echo hi" } },
    ],
  },
}) + "\\n");
setInterval(() => {}, 1000);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "audit",
    label: null,
    backend: "claude",
    model: "opus",
    reasoning_effort: "high",
    workdir: process.cwd(),
    worktree: null,
  });
  job.status = "running";
  const outcome = await runPreparedJob(
    job,
    {
      ...fakePrep(script, "pi"),
      backend: "claude",
      harness_id: "claude",
      model: "opus",
      timeoutSeconds: 1,
      explicitTimeout: true,
    },
    {},
  );
  assert.equal(outcome.isError, true, "mid-turn timeout must report error, never fake done");
  assert.match(outcome.error ?? "", /timed out/i);
  assert.ok(
    !job.events.some((event) => event.title === "Completed at timeout check"),
  );
});

test("runner idle watchdog does NOT fake done on Pi toolUse intermediate message", async () => {
  const script = `
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [
      { type: "text", text: "Running tool now..." },
      { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "ls" } },
    ],
    stopReason: "toolUse",
  },
}) + "\\n");
setInterval(() => {}, 1000);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRunningJob(manager, "pi");
  const outcome = await runPreparedJob(
    job,
    { ...fakePrep(script, "pi"), timeoutSeconds: 10, idleTimeoutSeconds: 1 },
    {},
  );
  assert.equal(outcome.isError, true);
  assert.match(outcome.error ?? "", /stalled with no output for 1s\./);
  assert.ok(
    !job.events.some((event) => event.title === "Completed at idle check"),
  );
});

test("runner extends non-explicit default timeout while worker is actively streaming output", async () => {
  const script = `
let ticks = 0;
const emitTick = () => {
  ticks += 1;
  process.stdout.write(JSON.stringify({
    type: "assistant",
    message: {
      id: "m_" + ticks,
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu_" + ticks, name: "Read", input: { path: "a.ts" } }],
    },
  }) + "\\n");
};
emitTick();
const timer = setInterval(() => {
  emitTick();
  if (ticks >= 7) {
    clearInterval(timer);
    process.stdout.write(JSON.stringify({
      type: "result",
      subtype: "success",
      result: "completed after extension",
    }) + "\\n");
    process.exit(0);
  }
}, 300);
`;
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "long audit",
    label: null,
    backend: "claude",
    model: "opus",
    reasoning_effort: "high",
    workdir: process.cwd(),
    worktree: null,
  });
  job.status = "running";
  const outcome = await runPreparedJob(
    job,
    {
      ...fakePrep(script, "pi"),
      backend: "claude",
      harness_id: "claude",
      model: "opus",
      timeoutSeconds: 1.5,
      explicitTimeout: false,
    },
    {},
  );
  assert.equal(outcome.isError, false, outcome.error ?? "");
  assert.equal(outcome.finalOutput, "completed after extension");
  assert.ok(
    job.events.some(
      (event) =>
        event.kind === "status" &&
        event.title === "Timeout extended" &&
        /still active/.test(event.text),
    ),
  );
});

test("timeout_seconds=0 disables wall-clock timeout and explicitTimeout flag is tracked", () => {
  const config = defaultUserConfig();
  config.harnesses.pi.enabled = true;
  config.harnesses.pi.command = process.execPath;
  const zeroPrep = prepareExec(
    {
      prompt: "run",
      harness: "pi",
      sandbox: "read-only",
      timeout_seconds: 0,
    },
    {},
    config,
  );
  assert.equal(zeroPrep.timeoutSeconds, 0);
  assert.equal(zeroPrep.explicitTimeout, true);

  const defaultPrep = prepareExec(
    { prompt: "run", harness: "pi", sandbox: "read-only" },
    {},
    config,
  );
  assert.equal(defaultPrep.explicitTimeout, false);
});

test("Claude --resume omits --effort to avoid per-turn-control corruption and SessionStore inherits reasoning_effort", () => {
  const resumedArgs = buildClaudeArgs({
    model: "opus",
    effort: "medium",
    sandbox: "danger-full-access",
    resume: true,
    sessionId: "sess-claude-1",
  });
  assert.ok(!resumedArgs.includes("--effort"), "claude --resume must omit --effort");
  assert.ok(resumedArgs.includes("--resume"));

  const freshArgs = buildClaudeArgs({
    model: "opus",
    effort: "high",
    sandbox: "danger-full-access",
    resume: false,
  });
  assert.ok(freshArgs.includes("--effort"));
  assert.equal(freshArgs[freshArgs.indexOf("--effort") + 1], "high");

  const config = defaultUserConfig();
  config.harnesses.claude.enabled = true;
  config.harnesses.claude.command = process.execPath;
  config.models.push({
    id: "claude-opus",
    label: "Claude · Opus",
    harness: "claude",
    model: "opus",
    role: "advisor",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "medium",
  });
  const sessions = new SessionStore();
  sessions.set("sess-claude-1", {
    backend: "claude",
    model: "opus",
    harness_id: "claude",
    reasoning_effort: "high",
    sandbox: "danger-full-access",
    role: "advisor",
  });
  const prep = prepareResume(
    { prompt: "continue", session_id: "sess-claude-1" },
    {},
    sessions,
    config,
  );
  assert.equal(prep.reasoning_effort, "high");
  const cmd = prep.createCommand(null);
  assert.ok(!cmd.includes("--effort"), "prepared Claude resume command must omit --effort");
});
