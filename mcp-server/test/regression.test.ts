import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { OrchestratorServer, attachStdio } from "../src/server.ts";
import { JobManager, computeAttemptWorkScore } from "../src/jobs.ts";
import { runPreparedJob } from "../src/runner.ts";
import { spawnProcess, terminateChild, resolveWindowsShim } from "../src/process-utils.ts";
import {
  buildPiArgs,
  PI_WORKSPACE_WRITE_ERROR,
  resolvePiSandbox,
} from "../src/backends/pi.ts";
import { buildClaudeArgs, ClaudeStreamParser } from "../src/backends/claude.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { SessionStore } from "../src/sessions.ts";
import {
  ConfigStore,
  MASKED_ENV_VALUE,
  cloneUserConfig,
  defaultUserConfig,
  maskConfigEnvSecrets,
  restoreMaskedEnvSecrets,
  saveUserConfig,
  validateUserConfig,
} from "../src/user-config.ts";
import { CodexStreamParser } from "../src/backends/codex.ts";
import { Semaphore } from "../src/semaphore.ts";
import { MAX_EVENTS_PER_JOB, PROTOCOL_VERSION } from "../src/config.ts";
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

function piSandboxTestConfig() {
  const config = defaultUserConfig({});
  config.harnesses.pi.enabled = true;
  config.harnesses.pi.command = process.execPath;
  config.defaultExecutionProfile = "pi-default";
  return config;
}

test("UserConfig validates and clones harness.mapWorkspaceWriteToFullAccess", () => {
  const config = defaultUserConfig({});
  config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
  const cloned = cloneUserConfig(config);
  assert.equal(cloned.harnesses.pi.mapWorkspaceWriteToFullAccess, true);
  const validated = validateUserConfig(cloned);
  assert.equal(validated.harnesses.pi.mapWorkspaceWriteToFullAccess, true);

  const disabled = cloneUserConfig(config);
  disabled.harnesses.pi.mapWorkspaceWriteToFullAccess = false;
  assert.equal(
    validateUserConfig(disabled).harnesses.pi.mapWorkspaceWriteToFullAccess,
    false,
  );

  for (const bad of ["true", 1, null, {}]) {
    const invalid = cloneUserConfig(config) as any;
    invalid.harnesses.pi.mapWorkspaceWriteToFullAccess = bad;
    assert.throws(
      () => validateUserConfig(invalid),
      /mapWorkspaceWriteToFullAccess/,
    );
  }
});

test("Pi sandbox resolution rejects workspace-write by default and maps only opted-in Windows", () => {
  const options = { model: "default", effort: null };
  for (const platform of ["win32", "linux", "darwin"] as const) {
    assert.equal(resolvePiSandbox("read-only", { platform }), "read-only");
    assert.equal(
      resolvePiSandbox("danger-full-access", {
        platform,
        mapWorkspaceWriteToFullAccess: true,
      }),
      "danger-full-access",
    );
    assert.throws(
      () => resolvePiSandbox("workspace-write", { platform }),
      { message: PI_WORKSPACE_WRITE_ERROR },
    );
    assert.throws(
      () =>
        resolvePiSandbox("workspace-write", {
          platform,
          mapWorkspaceWriteToFullAccess: false,
        }),
      { message: PI_WORKSPACE_WRITE_ERROR },
    );
    assert.throws(
      () => buildPiArgs({ ...options, sandbox: "workspace-write" }, { platform }),
      { message: PI_WORKSPACE_WRITE_ERROR },
    );
    assert.deepEqual(
      buildPiArgs({ ...options, sandbox: "read-only" }, { platform }).slice(-2),
      ["--tools", "read,grep,find,ls"],
    );
  }

  assert.equal(
    resolvePiSandbox("workspace-write", {
      platform: "win32",
      mapWorkspaceWriteToFullAccess: true,
    }),
    "danger-full-access",
  );
  const mapped = buildPiArgs(
    { ...options, sandbox: "workspace-write" },
    { platform: "win32", mapWorkspaceWriteToFullAccess: true },
  );
  assert.deepEqual(
    mapped,
    buildPiArgs(
      { ...options, sandbox: "danger-full-access" },
      { platform: "win32", mapWorkspaceWriteToFullAccess: true },
    ),
  );
  assert.ok(!mapped.includes("--tools"));

  for (const platform of ["linux", "darwin"] as const) {
    assert.throws(
      () =>
        resolvePiSandbox("workspace-write", {
          platform,
          mapWorkspaceWriteToFullAccess: true,
        }),
      { message: PI_WORKSPACE_WRITE_ERROR },
    );
    assert.throws(
      () =>
        buildPiArgs(
          { ...options, sandbox: "workspace-write" },
          { platform, mapWorkspaceWriteToFullAccess: true },
        ),
      { message: PI_WORKSPACE_WRITE_ERROR },
    );
  }

  for (const name of ["RunTask", "StartTask", "ResumeTask"]) {
    const schema = getToolDefinition(name)?.inputSchema as Record<string, any>;
    const description = schema.properties.sandbox.description as string;
    assert.match(description, /mapWorkspaceWriteToFullAccess/);
    assert.match(description, /read,grep,find,ls/);
    assert.match(description, /fallback into Pi/i);
  }
});

