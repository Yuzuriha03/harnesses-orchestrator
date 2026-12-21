import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JobManager, type Job } from "../src/jobs.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { runPreparedJob } from "../src/runner.ts";
import { probeHarness } from "../src/probe.ts";
import { discoverModels } from "../src/model-discovery.ts";
import {
  defaultUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type UserConfig,
} from "../src/user-config.ts";
import type { Backend, RunOutcome } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 4000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  } catch {
    // Best-effort cleanup for transient Windows file locks.
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const MOCK_ACP_AGENT = `
const fs = require("node:fs");
const logPath = process.env.MOCK_ACP_LOG || "";
const pidFile = process.env.MOCK_ACP_PID_FILE || "";
if (pidFile) {
  try { fs.writeFileSync(pidFile, String(process.pid), "utf8"); } catch {}
}
if (process.env.MOCK_ACP_STAY_ALIVE === "1") {
  setInterval(() => {}, 1000);
}
function log(entry) {
  if (!logPath) return;
  try { fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); } catch {}
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
let activePromptId = null;
function finishPrompt(promptId) {
  activePromptId = null;
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "mock thought" } } },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP" } } },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        kind: "read",
        title: "Read mock file",
        rawInput: { path: "mock.txt" },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        rawOutput: { text: "mock tool output" },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    id: promptId,
    result: { stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } },
  });
  if (process.env.MOCK_ACP_STAY_ALIVE !== "1") {
    setTimeout(() => process.exit(0), 20);
  }
}
function handle(msg) {
  log({ event: "recv", id: msg.id, method: msg.method, params: msg.params });
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "mock-session-1" } });
    return;
  }
  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params && msg.params.sessionId } });
    return;
  }
  if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    if (process.env.MOCK_ACP_HOLD_PROMPT === "1") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "waiting for cancel" } } },
      });
      return;
    }
    const permissionKind = process.env.MOCK_ACP_PERMISSION_KIND || "";
    if (permissionKind) {
      send({
        jsonrpc: "2.0",
        id: 900,
        method: "session/request_permission",
        params: {
          options: [
            { optionId: "allow-1", kind: "allow_once", name: "Allow" },
            { optionId: "reject-1", kind: "reject_once", name: "Reject" },
          ],
          toolCall: { kind: permissionKind, title: "Run command" },
        },
      });
      return;
    }
    finishPrompt(msg.id);
    return;
  }
  if (msg.method === "session/cancel") {
    log({ event: "cancel_received", sessionId: msg.params && msg.params.sessionId });
    if (activePromptId !== null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } });
      activePromptId = null;
    }
    return;
  }
  if (msg.id !== undefined && msg.result && msg.result.outcome) {
    log({ event: "permission_outcome", outcome: msg.result.outcome });
    if (activePromptId !== null) finishPrompt(activePromptId);
  }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\\n");
  while (index !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) {
      try { handle(JSON.parse(line)); } catch {}
    }
    index = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {
  log({ event: "stdin_end" });
  if (process.env.MOCK_ACP_EXIT_ON_STDIN_END === "1") process.exit(0);
});
`;

function makeMockAcpScript(dir: string): string {
  const scriptPath = path.join(dir, "mock-acp-agent.cjs");
  fs.writeFileSync(scriptPath, MOCK_ACP_AGENT, "utf8");
  return scriptPath;
}

function readLog(logPath: string): Array<Record<string, any>> {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function acpConfig(scriptPath: string): UserConfig {
  const config = defaultUserConfig({});
  config.harnesses["acp-mock"] = {
    id: "acp-mock",
    type: "acp",
    displayName: "Mock ACP",
    enabled: true,
    command: process.execPath,
    extraArgs: [scriptPath],
  };
  config.models.push({
    id: "acp-mock-model",
    label: "ACP · Mock",
    harness: "acp-mock",
    model: "acp-model",
    aliases: ["acp-mock-model"],
    role: "both",
  });
  return config;
}

function makeRunningJob(
  manager: JobManager,
  backend: Backend,
  harnessId: string,
  model: string,
  workdir: string,
  prompt = "test",
): Job {
  const job = manager.createJob({
    prompt,
    label: null,
    backend,
    harness_id: harnessId,
    model,
    reasoning_effort: null,
    workdir,
    worktree: null,
  });
  job.status = "running";
  return job;
}

function createFakeCli(dir: string, name: string, scriptBody: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const cliFile = path.join(dir, `${name}-cli.cjs`);
  fs.writeFileSync(cliFile, scriptBody, "utf8");
  if (process.platform === "win32") {
    const shim = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(
      shim,
      [
        "@ECHO off",
        "SET dp0=%~dp0",
        'if exist "%dp0%\\node.exe" ( set "_prog=%dp0%\\node.exe" ) else ( set "_prog=node" )',
        `"%_prog%" "%dp0%\\${path.basename(cliFile)}" %*`,
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    return shim;
  }
  const launcher = path.join(dir, name);
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cliFile)} "$@"\n`,
    "utf8",
  );
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

test("ACP end-to-end exec: initialize, session/new, set_model, prompt streaming, events, and clean exit with stay-alive server", async () => {
  const dir = tmpDir("harnesses-acp-exec-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const scriptPath = makeMockAcpScript(dir);
    const logPath = path.join(dir, "acp.log");
    const pidFile = path.join(dir, "acp.pid");
    const config = acpConfig(scriptPath);
    const prep = prepareExec(
      {
        prompt: "do mock work",
        harness: "acp-mock",
        model: "acp-model",
        workdir: dir,
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    prep.envOverrides = {
      ...(prep.envOverrides ?? {}),
      MOCK_ACP_LOG: logPath,
      MOCK_ACP_PID_FILE: pidFile,
      MOCK_ACP_STAY_ALIVE: "1",
    };
    const job = makeRunningJob(
      manager,
      "acp",
      "acp-mock",
      "acp-model",
      dir,
      "do mock work",
    );
    const started = Date.now();
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    assert.equal(outcome.finalOutput, "Hello ACP");
    assert.equal(outcome.error, null);
    assert.equal(job.session_id, "mock-session-1");
    assert.deepEqual(job.usage, { input_tokens: 3, output_tokens: 4 });
    assert.ok(Date.now() - started < 3000);

    const events = job.events;
    assert.ok(events.some((event) => event.kind === "thinking"));
    assert.ok(
      events.some(
        (event) => event.kind === "message" && event.text === "Hello ACP",
      ),
    );
    assert.ok(events.some((event) => event.kind === "tool_call"));
    assert.ok(
      events.some(
        (event) =>
          event.kind === "tool_result" && event.text === "mock tool output",
      ),
    );

    const log = readLog(logPath);
    const methods = log
      .filter((entry) => entry.event === "recv" && entry.method)
      .map((entry) => entry.method);
    assert.deepEqual(methods.slice(0, 4), [
      "initialize",
      "session/new",
      "session/set_model",
      "session/prompt",
    ]);
    const setModel = log.find((entry) => entry.method === "session/set_model");
    assert.equal(setModel?.params?.modelId, "acp-model");

    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 0);
    await waitFor(() => !isProcessAlive(pid), 3000);
  } finally {
    cleanupDir(dir);
  }
});

test("ACP end-to-end resume uses session/load with the explicit sessionId", async () => {
  const dir = tmpDir("harnesses-acp-resume-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const scriptPath = makeMockAcpScript(dir);
    const logPath = path.join(dir, "acp-resume.log");
    const config = acpConfig(scriptPath);
    const prep = prepareResume(
      {
        prompt: "continue work",
        harness: "acp-mock",
        model: "default",
        session_id: "resume-123",
        workdir: dir,
      },
      {},
      undefined,
      config,
    );
    prep.envOverrides = {
      ...(prep.envOverrides ?? {}),
      MOCK_ACP_LOG: logPath,
      MOCK_ACP_STAY_ALIVE: "1",
    };
    const job = makeRunningJob(
      manager,
      "acp",
      "acp-mock",
      "default",
      dir,
      "continue work",
    );
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    assert.equal(outcome.finalOutput, "Hello ACP");
    assert.equal(job.session_id, "resume-123");

    const log = readLog(logPath);
    const methods = log
      .filter((entry) => entry.event === "recv" && entry.method)
      .map((entry) => entry.method);
    assert.ok(methods.includes("session/load"));
    assert.ok(!methods.includes("session/new"));
    assert.ok(!methods.includes("session/set_model"));
    const load = log.find((entry) => entry.method === "session/load");
    assert.equal(load?.params?.sessionId, "resume-123");
  } finally {
    cleanupDir(dir);
  }
});

test("ACP sandbox read-only rejects execute permission requests cleanly", async () => {
  const dir = tmpDir("harnesses-acp-readonly-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const scriptPath = makeMockAcpScript(dir);
    const logPath = path.join(dir, "acp-readonly.log");
    const config = acpConfig(scriptPath);
    const prep = prepareExec(
      {
        prompt: "run command",
        harness: "acp-mock",
        model: "default",
        workdir: dir,
        sandbox: "read-only",
      },
      {},
      config,
    );
    prep.envOverrides = {
      ...(prep.envOverrides ?? {}),
      MOCK_ACP_LOG: logPath,
      MOCK_ACP_PERMISSION_KIND: "execute",
    };
    const job = makeRunningJob(
      manager,
      "acp",
      "acp-mock",
      "default",
      dir,
      "run command",
    );
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    const log = readLog(logPath);
    const permission = log.find((entry) => entry.event === "permission_outcome");
    assert.deepEqual(permission?.outcome, {
      outcome: "selected",
      optionId: "reject-1",
    });
  } finally {
    cleanupDir(dir);
  }
});

test("ACP sandbox danger-full-access approves execute permission requests", async () => {
  const dir = tmpDir("harnesses-acp-fullaccess-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const scriptPath = makeMockAcpScript(dir);
    const logPath = path.join(dir, "acp-full.log");
    const config = acpConfig(scriptPath);
    const prep = prepareExec(
      {
        prompt: "run command",
        harness: "acp-mock",
        model: "default",
        workdir: dir,
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    prep.envOverrides = {
      ...(prep.envOverrides ?? {}),
      MOCK_ACP_LOG: logPath,
      MOCK_ACP_PERMISSION_KIND: "execute",
    };
    const job = makeRunningJob(
      manager,
      "acp",
      "acp-mock",
      "default",
      dir,
      "run command",
    );
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    const log = readLog(logPath);
    const permission = log.find((entry) => entry.event === "permission_outcome");
    assert.deepEqual(permission?.outcome, {
      outcome: "selected",
      optionId: "allow-1",
    });
  } finally {
    cleanupDir(dir);
  }
});

test("ACP user cancel sends session/cancel and terminates the child promptly without leaking", async () => {
  const dir = tmpDir("harnesses-acp-cancel-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    const scriptPath = makeMockAcpScript(dir);
    const logPath = path.join(dir, "acp-cancel.log");
    const pidFile = path.join(dir, "acp-cancel.pid");
    const config = acpConfig(scriptPath);
    const prep = prepareExec(
      {
        prompt: "hold this prompt",
        harness: "acp-mock",
        model: "default",
        workdir: dir,
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    prep.envOverrides = {
      ...(prep.envOverrides ?? {}),
      MOCK_ACP_LOG: logPath,
      MOCK_ACP_PID_FILE: pidFile,
      MOCK_ACP_STAY_ALIVE: "1",
      MOCK_ACP_HOLD_PROMPT: "1",
    };
    const job = makeRunningJob(
      manager,
      "acp",
      "acp-mock",
      "default",
      dir,
      "hold this prompt",
    );
    const promise = runPreparedJob(job, prep, {});
    await waitFor(() => job.session_id === "mock-session-1");
    await waitFor(() =>
      readLog(logPath).some((entry) => entry.method === "session/prompt"),
    );
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(isProcessAlive(pid), true);

    const started = Date.now();
    job.cancelled = true;
    job.status = "cancelled";
    job.error = "Cancelled by user.";
    job.abort();
    const outcome: RunOutcome = await promise;
    assert.equal(outcome.isError, true);
    assert.match(outcome.error ?? "", /Cancelled/);
    assert.ok(Date.now() - started < 2000);

    const log = readLog(logPath);
    assert.ok(log.some((entry) => entry.event === "cancel_received"));
    const cancel = log.find((entry) => entry.event === "cancel_received");
    assert.equal(cancel?.sessionId, "mock-session-1");
    await waitFor(() => !isProcessAlive(pid), 3000);
  } finally {
    cleanupDir(dir);
  }
});

test("prepareExec and prepareResume wire all 8 new harness types", () => {
  const config = defaultUserConfig({});
  for (const id of [
    "copilot",
    "cursor",
    "qwen",
    "kimi",
    "droid",
    "amp",
    "goose",
  ] as const) {
    const harness = config.harnesses[id]!;
    harness.enabled = true;
    harness.command = process.execPath;
  }
  config.harnesses["acp-extra"] = {
    id: "acp-extra",
    type: "acp",
    displayName: "ACP Extra",
    enabled: true,
    command: process.execPath,
    extraArgs: ["--acp-extra"],
  };

  const workdir = process.cwd();
  const execBase = {
    prompt: "hello new harness",
    workdir,
    sandbox: "danger-full-access",
  } as const;

  const copilot = prepareExec(
    { ...execBase, harness: "copilot", prompt: "copilot prompt" },
    {},
    config,
  );
  assert.equal(copilot.backend, "copilot");
  assert.equal(copilot.promptMode, "arg");
  const copilotCmd = copilot.createCommand(null);
  assert.equal(copilotCmd[0], process.execPath);
  assert.ok(copilotCmd.includes("--allow-all"));
  assert.ok(copilotCmd.includes("copilot prompt"));

  const cursor = prepareExec({ ...execBase, harness: "cursor" }, {}, config);
  assert.equal(cursor.backend, "cursor");
  assert.equal(cursor.promptMode, "stdin");
  const cursorCmd = cursor.createCommand(null);
  assert.deepEqual(cursorCmd.slice(1, 4), [
    "-p",
    "--output-format",
    "stream-json",
  ]);
  assert.ok(cursorCmd.includes("--force"));
  assert.ok(cursorCmd.includes("disabled"));

  const qwen = prepareExec({ ...execBase, harness: "qwen" }, {}, config);
  assert.equal(qwen.backend, "qwen");
  assert.equal(qwen.promptMode, "stdin");
  const qwenCmd = qwen.createCommand(null);
  assert.ok(qwenCmd.includes("-p"));
  assert.equal(qwenCmd[qwenCmd.indexOf("-p") + 1], "");
  assert.ok(qwenCmd.includes("--yolo"));

  const kimi = prepareExec(
    { ...execBase, harness: "kimi", prompt: "kimi prompt" },
    {},
    config,
  );
  assert.equal(kimi.backend, "kimi");
  assert.equal(kimi.promptMode, "arg");
  const kimiCmd = kimi.createCommand(null);
  assert.ok(kimiCmd.includes("--print"));
  assert.equal(kimiCmd[kimiCmd.indexOf("--prompt") + 1], "kimi prompt");
  assert.ok(kimiCmd.includes("--yolo"));

  const droid = prepareExec({ ...execBase, harness: "droid" }, {}, config);
  assert.equal(droid.backend, "droid");
  assert.equal(droid.promptMode, "stdin");
  const droidCmd = droid.createCommand(null);
  assert.deepEqual(droidCmd.slice(1, 4), [
    "exec",
    "--output-format",
    "stream-json",
  ]);
  assert.ok(droidCmd.includes("--auto"));
  assert.equal(droidCmd[droidCmd.indexOf("--auto") + 1], "high");

  const amp = prepareExec({ ...execBase, harness: "amp" }, {}, config);
  assert.equal(amp.backend, "amp");
  assert.equal(amp.promptMode, "stdin");
  const ampCmd = amp.createCommand(null);
  assert.ok(ampCmd.includes("--execute"));
  assert.ok(ampCmd.includes("--dangerously-allow-all"));

  const goose = prepareExec({ ...execBase, harness: "goose" }, {}, config);
  assert.equal(goose.backend, "goose");
  assert.equal(goose.promptMode, "stdin");
  assert.equal(goose.envOverrides?.GOOSE_MODE, "auto");
  const gooseCmd = goose.createCommand(null);
  assert.ok(gooseCmd.includes("-i"));
  assert.equal(gooseCmd[gooseCmd.indexOf("-i") + 1], "-");

  const acp = prepareExec({ ...execBase, harness: "acp-extra" }, {}, config);
  assert.equal(acp.backend, "acp");
  assert.deepEqual(acp.createCommand(null), [process.execPath, "--acp-extra"]);

  const resumeBase = {
    prompt: "resume prompt",
    workdir,
    session_id: "sess-456",
    sandbox: "danger-full-access",
  } as const;

  const copilotResume = prepareResume(
    { ...resumeBase, harness: "copilot" },
    {},
    undefined,
    config,
  );
  assert.equal(copilotResume.promptMode, "arg");
  const copilotResumeCmd = copilotResume.createCommand(null);
  assert.equal(
    copilotResumeCmd[copilotResumeCmd.indexOf("--resume") + 1],
    "sess-456",
  );
  assert.ok(copilotResumeCmd.includes("resume prompt"));

  const cursorResume = prepareResume(
    { ...resumeBase, harness: "cursor" },
    {},
    undefined,
    config,
  );
  const cursorResumeCmd = cursorResume.createCommand(null);
  assert.equal(
    cursorResumeCmd[cursorResumeCmd.indexOf("--resume") + 1],
    "sess-456",
  );

  const qwenResume = prepareResume(
    { ...resumeBase, harness: "qwen" },
    {},
    undefined,
    config,
  );
  const qwenResumeCmd = qwenResume.createCommand(null);
  assert.equal(
    qwenResumeCmd[qwenResumeCmd.indexOf("--resume") + 1],
    "sess-456",
  );

  const kimiResume = prepareResume(
    { ...resumeBase, harness: "kimi" },
    {},
    undefined,
    config,
  );
  assert.equal(kimiResume.promptMode, "arg");
  const kimiResumeCmd = kimiResume.createCommand(null);
  assert.equal(
    kimiResumeCmd[kimiResumeCmd.indexOf("--session") + 1],
    "sess-456",
  );
  assert.ok(kimiResumeCmd.includes("resume prompt"));

  const droidResume = prepareResume(
    { ...resumeBase, harness: "droid" },
    {},
    undefined,
    config,
  );
  const droidResumeCmd = droidResume.createCommand(null);
  assert.equal(
    droidResumeCmd[droidResumeCmd.indexOf("--session-id") + 1],
    "sess-456",
  );

  const ampResume = prepareResume(
    { ...resumeBase, harness: "amp" },
    {},
    undefined,
    config,
  );
  const ampResumeCmd = ampResume.createCommand(null);
  assert.ok(ampResumeCmd.includes("threads"));
  assert.ok(ampResumeCmd.includes("continue"));
  assert.ok(ampResumeCmd.includes("sess-456"));

  const gooseResume = prepareResume(
    { ...resumeBase, harness: "goose" },
    {},
    undefined,
    config,
  );
  assert.equal(gooseResume.envOverrides?.GOOSE_MODE, "auto");
  const gooseResumeCmd = gooseResume.createCommand(null);
  assert.ok(gooseResumeCmd.includes("--resume"));
  assert.equal(
    gooseResumeCmd[gooseResumeCmd.indexOf("--name") + 1],
    "sess-456",
  );

  const acpResume = prepareResume(
    {
      prompt: "resume acp",
      workdir,
      session_id: "acp-session",
      harness: "acp-extra",
    },
    {},
    undefined,
    config,
  );
  assert.equal(acpResume.resumeSessionId, "acp-session");
  assert.deepEqual(acpResume.createCommand(null), [
    process.execPath,
    "--acp-extra",
  ]);
});

test("new harnesses enforce sandbox restrictions honestly and Droid requires a resume sessionId", () => {
  const config = defaultUserConfig({});
  for (const id of [
    "copilot",
    "cursor",
    "qwen",
    "kimi",
    "droid",
    "amp",
    "goose",
  ] as const) {
    const harness = config.harnesses[id]!;
    harness.enabled = true;
    harness.command = process.execPath;
  }
  config.harnesses["acp-check"] = {
    id: "acp-check",
    type: "acp",
    displayName: "ACP Check",
    enabled: true,
    command: process.execPath,
  };
  const workdir = process.cwd();

  for (const id of ["copilot", "kimi", "amp", "goose"] as const) {
    for (const sandbox of ["read-only", "workspace-write"] as const) {
      assert.throws(
        () =>
          prepareExec(
            { prompt: "x", harness: id, workdir, sandbox },
            {},
            config,
          ),
        /danger-full-access|allow-all|only supports|GOOSE_MODE/i,
      );
    }
  }

  for (const id of ["cursor", "qwen", "droid", "acp-check"] as const) {
    assert.doesNotThrow(() =>
      prepareExec(
        { prompt: "x", harness: id, workdir, sandbox: "read-only" },
        {},
        config,
      ),
    );
  }

  assert.throws(
    () =>
      prepareResume(
        { prompt: "continue", harness: "droid", workdir },
        {},
        undefined,
        config,
      ),
    /Droid CLI resume requires an explicit sessionId/,
  );
});

test("probeHarness reports Copilot stub shims as not installed and keeps normal CLIs installed", async () => {
  const dir = tmpDir("harnesses-new-probe-");
  try {
    const stub = createFakeCli(
      path.join(dir, "bin"),
      "copilot-stub",
      `process.stderr.write("GitHub Copilot CLI was not found. Run copilot in a terminal to install it.\\n");\nprocess.exit(1);\n`,
    );
    const stubHarness: HarnessConfig = {
      id: "copilot",
      type: "copilot",
      displayName: "GitHub Copilot CLI",
      enabled: true,
      command: stub,
    };
    const stubResult = await probeHarness(stubHarness, {});
    assert.equal(stubResult.installed, false);
    assert.match(String(stubResult.error), /was not found/i);

    const odd = createFakeCli(
      path.join(dir, "bin"),
      "odd-cli",
      `process.stderr.write("unexpected weird version failure\\n");\nprocess.exit(2);\n`,
    );
    const oddHarness: HarnessConfig = {
      id: "cursor",
      type: "cursor",
      displayName: "Cursor CLI",
      enabled: true,
      command: odd,
    };
    const oddResult = await probeHarness(oddHarness, {});
    assert.equal(oddResult.installed, true);
    assert.match(String(oddResult.error), /unexpected weird version failure/);
  } finally {
    cleanupDir(dir);
  }
});

test("discoverModels reads only safe model keys for new harnesses, never secrets, and returns empty for ACP", async () => {
  const dir = tmpDir("harnesses-new-discovery-");
  try {
    const home = path.join(dir, "home");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "appdata"),
      LOCALAPPDATA: path.join(home, "localappdata"),
      PATH: path.join(home, "empty-bin"),
      Path: path.join(home, "empty-bin"),
      path: path.join(home, "empty-bin"),
    };
    fs.mkdirSync(env.PATH!, { recursive: true });

    const writeFile = (rel: string, content: string): void => {
      const filePath = path.join(home, rel);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content, "utf8");
    };
    const secret = (name: string) => `SECRET_${name}_MARKER_987654`;
    writeFile(
      ".copilot/config.json",
      JSON.stringify({
        model: "copilot-custom",
        apiKey: secret("COPILOT"),
        authToken: secret("COPILOT_TOKEN"),
      }),
    );
    writeFile(
      ".cursor/cli-config.json",
      JSON.stringify({
        model: "cursor-custom",
        authInfo: { token: secret("CURSOR") },
      }),
    );
    writeFile(
      ".qwen/settings.json",
      JSON.stringify({
        model: { name: "qwen-custom" },
        env: { OPENAI_API_KEY: secret("QWEN") },
      }),
    );
    writeFile(
      ".kimi/config.toml",
      `model = "kimi-custom"\napi_key = "${secret("KIMI")}"\n`,
    );
    writeFile(
      ".factory/config.json",
      JSON.stringify({
        model: "droid-custom",
        apiKey: secret("DROID"),
      }),
    );
    writeFile(
      ".amp/config.json",
      JSON.stringify({
        model: "amp-custom",
        token: secret("AMP"),
      }),
    );
    writeFile(
      ".config/goose/config.yaml",
      [
        "GOOSE_MODEL: goose-custom",
        "GOOSE_PROVIDER: openai",
        `OPENAI_API_KEY: ${secret("GOOSE")}`,
      ].join("\n"),
    );

    const config = defaultUserConfig(env);
    for (const id of [
      "copilot",
      "cursor",
      "qwen",
      "kimi",
      "droid",
      "amp",
      "goose",
    ] as const) {
      config.harnesses[id]!.enabled = true;
      config.harnesses[id]!.command = path.join(home, "missing", id);
    }
    config.harnesses["acp-disc"] = {
      id: "acp-disc",
      type: "acp",
      displayName: "ACP Discovery",
      enabled: true,
      command: path.join(home, "missing", "acp"),
    };

    const result = await discoverModels(config, {
      harnessIds: [
        "copilot",
        "cursor",
        "qwen",
        "kimi",
        "droid",
        "amp",
        "goose",
        "acp-disc",
      ],
      env,
    });
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes("SECRET_"));
    assert.ok(!serialized.includes("MARKER_987654"));

    const modelsByHarness = new Map<string, string[]>();
    for (const model of result.models) {
      const list = modelsByHarness.get(model.harness) ?? [];
      list.push(model.model);
      modelsByHarness.set(model.harness, list);
    }
    assert.ok(modelsByHarness.get("copilot")?.includes("copilot-custom"));
    assert.ok(modelsByHarness.get("cursor")?.includes("cursor-custom"));
    assert.ok(modelsByHarness.get("qwen")?.includes("qwen-custom"));
    assert.ok(modelsByHarness.get("kimi")?.includes("kimi-custom"));
    assert.ok(modelsByHarness.get("droid")?.includes("droid-custom"));
    assert.ok(modelsByHarness.get("amp")?.includes("amp-custom"));
    assert.ok(modelsByHarness.get("goose")?.includes("goose-custom"));

    const acpSummary = result.harnesses.find(
      (entry) => entry.harness === "acp-disc",
    );
    assert.equal(acpSummary?.count, 0);
    assert.deepEqual(acpSummary?.sources, []);
    assert.equal(acpSummary?.error, null);
    assert.equal(
      result.models.some((model) => model.harness === "acp-disc"),
      false,
    );
  } finally {
    cleanupDir(dir);
  }
});

test("default config includes disabled new harnesses and default model profiles, and validates", () => {
  const config = defaultUserConfig({});
  for (const id of [
    "copilot",
    "cursor",
    "qwen",
    "kimi",
    "droid",
    "amp",
    "goose",
  ] as const) {
    assert.equal(config.harnesses[id]?.enabled, false);
  }
  assert.equal(config.harnesses.acp, undefined);
  assert.equal(config.models.find((m) => m.id === "copilot-default")?.label, "Copilot · Default");
  assert.equal(config.models.find((m) => m.id === "cursor-auto")?.model, "auto");
  assert.equal(config.models.find((m) => m.id === "qwen-coder")?.harness, "qwen");
  assert.equal(config.models.find((m) => m.id === "kimi-default")?.harness, "kimi");
  assert.deepEqual(config.models.find((m) => m.id === "droid-default")?.supportedEfforts, [
    "low",
    "medium",
    "high",
  ]);
  assert.equal(config.models.find((m) => m.id === "amp-smart")?.model, "smart");
  assert.equal(config.models.find((m) => m.id === "goose-default")?.harness, "goose");
  assert.deepEqual(validateUserConfig(config), config);
});