test("Pi execution and resume reject explicit/per-profile workspace-write by default and downgrade inherited defaults", () => {
  for (const platform of ["win32", "linux", "darwin"] as const) {
    const config = piSandboxTestConfig();
    const profile = config.models.find((model) => model.id === "pi-default")!;
    const args = { prompt: "x", harness: "pi", model: "pi-default" };
    const sessions = new SessionStore();
    const run = (overrides = {}) =>
      prepareExec({ ...args, ...overrides }, {}, config, { platform });
    const resume = (overrides = {}) =>
      prepareResume({ ...args, ...overrides }, {}, sessions, config, platform);

    // Inherited workspace-write downgrades to read-only on every platform.
    for (const prep of [
      run(),
      resume(),
      prepareExec({ prompt: "x", role: "execution" }, {}, config, { platform }),
    ]) {
      assert.equal(prep.sandbox, "read-only");
      assert.equal(prep.originSandbox, "read-only");
      const command = prep.createCommand(null);
      assert.equal(command[command.indexOf("--tools") + 1], "read,grep,find,ls");
    }
    delete config.defaultSandbox;
    assert.equal(run().sandbox, "read-only");
    assert.equal(resume().sandbox, "read-only");
    config.defaultSandbox = "workspace-write";

    // Legacy recorded workspace-write is downgraded when inherited.
    sessions.set("legacy", {
      backend: "pi",
      harness_id: "pi",
      model: "default",
      sandbox: "workspace-write",
    });
    assert.equal(resume({ session_id: "legacy" }).sandbox, "read-only");

    // Explicit and per-profile workspace-write are rejected on all platforms.
    for (const prep of [
      () => run({ sandbox: "workspace-write" }),
      () => resume({ sandbox: "workspace-write" }),
    ]) {
      assert.throws(prep, { message: PI_WORKSPACE_WRITE_ERROR });
    }
    profile.defaultSandbox = "workspace-write";
    assert.throws(() => run(), { message: PI_WORKSPACE_WRITE_ERROR });
    assert.throws(() => resume(), { message: PI_WORKSPACE_WRITE_ERROR });

    profile.defaultSandbox = "read-only";
    assert.equal(run().sandbox, "read-only");
    assert.equal(resume().sandbox, "read-only");
    delete profile.defaultSandbox;
    config.defaultSandbox = "workspace-write";
  }
});

test("Pi execution and resume map workspace-write only on opted-in Windows for one-shot and pi-rpc", () => {
  const dir = tmpDir("harnesses-pi-map-");
  try {
    const cli = path.join(dir, "mock-pi.mjs");
    fs.writeFileSync(
      cli,
      '// runRpcMode get_state "rpc"\nprocess.exit(0);\n',
      "utf8",
    );
    const env = { ...process.env, PI_CLI_JS: cli };
    const config = defaultUserConfig(env);
    config.harnesses.pi.enabled = true;
    delete config.harnesses.pi.command;
    config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
    config.defaultExecutionProfile = "pi-default";
    config.defaultSandbox = "workspace-write";
    const profile = config.models.find((model) => model.id === "pi-default")!;
    const sessions = new SessionStore();
    const args = { prompt: "x", harness: "pi", model: "pi-default" };
    const run = (overrides = {}) =>
      prepareExec({ ...args, ...overrides }, env, config, { platform: "win32" });
    const resume = (overrides = {}) =>
      prepareResume({ ...args, ...overrides }, env, sessions, config, "win32");

    for (const prep of [
      run(),
      resume(),
      run({ sandbox: "workspace-write" }),
      resume({ sandbox: "workspace-write" }),
    ]) {
      assert.equal(prep.originSandbox, "workspace-write");
      assert.equal(prep.sandbox, "danger-full-access");
      const command = prep.createCommand(null);
      assert.ok(!command.includes("--tools"));
      assert.equal(prep.bidirectional?.protocol, "pi-rpc");
      const rpcCommand = prep.bidirectional!.createCommand();
      assert.ok(!rpcCommand.includes("--tools"));
    }

    for (const prep of [
      run({ sandbox: "read-only" }),
      resume({ sandbox: "read-only" }),
    ]) {
      assert.equal(prep.sandbox, "read-only");
      const command = prep.createCommand(null);
      assert.equal(command[command.indexOf("--tools") + 1], "read,grep,find,ls");
      const rpcCommand = prep.bidirectional!.createCommand();
      assert.equal(
        rpcCommand[rpcCommand.indexOf("--tools") + 1],
        "read,grep,find,ls",
      );
    }

    profile.defaultSandbox = "workspace-write";
    assert.equal(run().sandbox, "danger-full-access");
    assert.equal(resume().sandbox, "danger-full-access");
    delete profile.defaultSandbox;

    for (const platform of ["linux", "darwin"] as const) {
      assert.throws(
        () =>
          prepareExec(
            { ...args, sandbox: "workspace-write" },
            env,
            config,
            { platform },
          ),
        { message: PI_WORKSPACE_WRITE_ERROR },
      );
      profile.defaultSandbox = "workspace-write";
      assert.throws(
        () => prepareExec(args, env, config, { platform }),
        { message: PI_WORKSPACE_WRITE_ERROR },
      );
      assert.throws(
        () =>
          prepareResume(
            args,
            env,
            new SessionStore(),
            config,
            platform,
          ),
        { message: PI_WORKSPACE_WRITE_ERROR },
      );
      delete profile.defaultSandbox;
      const inherited = prepareExec(args, env, config, { platform });
      assert.equal(inherited.sandbox, "read-only");
      assert.equal(inherited.originSandbox, "read-only");
      assert.throws(
        () =>
          prepareResume(
            { ...args, sandbox: "workspace-write" },
            env,
            new SessionStore(),
            config,
            platform,
          ),
        { message: PI_WORKSPACE_WRITE_ERROR },
      );
      assert.equal(
        prepareResume(args, env, new SessionStore(), config, platform).sandbox,
        "read-only",
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Pi's Windows workspace-write conversion preserves fallback sandbox and permission checks", () => {
  const config = piSandboxTestConfig();
  config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
  const profile = config.models.find((model) => model.id === "pi-default")!;
  config.harnesses.codex.command = process.execPath;
  config.harnesses.claude.command = process.execPath;
  config.harnesses.claude.allowFullAccess = false;
  const prep = (overrides = {}) =>
    prepareExec({ prompt: "x", harness: "pi", ...overrides }, {}, config, { platform: "win32" });

  config.policy.autoFallback = true;
  config.fallbackExecutionProfile = "codex-default";
  const primary = prep({ sandbox: "workspace-write" });
  assert.equal(primary.originSandbox, "workspace-write");
  assert.equal(primary.sandbox, "danger-full-access");
  const codex = primary.fallbackPrep?.();
  assert.ok(codex);
  assert.equal(codex.backend, "codex");
  assert.equal(codex.sandbox, "workspace-write");
  const codexCommand = codex.createCommand("output.txt");
  assert.equal(codexCommand[codexCommand.indexOf("-s") + 1], "workspace-write");

  config.fallbackExecutionProfile = config.defaultAdvisorProfile;
  for (const profileSandbox of [undefined, "workspace-write"] as const) {
    profile.defaultSandbox = profileSandbox;
    const primaryPrep = prep();
    assert.equal(primaryPrep.originSandbox, "workspace-write");
    assert.equal(primaryPrep.sandbox, "danger-full-access");
    const claude = primaryPrep.fallbackPrep?.();
    assert.ok(claude);
    assert.equal(claude.backend, "claude");
    assert.equal(claude.sandbox, "workspace-write");
    const command = claude.createCommand(null);
    assert.equal(command[command.indexOf("--permission-mode") + 1], "acceptEdits");
  }
  assert.throws(
    () => prep({ sandbox: "danger-full-access" }).fallbackPrep?.(),
    /Claude full-access mode .* is disabled/,
  );
});

test("H2: fallback into Pi fails closed on workspace-write and allows read-only or full access", () => {
  for (const platform of ["win32", "linux", "darwin"] as const) {
    for (const harness of ["codex", "claude"] as const) {
      const config = piSandboxTestConfig();
      config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
      config.harnesses.codex.command = process.execPath;
      config.harnesses.claude.command = process.execPath;
      config.harnesses.claude.allowFullAccess = true;
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "pi-default";
      const model = harness === "codex" ? "codex-default" : "claude-sonnet";
      const base = {
        prompt: "x",
        harness,
        model,
        workdir: process.cwd(),
      };

      const primary = prepareExec(
        { ...base, sandbox: "workspace-write" },
        {},
        config,
        { platform },
      );
      assert.throws(
        () => primary.fallbackPrep?.(),
        /Pi CLI fallback refuses sandbox 'workspace-write'/i,
      );

      for (const sandbox of ["read-only", "danger-full-access"] as const) {
        const prep = prepareExec(
          { ...base, sandbox },
          {},
          config,
          { platform },
        );
        const fallback = prep.fallbackPrep?.();
        assert.ok(fallback);
        assert.equal(fallback.backend, "pi");
        assert.equal(fallback.sandbox, sandbox);
        assert.equal(fallback.originSandbox, sandbox);
      }
    }
  }
});

test("H2: JobManager records a Fallback skipped status event when fallback preparation fails", async () => {
  const dir = tmpDir("harnesses-h2-fallback-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const job = manager.createJob({
      prompt: "fallback skipped",
      label: null,
      backend: "codex",
      harness_id: "codex",
      model: "codex-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
      originSandbox: "workspace-write",
      effectiveSandbox: "workspace-write",
    });
    const primary: PreparedRun = {
      ...fakePrep("process.exit(1);", "codex"),
      maxRetries: 1,
      originSandbox: "workspace-write",
      fallbackPrep: () => {
        throw new Error("Pi CLI fallback refuses sandbox 'workspace-write'");
      },
    };
    await manager.startJob(job, primary);
    assert.equal(job.status, "error");
    const skipped = job.events.find(
      (event) => event.kind === "status" && event.title === "Fallback skipped",
    );
    assert.ok(skipped, "expected Fallback skipped status event");
    assert.match(
      skipped!.text,
      /Automatic fallback unavailable: Pi CLI fallback refuses sandbox 'workspace-write'/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H3: advisor execution and resume never escalate to danger-full-access on Windows Pi", () => {
  const config = piSandboxTestConfig();
  config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
  const profile = config.models.find((model) => model.id === "pi-default")!;
  const sessions = new SessionStore();
  const args = { prompt: "audit", harness: "pi", model: "pi-default" };
  const run = (overrides = {}) =>
    prepareExec({ ...args, ...overrides }, {}, config, { platform: "win32" });
  const resume = (overrides = {}) =>
    prepareResume({ ...args, ...overrides }, {}, sessions, config, "win32");

  assert.equal(run({ role: "advisor" }).sandbox, "read-only");
  assert.throws(
    () => run({ role: "advisor", sandbox: "workspace-write" }),
    { message: PI_WORKSPACE_WRITE_ERROR },
  );

  sessions.set("advisor-role", {
    backend: "pi",
    harness_id: "pi",
    model: "default",
    role: "advisor",
    sandbox: "workspace-write",
  });
  assert.equal(resume({ session_id: "advisor-role" }).sandbox, "read-only");
  assert.throws(
    () =>
      resume({ session_id: "advisor-role", sandbox: "workspace-write" }),
    { message: PI_WORKSPACE_WRITE_ERROR },
  );

  sessions.set("exec-role", {
    backend: "pi",
    harness_id: "pi",
    model: "default",
    role: "execution",
    sandbox: "workspace-write",
  });
  assert.equal(
    resume({ session_id: "exec-role", role: "advisor" }).sandbox,
    "read-only",
  );
  assert.throws(
    () =>
      resume({
        session_id: "exec-role",
        role: "advisor",
        sandbox: "workspace-write",
      }),
    { message: PI_WORKSPACE_WRITE_ERROR },
  );

  profile.role = "advisor";
  delete profile.defaultSandbox;
  assert.equal(run().sandbox, "read-only");
  profile.defaultSandbox = "workspace-write";
  assert.throws(() => run(), { message: PI_WORKSPACE_WRITE_ERROR });
  assert.equal(resume({ session_id: "exec-role" }).sandbox, "read-only");
  assert.throws(
    () => resume({ session_id: "exec-role", sandbox: "workspace-write" }),
    { message: PI_WORKSPACE_WRITE_ERROR },
  );
});

test("M4: PreparedRun, jobs, and history separate origin policy sandbox from effective sandbox", () => {
  const config = piSandboxTestConfig();
  config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
  const args = { prompt: "x", harness: "pi", model: "pi-default" };
  const execPrep = prepareExec(args, {}, config, { platform: "win32" });
  assert.equal(execPrep.originSandbox, "workspace-write");
  assert.equal(execPrep.sandbox, "danger-full-access");

  const sessions = new SessionStore();
  const resumePrep = prepareResume(args, {}, sessions, config, "win32");
  assert.equal(resumePrep.originSandbox, "workspace-write");
  assert.equal(resumePrep.sandbox, "danger-full-access");

  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "x",
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "pi-default",
    reasoning_effort: null,
    workdir: process.cwd(),
    worktree: null,
    originSandbox: execPrep.originSandbox,
    effectiveSandbox: execPrep.sandbox,
  });
  assert.equal(job.originSandbox, "workspace-write");
  assert.equal(job.effectiveSandbox, "danger-full-access");
  assert.equal(job.summary().sandbox, "danger-full-access");
  const snapshot = job.historySnapshot();
  assert.equal(snapshot.origin_sandbox, "workspace-write");
  assert.equal(snapshot.effective_sandbox, "danger-full-access");

  const reloadedManager = new JobManager({ env: {}, maxWorkers: 1 });
  reloadedManager.loadHistory([
    { ...snapshot, job_id: "history-m4", status: "done" },
  ]);
  const reloaded = reloadedManager.get("history-m4");
  assert.ok(reloaded);
  assert.equal(reloaded!.originSandbox, "workspace-write");
  assert.equal(reloaded!.summary().sandbox, "danger-full-access");
});

test(
  "M4: server ResumeTask/SteerTask keep origin workspace-write while effective sandbox is danger-full-access",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = tmpDir("harnesses-m4-server-");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const cli = path.join(dir, "mock-pi.mjs");
    fs.writeFileSync(
      cli,
      `
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
emit({ type: "session", id: "sess-m4" });
emit({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "m4 done" }],
    stopReason: "stop",
  },
});
process.exit(0);
`,
      "utf8",
    );
    const env = {
      ...process.env,
      HARNESSES_DATA_DIR: dataDir,
      PI_CLI_JS: cli,
    };
    delete env.HARNESSES_CONFIG_PATH;
    const config = defaultUserConfig(env);
    config.harnesses.pi.enabled = true;
    config.harnesses.pi.mapWorkspaceWriteToFullAccess = true;
    config.harnesses.codex.enabled = true;
    config.harnesses.codex.command = process.execPath;
    config.harnesses.claude.enabled = true;
    config.harnesses.claude.command = process.execPath;
    config.harnesses.claude.allowFullAccess = false;
    config.defaultExecutionProfile = "pi-default";
    saveUserConfig(config, { env });

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const runResp = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "RunTask",
            arguments: {
              prompt: "m4",
              harness: "pi",
              model: "pi-default",
              workdir: dir,
            },
          },
        }),
      );
      const runResult = runResp.result as Record<string, any>;
      assert.notEqual(runResult.isError, true, runResult.content?.[0]?.text);
      const runJobId = runResult.structuredContent?.job_id as string;
      const runJob = server.manager.get(runJobId);
      assert.ok(runJob);
      assert.equal(runJob!.originSandbox, "workspace-write");
      assert.equal(runJob!.effectiveSandbox, "danger-full-access");
      assert.equal(runJob!.summary().sandbox, "danger-full-access");
      assert.equal(runJob!.session_id, "sess-m4");
      assert.equal(
        server.manager.sessions.get("sess-m4")?.sandbox,
        "workspace-write",
      );

      const steerResp = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "SteerTask",
            arguments: { job_id: runJobId, prompt: "follow up" },
          },
        }),
      );
      const steerResult = steerResp.result as Record<string, any>;
      assert.notEqual(steerResult.isError, true, steerResult.content?.[0]?.text);
      const steeredJobId = steerResult.structuredContent?.job_id as string;
      const steeredJob = server.manager.get(steeredJobId);
      assert.ok(steeredJob);
      assert.equal(steeredJob!.originSandbox, "workspace-write");
      assert.equal(steeredJob!.summary().sandbox, "danger-full-access");
      await waitFor(
        () =>
          (steeredJob!.status === "done" || steeredJob!.status === "error") &&
          !server.manager.isJobActive(steeredJobId),
      );

      let id = 10;
      for (const target of [
        { harness: "codex", model: "codex-default" },
        { harness: "claude", model: "claude-sonnet" },
      ]) {
        const resumeResp = asSingle(
          await server.handleMessage({
            jsonrpc: "2.0",
            id: id++,
            method: "tools/call",
            params: {
              name: "ResumeTask",
              arguments: {
                prompt: "cross harness",
                session_id: "sess-m4",
                harness: target.harness,
                model: target.model,
                workdir: dir,
                async: true,
              },
            },
          }),
        );
        const resumeResult = resumeResp.result as Record<string, any>;
        assert.notEqual(
          resumeResult.isError,
          true,
          resumeResult.content?.[0]?.text,
        );
        const crossJobId = resumeResult.structuredContent?.job_id as string;
        const crossJob = server.manager.get(crossJobId);
        assert.ok(crossJob);
        assert.equal(crossJob!.originSandbox, "workspace-write");
        assert.equal(crossJob!.summary().sandbox, "workspace-write");
        assert.equal(
          resumeResult.structuredContent?.job?.sandbox,
          "workspace-write",
        );
        server.manager.cancelJob(crossJob!, "test cleanup");
        await waitFor(() => !server.manager.isJobActive(crossJobId));
      }
    } finally {
      await server.shutdownAndWait(2500);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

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
process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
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

test("worker execution tools expose no timeout-kill parameters while WaitTasks keeps poll timeout_seconds", () => {
  for (const name of ["RunTask", "StartTask", "ResumeTask"]) {
    const schema = getToolDefinition(name)?.inputSchema as Record<string, any>;
    assert.equal(schema.properties.timeout_seconds, undefined, `${name} must not expose timeout_seconds`);
    assert.equal(schema.properties.idle_timeout_seconds, undefined, `${name} must not expose idle_timeout_seconds`);
  }
  const waitSchema = getToolDefinition("WaitTasks")?.inputSchema as Record<string, any>;
  assert.equal(waitSchema.properties.timeout_seconds?.type, "integer");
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
  config.harnesses.claude.allowFullAccess = true;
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

test("ClaudeStreamParser emits one permission tip when Auto mode blocks Bash", () => {
  const events: Array<{ kind: string; title: string; text: string }> = [];
  const parser = new ClaudeStreamParser({
    addEvent: (kind, title, text) => events.push({ kind, title, text }),
    updateActivity: () => {},
    setSessionId: () => {},
  });
  const blockText =
    "Auto mode is unavailable: its safety check does not run for this session, so Bash was not run.";
  parser.feedEvent({
    type: "user",
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", name: "Bash", is_error: true, content: blockText },
        { type: "tool_result", tool_use_id: "t2", name: "Bash", is_error: true, content: blockText },
      ],
    },
  });
  const tips = events.filter((e) => e.title === "Claude permission tip");
  assert.equal(tips.length, 1);
  assert.match(tips[0].text, /Allow full-access mode/);
});

test("#3 profile-derived advisor propagates effectiveRole into retries, fallback target/prep, and resume metadata", () => {
  const config = defaultUserConfig({});
  config.harnesses.claude.enabled = true;
  config.harnesses.claude.command = process.execPath;
  config.harnesses.codex.enabled = true;
  config.harnesses.codex.command = process.execPath;
  config.policy.autoFallback = true;
  config.policy.executionMaxRetries = 3;
  config.policy.advisorMaxRetries = 1;
  config.fallbackExecutionProfile = "codex-default";
  config.fallbackAdvisorProfile = "claude-sonnet";

  // Resolves an advisor profile without an explicit role argument.
  const advisorPrep = prepareExec(
    { prompt: "audit", model: "claude-opus" },
    {},
    config,
  );
  assert.equal(advisorPrep.role, "advisor");
  assert.equal(advisorPrep.maxRetries, 1);
  assert.equal(advisorPrep.fallbackCandidate?.profile_id, "claude-sonnet");
  const fallback = advisorPrep.fallbackPrep?.();
  assert.ok(fallback);
  assert.equal(fallback.harness_id, "claude");
  assert.equal(fallback.model, "sonnet");
  assert.equal(fallback.sandbox, "read-only");
  assert.equal(fallback.role, "advisor");

  const execPrep = prepareExec(
    { prompt: "work", model: "claude-sonnet", role: "execution" },
    {},
    config,
  );
  assert.equal(execPrep.role, "execution");
  assert.equal(execPrep.maxRetries, 3);
  assert.equal(execPrep.fallbackCandidate?.profile_id, "codex-default");

  const sessions = new SessionStore();
  const resumedAdvisor = prepareResume(
    { prompt: "continue", model: "claude-opus" },
    {},
    sessions,
    config,
  );
  assert.equal(resumedAdvisor.role, "advisor");
  const resumedExec = prepareResume(
    { prompt: "continue", model: "claude-sonnet", role: "execution" },
    {},
    sessions,
    config,
  );
  assert.equal(resumedExec.role, undefined);
});

test("#3 profile-derived advisor job records role advisor in metadata", async () => {
  const dir = tmpDir("harnesses-role-meta-");
  const scriptPath = path.join(dir, "worker-ok.mjs");
  fs.writeFileSync(scriptPath, "process.stdout.write('ok\\n');\n", "utf8");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const configPath = path.join(dir, "config.json");
  const config = defaultUserConfig(env);
  config.harnesses["role-custom"] = {
    id: "role-custom",
    type: "custom",
    displayName: "Role Custom",
    enabled: true,
    command: process.execPath,
    argsTemplate: [scriptPath, "{{prompt}}"],
    promptMode: "arg",
    outputMode: "text",
  };
  config.models = [
    {
      id: "exec-profile",
      label: "Execution Profile",
      harness: "role-custom",
      model: "exec-model",
      role: "execution",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "high",
    },
    {
      id: "advisor-profile",
      label: "Advisor Profile",
      harness: "role-custom",
      model: "advisor-model",
      role: "advisor",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    },
  ];
  config.defaultExecutionProfile = "exec-profile";
  config.defaultAdvisorProfile = "advisor-profile";
  saveUserConfig(config, { configPath, env });
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const response = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "hello advisor",
            model: "advisor-profile",
            workdir: dir,
          },
        },
      }),
    );
    const result = response.result as Record<string, any>;
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    const job = result.structuredContent.job as Record<string, any>;
    assert.equal(job.role, "advisor");
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extraArgs secret masking uses index-bound placeholders that survive deletion, insertion, and reordering", () => {
  const secret = ["s", "k-live-secret-abcdef123456"].join("");
  const secondSecret = ["gh", "p_secrettoken9876543210"].join("");
  const existing = defaultUserConfig({});
  existing.harnesses.pi!.extraArgs = [
    "--plain",
    `--api-key=${secret}`,
    "--verbose",
    secondSecret,
  ];
  const masked = maskConfigEnvSecrets(existing);
  assert.deepEqual(masked.harnesses.pi!.extraArgs, [
    "--plain",
    `${MASKED_ENV_VALUE}#1`,
    "--verbose",
    `${MASKED_ENV_VALUE}#3`,
  ]);

  // Delete args before secret 1, insert a new flag, reorder remaining masked args.
  const edited = cloneUserConfig(masked);
  edited.harnesses.pi!.extraArgs = [
    "--new-flag",
    `${MASKED_ENV_VALUE}#3`,
    `${MASKED_ENV_VALUE}#1`,
    "--extra",
  ];
  const restored = restoreMaskedEnvSecrets(edited, existing) as UserConfig;
  assert.deepEqual(restored.harnesses.pi!.extraArgs, [
    "--new-flag",
    secondSecret,
    `--api-key=${secret}`,
    "--extra",
  ]);

  // Bare placeholder only restores onto a secret-looking existing arg; rejects non-secret flags.
  const bareOk = restoreMaskedEnvSecrets(
    { ...existing, harnesses: { ...existing.harnesses, pi: { ...existing.harnesses.pi!, extraArgs: [MASKED_ENV_VALUE] } } },
    { ...existing, harnesses: { ...existing.harnesses, pi: { ...existing.harnesses.pi!, extraArgs: [secondSecret] } } },
  ) as UserConfig;
  assert.deepEqual(bareOk.harnesses.pi!.extraArgs, [secondSecret]);

  assert.throws(
    () =>
      restoreMaskedEnvSecrets(
        {
          ...existing,
          harnesses: {
            ...existing.harnesses,
            pi: { ...existing.harnesses.pi!, extraArgs: [MASKED_ENV_VALUE] },
          },
        },
        {
          ...existing,
          harnesses: {
            ...existing.harnesses,
            pi: { ...existing.harnesses.pi!, extraArgs: ["--not-a-secret"] },
          },
        },
      ),
    /Cannot save unresolved masked placeholder/,
  );

  // Out-of-range indexed placeholder also rejects rather than inventing a value.
  assert.throws(
    () =>
      restoreMaskedEnvSecrets(
        {
          ...existing,
          harnesses: {
            ...existing.harnesses,
            pi: { ...existing.harnesses.pi!, extraArgs: [`${MASKED_ENV_VALUE}#9`] },
          },
        },
        existing,
      ),
    /Cannot save unresolved masked placeholder/,
  );
});

test("app_get_config/app_save_config optimistic revision and reset() backup to config.json.bak", async () => {
  const dir = tmpDir("harnesses-config-revision-");
  try {
    const env = { ...process.env, HARNESSES_DATA_DIR: dir, HARNESSES_CONFIG_PATH: "" };
    delete env.HARNESSES_CONFIG_PATH;
    const configPath = path.join(dir, "config.json");
    const initial = defaultUserConfig(env);
    initial.maxWorkers = 3;
    saveUserConfig(initial, { configPath, env });

    const server = new OrchestratorServer({ env, disableHistory: true });
    const callApp = async (id: number, name: string, args: Record<string, unknown>) => {
      const resp = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      );
      return resp.result as Record<string, any>;
    };

    try {
      const got = await callApp(1, "app_get_config", {});
      assert.notEqual(got.isError, true);
      const rev1 = got.structuredContent.revision as string;
      assert.equal(typeof rev1, "string");
      assert.ok(rev1.length >= 16);

      // External write changes revision on disk.
      const external = defaultUserConfig(env);
      external.maxWorkers = 5;
      saveUserConfig(external, { configPath, env });

      const staleCandidate = cloneUserConfig(got.structuredContent.config);
      staleCandidate.maxWorkers = 4;
      const conflict = await callApp(2, "app_save_config", {
        config: staleCandidate,
        expected_revision: rev1,
      });
      assert.equal(conflict.isError, true);
      assert.match(String(conflict.content[0].text), /Config changed since it was loaded/);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).maxWorkers, 5);

      // Matching expected_revision succeeds and returns a fresh revision.
      const currentGot = await callApp(3, "app_get_config", {});
      const rev2 = currentGot.structuredContent.revision as string;
      assert.notEqual(rev2, rev1);
      const savedWithMatch = await callApp(4, "app_save_config", {
        config: staleCandidate,
        expected_revision: rev2,
      });
      assert.notEqual(savedWithMatch.isError, true, savedWithMatch.content?.[0]?.text);
      const rev3 = savedWithMatch.structuredContent.revision as string;
      assert.notEqual(rev3, rev2);

      // Stale revision with force: true overrides.
      const forcedCandidate = cloneUserConfig(savedWithMatch.structuredContent.config);
      forcedCandidate.maxWorkers = 6;
      const forced = await callApp(5, "app_save_config", {
        config: forcedCandidate,
        expected_revision: rev1,
        force: true,
      });
      assert.notEqual(forced.isError, true, forced.content?.[0]?.text);
      assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).maxWorkers, 6);

      // reset() backs up existing config.json to .bak (0o600 best-effort) and returns backup_path + revision.
      const beforeResetRaw = fs.readFileSync(configPath, "utf8");
      const resetRes = await callApp(6, "app_reset_config", {});
      assert.notEqual(resetRes.isError, true, resetRes.content?.[0]?.text);
      const backupPath = resetRes.structuredContent.backup_path as string;
      assert.equal(backupPath, `${configPath}.bak`);
      assert.ok(fs.existsSync(backupPath));
      assert.equal(fs.readFileSync(backupPath, "utf8"), beforeResetRaw);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(backupPath).mode & 0o777, 0o600);
      }
      assert.equal(typeof resetRes.structuredContent.revision, "string");
      assert.equal(resetRes.structuredContent.revision.length > 0, true);
      assert.equal(
        resetRes.structuredContent.revision,
        new ConfigStore({ env, configPath }).getRevision(),
      );

      // Tool schema includes the new fields.
      const saveDef = getToolDefinition("app_save_config")!;
      const saveProps = (saveDef.inputSchema as Record<string, any>).properties;
      assert.equal(saveProps.expected_revision.type, "string");
      assert.equal(saveProps.force.type, "boolean");
    } finally {
      await server.shutdownAndWait();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function piSessionAttemptScript(opts: {
  sessionId?: string;
  toolCalls?: number;
  outputTokens?: number;
  fail?: boolean;
}): string {
  const lines: Record<string, unknown>[] = [];
  if (opts.sessionId) {
    lines.push({ type: "session", id: opts.sessionId });
  }
  for (let i = 0; i < (opts.toolCalls ?? 0); i += 1) {
    lines.push({
      type: "tool_execution_start",
      toolCallId: `tc-${i}`,
      toolName: "bash",
      args: { command: "echo progress" },
    });
  }
  if (opts.outputTokens !== undefined || !opts.fail) {
    lines.push({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: opts.fail ? "partial work" : "completed" }],
        stopReason: "stop",
        usage: { input: 20, output: opts.outputTokens ?? 4 },
      },
    });
  }
  if (!opts.fail) {
    lines.push({ type: "agent_end" });
  }
  const payload = JSON.stringify(lines);
  if (opts.fail) {
    return `
for (const line of ${payload}) process.stdout.write(JSON.stringify(line) + "\\n");
process.stderr.write("HTTP 500 internal server error / overloaded\\n");
process.exit(1);
`;
  }
  return `
for (const line of ${payload}) process.stdout.write(JSON.stringify(line) + "\\n");
process.exit(0);
`;
}

function scriptedRetryPrep(
  scripts: string[],
  overrides: Partial<PreparedRun> = {},
): PreparedRun & { calls: () => number } {
  let calls = 0;
  const base = fakePrep(scripts[0] ?? "process.exit(1);", "pi");
  const prep: PreparedRun & { calls: () => number } = {
    ...base,
    model: "model-a",
    maxRetries: 1,
    ...overrides,
    createCommand: () => {
      const index = Math.min(calls, scripts.length - 1);
      calls += 1;
      return [process.execPath, "-e", scripts[index]!];
    },
    calls: () => calls,
  };
  return prep;
}

function createRetryJob(manager: JobManager): Job {
  return manager.createJob({
    prompt: "retry session preservation test",
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "model-a",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
}

test("startJob restores productive session when same-worker retry fails with an empty stub session", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRetryJob(manager);
  const prep = scriptedRetryPrep([
    piSessionAttemptScript({
      sessionId: "sess-productive",
      toolCalls: 2,
      outputTokens: 12,
      fail: true,
    }),
    piSessionAttemptScript({
      sessionId: "sess-empty-stub",
      fail: true,
    }),
  ]);

  await manager.startJob(job, prep);

  assert.equal(prep.calls(), 2);
  assert.equal(job.status, "error");
  assert.equal(job.session_id, "sess-productive");
  const preserved = job.events.filter(
    (event) => event.kind === "status" && event.title === "Session preserved",
  );
  assert.equal(preserved.length, 1);
  assert.match(preserved[0]!.text, /sess-productive/);
  assert.equal(
    job.historySnapshot().session_id,
    "sess-productive",
    "history snapshot must keep the resumable session",
  );
  const sessionRecord = manager.sessions.get("sess-productive");
  assert.ok(sessionRecord, "session store must retain routing for restored session");
  assert.equal(sessionRecord!.model, "model-a");
  assert.equal(sessionRecord!.harness_id, undefined);
});

test("startJob prefers failed attempt with more work, breaks ties by earlier attempt, and ignores empty retries", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });

  // Attempt 0 has 0 work, Retry 1 has substantive work, Retry 2 is an empty stub.
  const job1 = createRetryJob(manager);
  const prep1 = scriptedRetryPrep(
    [
      piSessionAttemptScript({
        sessionId: "sess-empty-1",
        fail: true,
      }),
      piSessionAttemptScript({
        sessionId: "sess-more-work",
        toolCalls: 1,
        outputTokens: 3,
        fail: true,
      }),
      piSessionAttemptScript({
        sessionId: "sess-empty-2",
        fail: true,
      }),
    ],
    { maxRetries: 2 },
  );
  await manager.startJob(job1, prep1);
  assert.equal(prep1.calls(), 3);
  assert.equal(job1.status, "error");
  assert.equal(job1.session_id, "sess-more-work");
  assert.equal(
    job1.events.filter((e) => e.title === "Session preserved").length,
    1,
  );

  // Equal work score must keep the earlier session (strictly greater rule).
  const job2 = createRetryJob(manager);
  const prep2 = scriptedRetryPrep([
    piSessionAttemptScript({
      sessionId: "sess-first-equal",
      toolCalls: 1,
      fail: true,
    }),
    piSessionAttemptScript({
      sessionId: "sess-second-equal",
      toolCalls: 1,
      fail: true,
    }),
  ]);
  await manager.startJob(job2, prep2);
  assert.equal(job2.session_id, "sess-first-equal");

  // Retry emitting no session_id at all (null) must also preserve the earlier session.
  const job3 = createRetryJob(manager);
  const prep3 = scriptedRetryPrep([
    piSessionAttemptScript({
      sessionId: "sess-with-null-retry",
      toolCalls: 1,
      fail: true,
    }),
    piSessionAttemptScript({
      fail: true,
    }),
  ]);
  await manager.startJob(job3, prep3);
  assert.equal(job3.session_id, "sess-with-null-retry");
});

test("startJob keeps the successful retry's session and does not emit Session preserved", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRetryJob(manager);
  const prep = scriptedRetryPrep([
    piSessionAttemptScript({
      sessionId: "sess-productive",
      toolCalls: 2,
      outputTokens: 30,
      fail: true,
    }),
    piSessionAttemptScript({
      sessionId: "sess-success",
      outputTokens: 8,
      fail: false,
    }),
  ]);

  await manager.startJob(job, prep);

  assert.equal(prep.calls(), 2);
  assert.equal(job.status, "done");
  assert.equal(job.session_id, "sess-success");
  assert.equal(job.final_output, "completed");
  assert.ok(!job.events.some((event) => event.title === "Session preserved"));
});

test("startJob never restores a prior harness session after automatic fallback", async () => {
  for (const fallbackSessionId of [null, "sess-harness-b"] as const) {
    const manager = new JobManager({ env: {}, maxWorkers: 1 });
    const job = manager.createJob({
      prompt: "fallback must not cross-restore session",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "model-a",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    const fallbackScript = `
${fallbackSessionId ? `process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(fallbackSessionId)} }) + "\\n");` : ""}
process.stderr.write("HTTP 503 fallback overloaded\\n");
process.exit(1);
`;
    const fallbackPrep: PreparedRun = {
      ...fakePrep(fallbackScript, "codex"),
      harness_id: "codex",
      model: "model-b",
      originSandbox: "danger-full-access",
    };
    const primary = scriptedRetryPrep(
      [
        piSessionAttemptScript({
          sessionId: "sess-harness-a",
          toolCalls: 3,
          outputTokens: 25,
          fail: true,
        }),
      ],
      { maxRetries: 2, fallbackPrep: () => fallbackPrep },
    );

    await manager.startJob(job, primary);

    assert.equal(job.fallback_used, true);
    assert.equal(job.status, "error");
    assert.equal(job.harness_id, "codex");
    assert.equal(job.model, "model-b");
    assert.equal(job.session_id, fallbackSessionId);
    assert.notEqual(job.session_id, "sess-harness-a");
    assert.ok(!job.events.some((event) => event.title === "Session preserved"));
    const primaryRecord = manager.sessions.get("sess-harness-a");
    assert.ok(primaryRecord);
    assert.equal(primaryRecord!.model, "model-a");
  }
});

test("computeAttemptWorkScore counts only substantive kinds after attemptSeqStart across event trimming", () => {
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  const job = createRetryJob(manager);
  job.status = "running";
  // Fill the event buffer before capturing seqStart so front-eviction shifts indices.
  for (let i = 0; i < 10; i += 1) {
    job.addEvent("status", "pre", `pre-attempt ${i}`);
  }
  const attemptSeqStart = job.lastSeq;
  job.setUsage({ input_tokens: 50, output_tokens: 3 });
  // Emit non-substantive noise first to push subsequent substantive events into a
  // position where array-index slicing (events.length before cap) would miss them.
  for (let i = 0; i < MAX_EVENTS_PER_JOB; i += 1) {
    job.addEvent(i % 2 === 0 ? "error" : "message", "noise", `n${i}`);
  }
  job.addEvent("tool_call", "Tool call", "ls");
  job.addEvent("tool_result", "Tool result", "ok");
  job.addEvent("thinking", "Thinking", "thinking about next step");
  job.addEvent("error", "Worker error", "HTTP 500");
  job.addEvent("status", "Failed", "failed");

  assert.ok(job.events.length <= MAX_EVENTS_PER_JOB, "event cap trims array");
  assert.equal(job.events[0]!.seq > attemptSeqStart + 1, true);
  assert.equal(
    computeAttemptWorkScore(job, attemptSeqStart),
    3 * 1000 + 3,
  );
});
