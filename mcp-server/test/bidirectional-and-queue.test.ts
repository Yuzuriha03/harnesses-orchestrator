import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager, type Job } from "../src/jobs.ts";
import { prepareExec } from "../src/exec.ts";
import { runPreparedJob } from "../src/runner.ts";
import {
  LiveSessionPool,
  clearBidirectionalCapabilityCache,
  createStreamJsonSession,
  markBidirectionalUnsupported,
  probeBidirectionalCapability,
} from "../src/bidirectional/index.ts";
import { evaluateCanUseToolDecision } from "../src/bidirectional/stream-json.ts";
import { defaultUserConfig, type UserConfig } from "../src/user-config.ts";
import type {
  Backend,
  JsonRpcResponse,
  PreparedRun,
  RunOutcome,
  SandboxMode,
} from "../src/types.ts";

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

function readLog(logPath: string): Array<Record<string, any>> {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function writeScript(dir: string, name: string, content: string): string {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, content, "utf8");
  return scriptPath;
}

function makeHarnessLauncher(
  dir: string,
  name: string,
  scriptPath: string,
): string {
  if (process.platform === "win32") {
    const shim = path.join(dir, `${name}.cmd`);
    const rel = path.basename(scriptPath);
    fs.writeFileSync(
      shim,
      `@ECHO off\r\n"%~dp0\\${rel}" %*\r\n`,
      "utf8",
    );
    return shim;
  }
  const launcher = path.join(dir, `${name}.sh`);
  fs.writeFileSync(
    launcher,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    "utf8",
  );
  fs.chmodSync(launcher, 0o755);
  return launcher;
}

function saveHarnessConfig(
  server: OrchestratorServer,
  harnessId: string,
  launcherPath: string,
  mutate?: (config: UserConfig) => void,
): void {
  const config = server.configStore.getConfig();
  const existing = config.harnesses[harnessId];
  assert.ok(existing, `expected default harness ${harnessId}`);
  config.harnesses[harnessId] = {
    ...existing,
    enabled: true,
    command: launcherPath,
  };
  mutate?.(config);
  server.configStore.save(config);
}

function makeRunningJob(
  manager: JobManager,
  backend: Backend,
  harnessId: string,
  model: string,
  workdir: string,
  prompt: string,
  options: {
    sandbox?: SandboxMode;
    role?: "execution" | "advisor" | null;
    reasoningEffort?: string | null;
  } = {},
): Job {
  const job = manager.createJob({
    prompt,
    label: null,
    backend,
    harness_id: harnessId,
    model,
    reasoning_effort: options.reasoningEffort ?? null,
    workdir,
    worktree: null,
    originSandbox: options.sandbox ?? "read-only",
    role: options.role ?? null,
  });
  job.status = "running";
  return job;
}

// ---------------------------------------------------------------------------
// Mock scripts
// ---------------------------------------------------------------------------

const MOCK_PI_RPC = `
// runRpcMode get_state "rpc"
import fs from "node:fs";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionId = process.env.MOCK_SESSION_ID || "pi-rpc-sess-1";
log({ event: "start", args: process.argv.slice(2) });

let turnSeq = 0;
let active = null;

function finishTurn(turn, text, aborted) {
  if (!turn || turn.settled) return;
  turn.settled = true;
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: aborted ? "aborted" : "stop",
    },
  });
  send({ type: "agent_settled", ...(aborted ? { aborted: true } : {}) });
  if (active === turn) active = null;
}

function startPrompt(msg) {
  const prompt = typeof msg.message === "string" ? msg.message : "";
  const turn = {
    id: ++turnSeq,
    prompt,
    settled: false,
    waitingUi: false,
    hold: prompt.includes("HOLD"),
  };
  active = turn;
  log({ event: "prompt", turn: turn.id, prompt, hold: turn.hold });
  send({ type: "session", id: sessionId });
  send({ type: "response", id: msg.id, success: true, data: { disposition: "started" } });
  if (prompt.includes("UI_REQUEST")) {
    turn.waitingUi = true;
    log({ event: "ui_request_sent", turn: turn.id });
    send({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm?" });
    return;
  }
  if (turn.hold) {
    log({ event: "turn_waiting", turn: turn.id });
    return;
  }
  finishTurn(turn, "pi-rpc reply: " + prompt, false);
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "extension_ui_response") {
    log({ event: "extension_ui_response", id: msg.id, cancelled: msg.cancelled === true });
    if (active && active.waitingUi) {
      active.waitingUi = false;
      finishTurn(active, "pi-rpc reply after ui: " + active.prompt, false);
    }
    return;
  }
  switch (msg.type) {
    case "get_state":
      log({ event: "get_state" });
      send({ type: "response", id: msg.id, success: true, data: { sessionId } });
      return;
    case "set_model":
      log({ event: "set_model", provider: msg.provider, modelId: msg.modelId });
      send({ type: "response", id: msg.id, success: true });
      return;
    case "set_thinking_level":
      log({ event: "set_thinking_level", level: msg.level });
      send({ type: "response", id: msg.id, success: true });
      return;
    case "prompt":
      startPrompt(msg);
      return;
    case "steer":
      log({ event: "steer", message: msg.message, activeTurn: active ? active.id : null });
      send({ type: "response", id: msg.id, success: true });
      return;
    case "abort_bash":
      log({ event: "abort_bash" });
      return;
    case "abort":
      log({ event: "abort" });
      if (active && !active.settled) {
        finishTurn(active, "", true);
      }
      return;
    default:
      return;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch {}
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

const MOCK_PI_FALLBACK = `
// runRpcMode get_state "rpc"
import fs from "node:fs";

const args = process.argv.slice(2);
const logPath = process.env.MOCK_LOG || "";
if (logPath) {
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, event: "invoke", args }) + "\\n");
  } catch {}
}
const modeIdx = args.indexOf("--mode");
const mode = modeIdx !== -1 ? args[modeIdx + 1] : "";
if (mode === "rpc") {
  process.stderr.write("rpc handshake unavailable\\n");
  setTimeout(() => process.exit(2), 15);
} else {
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  send({ type: "session", id: "sess-oneshot-fallback" });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "oneshot fallback ok" }],
      stopReason: "stop",
    },
  });
  setTimeout(() => process.exit(0), 15);
}
`;

const MOCK_PI_MIDTURN_CRASH = `
// runRpcMode get_state "rpc"
import fs from "node:fs";

const args = process.argv.slice(2);
const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
log({ event: "invoke", args });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const modeIdx = args.indexOf("--mode");
const mode = modeIdx !== -1 ? args[modeIdx + 1] : "";

if (mode !== "rpc") {
  log({ event: "oneshot_invoked" });
  send({ type: "session", id: "sess-should-not-run" });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "one-shot must not run" }],
      stopReason: "stop",
    },
  });
  setTimeout(() => process.exit(0), 15);
} else {
  function handle(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "get_state":
        send({ type: "response", id: msg.id, success: true, data: { sessionId: "pi-crash-sess" } });
        return;
      case "set_model":
      case "set_thinking_level":
        send({ type: "response", id: msg.id, success: true });
        return;
      case "prompt":
        log({ event: "prompt" });
        send({ type: "response", id: msg.id, success: true, data: { disposition: "started" } });
        send({
          type: "tool_execution_start",
          toolCallId: "tc-1",
          toolName: "bash",
          args: { command: "echo hi" },
        });
        setTimeout(() => process.exit(1), 25);
        return;
      default:
        return;
    }
  }
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim()) {
        try {
          handle(JSON.parse(line));
        } catch {}
      }
      idx = buffer.indexOf("\\n");
    }
  });
}
`;

const MOCK_CODEX = `
// app-server thread/start
import fs from "node:fs";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notify = (method, params) =>
  send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
log({ event: "start", args: process.argv.slice(2) });

const threadId = "codex-thread-1";
let turnCounter = 0;
let currentTurn = null;
const pendingReverse = new Map();

function cumulativeUsage(seq) {
  if (seq <= 1) {
    return { inputTokens: 100, cachedInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 140 };
  }
  if (seq === 2) {
    return { inputTokens: 250, cachedInputTokens: 0, outputTokens: 90, reasoningOutputTokens: 0, totalTokens: 340 };
  }
  return { inputTokens: 300, cachedInputTokens: 0, outputTokens: 120, reasoningOutputTokens: 0, totalTokens: 420 };
}

function finishTurn(turn, text) {
  if (!turn || turn.settled) return;
  turn.settled = true;
  const itemId = "item-" + turn.seq;
  notify("item/agentMessage/delta", { itemId, delta: text });
  notify("item/completed", { item: { id: itemId, type: "agentMessage", text } });
  notify("thread/tokenUsage/updated", { tokenUsage: { total: cumulativeUsage(turn.seq) } });
  notify("turn/completed", { turn: { id: turn.id, status: "completed" } });
  if (currentTurn === turn) currentTurn = null;
}

function reverseRequest(id, method, params) {
  return new Promise((resolve) => {
    pendingReverse.set(String(id), { resolve, method, params });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function processApprovals(turn) {
  const inside = "inside.txt";
  const outside = "../outside.txt";
  const r1 = await reverseRequest(1001, "item/fileChange/requestApproval", { path: inside, prompt: turn.prompt });
  const r2 = await reverseRequest(1002, "item/fileChange/requestApproval", { path: outside, prompt: turn.prompt });
  const r3 = await reverseRequest(1003, "item/commandExecution/requestApproval", { command: "echo hi", prompt: turn.prompt });
  const r4 = await reverseRequest(1004, "item/fileChange/requestApproval", {
    patch: "*** Begin Patch\\n*** Update File: inside.txt\\n*** Move to: ../outside.txt\\n*** End Patch",
    prompt: turn.prompt,
  });
  log({ event: "approvals_done", prompt: turn.prompt, decisions: [r1, r2, r3, r4] });
  finishTurn(turn, "Codex approvals done");
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.method) {
    const method = msg.method;
    const id = msg.id;
    const params = msg.params || {};
    if (method === "initialize") {
      log({ event: "method", method });
      respond(id, { userAgent: "mock-codex" });
      return;
    }
    if (method === "initialized") {
      log({ event: "method", method });
      return;
    }
    if (method === "thread/start") {
      log({ event: "method", method });
      respond(id, { thread: { id: threadId } });
      return;
    }
    if (method === "thread/resume") {
      log({ event: "method", method, threadId: params.threadId });
      respond(id, { thread: { id: params.threadId || threadId } });
      return;
    }
    if (method === "turn/start") {
      const input = Array.isArray(params.input) ? params.input : [];
      const textPart = input.find((p) => p && p.type === "text");
      const prompt = textPart && typeof textPart.text === "string" ? textPart.text : "";
      const seq = ++turnCounter;
      const turn = { seq, id: "turn-" + seq, prompt, settled: false };
      currentTurn = turn;
      log({ event: "turn/start", turnId: turn.id, prompt });
      respond(id, { turn: { id: turn.id } });
      notify("turn/started", { turn: { id: turn.id } });
      if (prompt.includes("APPROVALS")) {
        void processApprovals(turn);
        return;
      }
      if (prompt.includes("HOLD")) {
        log({ event: "turn_waiting", turnId: turn.id, prompt });
        return;
      }
      finishTurn(turn, "Codex reply: " + prompt);
      return;
    }
    if (method === "turn/steer") {
      const input = Array.isArray(params.input) ? params.input : [];
      const textPart = input.find((p) => p && p.type === "text");
      const steerText = textPart && typeof textPart.text === "string" ? textPart.text : "";
      const turn = currentTurn;
      const expectedOk = Boolean(turn && params.expectedTurnId === turn.id);
      log({
        event: "steer",
        expectedTurnId: params.expectedTurnId,
        expectedOk,
        input: params.input,
        steerText,
      });
      respond(id, { accepted: true });
      if (turn && !turn.settled) {
        setTimeout(() => finishTurn(turn, "Codex steered: " + steerText), 15);
      }
      return;
    }
    if (method === "turn/interrupt") {
      log({ event: "interrupt", params });
      respond(id, {});
      return;
    }
    respond(id, {});
    return;
  }
  if (msg.id !== undefined && msg.id !== null && pendingReverse.has(String(msg.id))) {
    const entry = pendingReverse.get(String(msg.id));
    pendingReverse.delete(String(msg.id));
    const decision =
      msg.result && typeof msg.result === "object" ? msg.result.decision : undefined;
    log({
      event: "approval",
      id: msg.id,
      method: entry.method,
      params: entry.params,
      prompt: entry.params && entry.params.prompt,
      decision,
    });
    entry.resolve(msg.result || {});
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch {}
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

const MOCK_CLAUDE = `
// input-format control_request replay-user-messages permission-prompt-tool
import fs from "node:fs";
import path from "node:path";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
log({ event: "start", args: process.argv.slice(2) });

const sessionId = "claude-sess-1";
let turnSeq = 0;
let activeTurn = null;
const pendingControls = new Map();

function promptText(frame) {
  try {
    const content = frame.message && frame.message.content;
    if (Array.isArray(content)) {
      return content.map((part) => (part && part.text) || "").join("");
    }
  } catch {}
  return "";
}

function finishTurn(turn, text) {
  if (!turn || turn.settled) return;
  turn.settled = true;
  send({
    type: "result",
    subtype: "success",
    session_id: sessionId,
    result: text,
    usage: { input_tokens: 5, output_tokens: 3 },
  });
  if (activeTurn === turn) activeTurn = null;
}

function controlRequest(turn, requestId, toolName, input) {
  return new Promise((resolve) => {
    pendingControls.set(requestId, { resolve, toolName, input });
    send({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: toolName, input },
    });
  });
}

async function startTurn(frame) {
  const prompt = promptText(frame);
  const turn = { id: ++turnSeq, prompt, settled: false };
  activeTurn = turn;
  log({ event: "prompt", turn: turn.id, prompt });
  send({
    type: "user",
    session_id: sessionId,
    message: {
      role: "user",
      content: [{ type: "text", text: "REPLAY_ECHO_SHOULD_NOT_BE_ASSISTANT" }],
    },
  });
  if (prompt.includes("PERMISSIONS")) {
    const cwd = process.cwd();
    const inside = path.join(cwd, "inside.txt");
    const outside = path.join(path.dirname(cwd), "outside.txt");
    const r1 = await controlRequest(turn, "cr-1", "Edit", {
      file_path: inside,
      old_string: "a",
      new_string: "b",
    });
    const r2 = await controlRequest(turn, "cr-2", "Edit", {
      file_path: outside,
      old_string: "a",
      new_string: "b",
    });
    const r3 = await controlRequest(turn, "cr-3", "Bash", {
      command: "cat ../escape.txt",
    });
    log({ event: "permission_results", results: [r1, r2, r3] });
    finishTurn(turn, "Claude permissions done");
    return;
  }
  if (prompt.includes("HOLD")) {
    log({ event: "turn_waiting", turn: turn.id, prompt });
    return;
  }
  send({
    type: "assistant",
    session_id: sessionId,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Claude reply: " + prompt }],
    },
  });
  finishTurn(turn, "Claude reply: " + prompt);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) {
      idx = buffer.indexOf("\\n");
      continue;
    }
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      idx = buffer.indexOf("\\n");
      continue;
    }
    if (msg.type === "control_response") {
      const resp = msg.response || {};
      const reqId = resp.request_id;
      const entry = pendingControls.get(reqId);
      log({
        event: "control_response",
        request_id: reqId,
        response: resp.response,
      });
      if (entry) {
        pendingControls.delete(reqId);
        entry.resolve(resp.response);
      }
      idx = buffer.indexOf("\\n");
      continue;
    }
    if (msg.type === "user") {
      const prompt = promptText(msg);
      log({
        event: "user_frame",
        prompt,
        active: activeTurn ? activeTurn.id : null,
      });
      if (activeTurn && !activeTurn.settled) {
        log({ event: "steer", turn: activeTurn.id, prompt });
        send({
          type: "assistant",
          session_id: sessionId,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Claude steered: " + prompt }],
          },
        });
        finishTurn(activeTurn, "Claude steered: " + prompt);
      } else {
        void startTurn(msg);
      }
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

const MOCK_DROID = `
// stream-jsonrpc factoryApiVersion
import fs from "node:fs";
import path from "node:path";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const respond = (id, result) =>
  send({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", type: "response", id, result });
log({ event: "start", args: process.argv.slice(2) });

const sessionId = "droid-sess-1";
const pendingReverse = new Map();

function reverseRequest(id, method, params) {
  return new Promise((resolve) => {
    pendingReverse.set(String(id), { resolve, method, params });
    send({
      jsonrpc: "2.0",
      factoryApiVersion: "1.0.0",
      type: "request",
      id,
      method,
      params,
    });
  });
}

async function handleAddUserMessage(msg) {
  const prompt =
    msg.params && typeof msg.params.text === "string" ? msg.params.text : "";
  log({
    event: "add_user_message",
    prompt,
    sessionId: msg.params && msg.params.sessionId,
  });
  const cwd = process.cwd();
  const inside = path.join(cwd, "inside.txt");
  const outside = path.join(path.dirname(cwd), "outside.txt");
  const requests = [
    { id: 9001, params: { toolName: "read", kind: "read", prompt } },
    {
      id: 9002,
      params: {
        toolName: "edit",
        kind: "edit",
        input: { file_path: inside },
        prompt,
      },
    },
    {
      id: 9003,
      params: {
        toolName: "edit",
        kind: "edit",
        input: { file_path: outside },
        prompt,
      },
    },
    {
      id: 9004,
      params: {
        toolName: "bash",
        kind: "execute",
        input: { command: "echo hi" },
        prompt,
      },
    },
    {
      id: 9005,
      params: {
        toolName: "bash",
        kind: "execute",
        input: { command: "cat ../escape.txt" },
        prompt,
      },
    },
  ];
  for (const req of requests) {
    const result = await reverseRequest(
      req.id,
      "droid.request_permission",
      req.params,
    );
    log({
      event: "permission",
      prompt,
      id: req.id,
      params: req.params,
      result,
    });
  }
  respond(msg.id, { text: "Droid reply: " + prompt });
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.method) {
    if (msg.method === "droid.initialize_session") {
      log({
        event: "initialize_session",
        cwd: msg.params && msg.params.cwd,
      });
      respond(msg.id, { sessionId });
      return;
    }
    if (msg.method === "droid.load_session") {
      log({
        event: "load_session",
        sessionId: msg.params && msg.params.sessionId,
      });
      respond(msg.id, {
        sessionId: (msg.params && msg.params.sessionId) || sessionId,
      });
      return;
    }
    if (msg.method === "droid.add_user_message") {
      void handleAddUserMessage(msg);
      return;
    }
    if (msg.method === "droid.interrupt_session") {
      respond(msg.id, {});
      return;
    }
    respond(msg.id, {});
    return;
  }
  if (
    msg.id !== undefined &&
    msg.id !== null &&
    pendingReverse.has(String(msg.id))
  ) {
    const entry = pendingReverse.get(String(msg.id));
    pendingReverse.delete(String(msg.id));
    entry.resolve(msg.result || {});
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch {}
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

const MOCK_ACP = `
// --acp session/prompt
import fs from "node:fs";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const respond = (id, result) =>
  send({ jsonrpc: "2.0", id, result });
log({ event: "start", args: process.argv.slice(2) });

let activePromptId = null;
let sessionId = "acp-session-1";

function finishPrompt(id) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "ACP thinking" },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello ACP" },
      },
    },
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
  respond(id, {
    stopReason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 4 },
  });
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.method === "initialize") {
    respond(msg.id, { agentCapabilities: { loadSession: true } });
    return;
  }
  if (msg.method === "session/new") {
    respond(msg.id, { sessionId });
    return;
  }
  if (msg.method === "session/load") {
    sessionId = (msg.params && msg.params.sessionId) || sessionId;
    respond(msg.id, { sessionId });
    return;
  }
  if (msg.method === "session/set_model") {
    respond(msg.id, {});
    return;
  }
  if (msg.method === "session/prompt") {
    const prompt = Array.isArray(msg.params && msg.params.prompt)
      ? msg.params.prompt.map((p) => (p && p.text) || "").join("")
      : "";
    log({
      event: "prompt",
      sessionId: msg.params && msg.params.sessionId,
      prompt,
    });
    if (prompt.includes("HOLD")) {
      activePromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "ACP holding" },
          },
        },
      });
      return;
    }
    finishPrompt(msg.id);
    return;
  }
  if (msg.method === "session/cancel") {
    log({
      event: "cancel",
      sessionId: msg.params && msg.params.sessionId,
    });
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      respond(id, { stopReason: "cancelled" });
    }
    return;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch {}
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

const MOCK_ACP_FAIL_CLOSED = `
// --acp session/prompt
import fs from "node:fs";

const logPath = process.env.MOCK_LOG || "";
if (logPath) {
  try {
    fs.appendFileSync(
      logPath,
      JSON.stringify({ pid: process.pid, event: "invoke", args: process.argv.slice(2) }) + "\\n",
    );
  } catch {}
}
setTimeout(() => process.exit(1), 20);
`;

const MOCK_STREAM_BODY = `
import fs from "node:fs";

const logPath = process.env.MOCK_LOG || "";
function log(entry) {
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
  } catch {}
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sessionId = process.env.MOCK_SESSION_ID || "stream-sess-1";
log({ event: "start", args: process.argv.slice(2) });

function handle(msg) {
  if (!msg || typeof msg !== "object" || msg.type !== "user") return;
  const content =
    msg.message && Array.isArray(msg.message.content)
      ? msg.message.content
      : [];
  const prompt = content.map((part) => (part && part.text) || "").join("");
  log({ event: "prompt", prompt });
  send({
    type: "assistant",
    session_id: sessionId,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Stream reply: " + prompt }],
    },
  });
  send({
    type: "result",
    session_id: sessionId,
    subtype: "success",
    result: "Stream reply: " + prompt,
  });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (line.trim()) {
      try {
        handle(JSON.parse(line));
      } catch {}
    }
    idx = buffer.indexOf("\\n");
  }
});
process.stdin.on("end", () => {});
`;

// ---------------------------------------------------------------------------
// 1. Capability detection
// ---------------------------------------------------------------------------

test("capability detection: static JS inspection, legacy no-spawn, oneshot preference, and unsupported cache", () => {
  const dir = tmpDir("harnesses-cap-");
  try {
    clearBidirectionalCapabilityCache();
    const probe = (
      backend: Backend,
      scriptPath: string,
      transportPreference?: "auto" | "bidirectional" | "oneshot",
    ) =>
      probeBidirectionalCapability({
        backend,
        command: [process.execPath, scriptPath],
        resolvedPath: scriptPath,
        transportPreference,
      });

    const piRpcMode = writeScript(dir, "pi-rpcmode.mjs", "// runRpcMode\n");
    assert.deepEqual(probe("pi", piRpcMode), {
      protocol: "pi-rpc",
      modeArgs: ["--mode", "rpc"],
    });

    const piRpcLiteral = writeScript(
      dir,
      "pi-rpc-lit.mjs",
      'const mode = "rpc"; const state = "get_state";\n',
    );
    assert.deepEqual(probe("pi", piRpcLiteral), {
      protocol: "pi-rpc",
      modeArgs: ["--mode", "rpc"],
    });

    const codex = writeScript(
      dir,
      "codex.mjs",
      "// app-server thread/start\n",
    );
    assert.deepEqual(probe("codex", codex), {
      protocol: "codex-app-server",
      modeArgs: ["app-server", "--listen", "stdio://"],
    });

    const claude = writeScript(
      dir,
      "claude.mjs",
      "// input-format replay-user-messages permission-prompt-tool\n",
    );
    const claudeCap = probe("claude", claude);
    assert.ok(claudeCap);
    assert.equal(claudeCap.protocol, "claude-stream-json");
    assert.deepEqual(claudeCap.modeArgs, [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
    assert.deepEqual(claudeCap.features, {
      claudeReplayUserMessages: true,
      claudePermissionPromptsHost: false,
      claudePermissionPromptTool: true,
    });

    const qwen = writeScript(dir, "qwen.mjs", "// input-format\n");
    assert.deepEqual(probe("qwen", qwen), {
      protocol: "qwen-stream-json",
      modeArgs: [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
      ],
    });

    const amp = writeScript(dir, "amp.mjs", "// stream-json-input\n");
    assert.deepEqual(probe("amp", amp), {
      protocol: "amp-stream-json",
      modeArgs: ["--execute", "--stream-json", "--stream-json-input"],
    });

    const droid = writeScript(
      dir,
      "droid.mjs",
      "// stream-jsonrpc factoryApiVersion\n",
    );
    assert.deepEqual(probe("droid", droid), {
      protocol: "droid-jsonrpc",
      modeArgs: [
        "exec",
        "--input-format",
        "stream-jsonrpc",
        "--output-format",
        "stream-jsonrpc",
      ],
    });

    const geminiAcp = writeScript(dir, "gemini-acp.mjs", "// --acp\n");
    assert.deepEqual(probe("gemini", geminiAcp), {
      protocol: "acp",
      modeArgs: ["--acp"],
    });
    const geminiExperimental = writeScript(
      dir,
      "gemini-exp.mjs",
      "// --experimental-acp\n",
    );
    assert.deepEqual(probe("gemini", geminiExperimental), {
      protocol: "acp",
      modeArgs: ["--experimental-acp"],
    });

    const copilot = writeScript(dir, "copilot.mjs", "// --acp\n");
    assert.deepEqual(probe("copilot", copilot), {
      protocol: "acp",
      modeArgs: ["--acp", "--stdio"],
    });

    for (const backend of [
      "opencode",
      "cursor",
      "kimi",
      "goose",
    ] as const) {
      const script = writeScript(dir, `${backend}.mjs`, "// acp\n");
      assert.deepEqual(probe(backend, script), {
        protocol: "acp",
        modeArgs: ["acp"],
      });
    }

    const dsh = writeScript(dir, "dsh.mjs", "// dsh-acp\n");
    assert.deepEqual(probe("dsh", dsh), {
      protocol: "acp",
      modeArgs: ["acp"],
    });

    assert.deepEqual(probe("acp", path.join(dir, "missing.mjs")), {
      protocol: "acp",
      modeArgs: [],
    });

    // Legacy one-shot JS scripts must return null with zero child spawns.
    const spawnMarker = path.join(dir, "probe-spawned.flag");
    const legacy = writeScript(
      dir,
      "legacy.mjs",
      `import fs from "node:fs";\n` +
        `fs.writeFileSync(process.env.PROBE_SPAWN_MARKER, "spawned");\n` +
        `console.log("legacy one-shot");\n`,
    );
    const legacyCap = probeBidirectionalCapability({
      backend: "pi",
      command: [process.execPath, legacy],
      resolvedPath: legacy,
      env: { ...process.env, PROBE_SPAWN_MARKER: spawnMarker },
    });
    assert.equal(legacyCap, null);
    assert.equal(fs.existsSync(spawnMarker), false);

    // transportPreference: "oneshot" forces null even when markers exist.
    assert.equal(probe("pi", piRpcMode, "oneshot"), null);
    assert.equal(probe("claude", claude, "oneshot"), null);

    // markBidirectionalUnsupported suppresses detection until cache clear.
    const suppressTarget = writeScript(
      dir,
      "pi-suppress.mjs",
      "// runRpcMode\n",
    );
    assert.equal(probe("pi", suppressTarget)?.protocol, "pi-rpc");
    markBidirectionalUnsupported("pi", suppressTarget);
    assert.equal(probe("pi", suppressTarget), null);
    clearBidirectionalCapabilityCache();
    assert.equal(probe("pi", suppressTarget)?.protocol, "pi-rpc");
  } finally {
    clearBidirectionalCapabilityCache();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 2. Pi RPC
// ---------------------------------------------------------------------------

test("PiRpcSession: warm reuse across StartTask/WaitTasks and ResumeTask with extension_ui_request auto-cancel", async () => {
  const dir = tmpDir("harnesses-pi-rpc-reuse-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-pi-rpc.mjs", MOCK_PI_RPC);
  const logPath = path.join(dir, "pi-rpc.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: scriptPath,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "TURN_ONE UI_REQUEST",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: dir,
    });
    assert.notEqual(started.isError, true);
    const jobId = started.structuredContent.job_id as string;
    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [jobId],
      timeout_seconds: 5,
    });
    assert.notEqual(waited.isError, true);

    const job1 = server.manager.get(jobId);
    assert.ok(job1);
    assert.equal(job1.status, "done");
    assert.equal(job1.transport, "pi-rpc");
    assert.equal(job1.session_id, "pi-rpc-sess-1");
    assert.equal(
      job1.final_output,
      "pi-rpc reply after ui: TURN_ONE UI_REQUEST",
    );
    assert.equal(server.manager.sessionPool.size, 1);

    const log1 = readLog(logPath);
    assert.equal(
      log1.filter((entry) => entry.event === "start").length,
      1,
    );
    assert.equal(
      log1.filter((entry) => entry.event === "get_state").length,
      1,
    );
    const uiResponse = log1.find(
      (entry) => entry.event === "extension_ui_response",
    );
    assert.ok(uiResponse);
    assert.equal(uiResponse.cancelled, true);
    assert.equal(uiResponse.id, "ui-1");

    const resumed = await callTool(server, 3, "ResumeTask", {
      prompt: "TURN_TWO",
      session_id: "pi-rpc-sess-1",
    });
    assert.notEqual(resumed.isError, true);
    const job2Id = resumed.structuredContent.job_id as string;
    const job2 = server.manager.get(job2Id);
    assert.ok(job2);
    assert.equal(job2.status, "done");
    assert.equal(job2.transport, "pi-rpc");
    assert.equal(job2.session_id, "pi-rpc-sess-1");
    assert.equal(job2.final_output, "pi-rpc reply: TURN_TWO");
    assert.equal(server.manager.sessionPool.size, 1);

    const log2 = readLog(logPath);
    const starts = log2.filter((entry) => entry.event === "start");
    assert.equal(starts.length, 1, "must not spawn a second Pi RPC process");
    const prompts = log2.filter((entry) => entry.event === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.pid, prompts[1]?.pid);
    assert.equal(prompts[0]?.pid, starts[0]?.pid);
    assert.equal(
      log2.filter((entry) => entry.event === "get_state").length,
      1,
    );
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("PiRpcSession: live SteerTask(mode=steer) returns steered_live and sends steer on stdin", async () => {
  const dir = tmpDir("harnesses-pi-rpc-steer-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-pi-rpc.mjs", MOCK_PI_RPC);
  const logPath = path.join(dir, "pi-rpc-steer.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: scriptPath,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "HOLD steer turn",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(
      () =>
        job.status === "running" &&
        job.session_id === "pi-rpc-sess-1" &&
        readLog(logPath).some((entry) => entry.event === "turn_waiting"),
    );
    await delay(30);

    const instruction = "live instruction\n" + "x".repeat(20_000) + " end";
    const steered = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: instruction,
      mode: "steer",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "steered_live");
    assert.equal(payload.mode, "steer");
    assert.equal(payload.delivery, "live");
    assert.equal(payload.job_id, jobId);
    assert.equal(payload.steered_live_count, 1);
    assert.equal(payload.queued_count, 0);
    assert.equal(payload.job.steered_live_count, 1);
    assert.equal(job.steered_live_count, 1);
    assert.ok(
      job.events.some(
        (event) =>
          event.kind === "status" && event.title === "Live steer injected" && event.text === instruction,
      ),
    );

    const log = readLog(logPath);
    const promptEntry = log.find((entry) => entry.event === "prompt");
    const steerEntry = log.find((entry) => entry.event === "steer");
    assert.ok(promptEntry);
    assert.ok(steerEntry);
    assert.equal(steerEntry.message, instruction);
    assert.equal(steerEntry.activeTurn, 1);
    assert.equal(steerEntry.pid, promptEntry.pid);

    await callTool(server, 3, "app_cancel_job", { job_id: jobId });
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("PiRpcSession: interrupt preserves warm session and resumes replacement on the exact same PID", async () => {
  const dir = tmpDir("harnesses-pi-rpc-interrupt-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-pi-rpc.mjs", MOCK_PI_RPC);
  const logPath = path.join(dir, "pi-rpc-interrupt.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: scriptPath,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "HOLD interrupt turn",
      harness: "pi",
      model: "pi-default",
      sandbox: "read-only",
      workdir: dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const original = server.manager.get(jobId);
    assert.ok(original);
    await waitFor(
      () =>
        original.status === "running" &&
        original.session_id === "pi-rpc-sess-1" &&
        readLog(logPath).some((entry) => entry.event === "turn_waiting"),
    );
    const pid = Number(
      readLog(logPath).find((entry) => entry.event === "prompt")?.pid,
    );
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(isProcessAlive(pid), true);
    await delay(30);

    const steered = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "replacement after interrupt",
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
    assert.equal(original.steered_to_job_id, nextId);

    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    assert.equal(nextJob.steered_from_job_id, jobId);
    await waitFor(() => nextJob.status === "done");
    assert.equal(nextJob.session_id, "pi-rpc-sess-1");
    assert.equal(
      nextJob.final_output,
      "pi-rpc reply: replacement after interrupt",
    );
    assert.equal(nextJob.label, "steered-interrupt");
    assert.equal(isProcessAlive(pid), true, "warm child must remain alive");
    assert.equal(server.manager.sessionPool.size, 1);

    const log = readLog(logPath);
    assert.equal(
      log.filter((entry) => entry.event === "start").length,
      1,
      "replacement turn must not spawn a second process",
    );
    const prompts = log.filter((entry) => entry.event === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.pid, pid);
    assert.equal(prompts[1]?.pid, pid);
    assert.equal(prompts[1]?.prompt, "replacement after interrupt");
    assert.ok(log.some((entry) => entry.event === "abort"));
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 3. Codex app-server
// ---------------------------------------------------------------------------

test("CodexAppServerSession: warm reuse, per-turn token delta, and live turn/steer", async () => {
  const dir = tmpDir("harnesses-codex-reuse-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-codex.mjs", MOCK_CODEX);
  const launcher = makeHarnessLauncher(dir, "codex", scriptPath);
  const logPath = path.join(dir, "codex.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "codex", launcher);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "CODEX_TURN_ONE",
      harness: "codex",
      model: "codex-default",
      sandbox: "workspace-write",
      workdir: dir,
    });
    assert.notEqual(started.isError, true);
    const job1Id = started.structuredContent.job_id as string;
    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [job1Id],
      timeout_seconds: 5,
    });
    assert.notEqual(waited.isError, true);

    const job1 = server.manager.get(job1Id);
    assert.ok(job1);
    assert.equal(job1.status, "done");
    assert.equal(job1.transport, "codex-app-server");
    assert.equal(job1.session_id, "codex-thread-1");
    assert.equal(job1.final_output, "Codex reply: CODEX_TURN_ONE");
    assert.equal(job1.usage?.input_tokens, 100);
    assert.equal(job1.usage?.output_tokens, 40);
    assert.equal(job1.usage?.total_tokens, 140);

    const log1 = readLog(logPath);
    assert.equal(log1.filter((entry) => entry.event === "start").length, 1);
    assert.equal(
      log1.filter((entry) => entry.event === "method" && entry.method === "thread/start")
        .length,
      1,
    );

    const resumed = await callTool(server, 3, "ResumeTask", {
      prompt: "HOLD CODEX_TURN_TWO",
      session_id: "codex-thread-1",
      async: true,
    });
    assert.notEqual(resumed.isError, true);
    const job2Id = resumed.structuredContent.job_id as string;
    const job2 = server.manager.get(job2Id);
    assert.ok(job2);
    await waitFor(
      () =>
        job2.status === "running" &&
        job2.session_id === "codex-thread-1" &&
        readLog(logPath).some(
          (entry) =>
            entry.event === "turn_waiting" &&
            entry.prompt === "HOLD CODEX_TURN_TWO",
        ),
    );
    await delay(30);

    const steered = await callTool(server, 4, "SteerTask", {
      job_id: job2Id,
      prompt: "live codex steer",
      mode: "steer",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "steered_live");
    assert.equal(payload.mode, "steer");
    assert.equal(payload.delivery, "live");
    assert.equal(payload.steered_live_count, 1);
    assert.equal(job2.steered_live_count, 1);

    await waitFor(() => job2.status === "done");
    assert.equal(job2.transport, "codex-app-server");
    assert.equal(job2.session_id, "codex-thread-1");
    assert.equal(job2.final_output, "Codex steered: live codex steer");
    // Turn 2 cumulative usage was 250 in / 90 out; the job must record the delta.
    assert.equal(job2.usage?.input_tokens, 150);
    assert.equal(job2.usage?.output_tokens, 50);
    assert.equal(job2.usage?.total_tokens, 200);
    assert.notEqual(job2.usage?.input_tokens, 250);
    assert.notEqual(job2.usage?.output_tokens, 90);

    const log2 = readLog(logPath);
    const starts = log2.filter((entry) => entry.event === "start");
    assert.equal(starts.length, 1, "must not spawn a second Codex process");
    const turnStarts = log2.filter((entry) => entry.event === "turn/start");
    assert.equal(turnStarts.length, 2);
    assert.equal(turnStarts[0]?.pid, turnStarts[1]?.pid);
    assert.equal(
      log2.filter((entry) => entry.event === "method" && entry.method === "initialize")
        .length,
      1,
    );
    assert.equal(
      log2.filter((entry) => entry.event === "method" && entry.method === "thread/start")
        .length,
      1,
    );
    const steerEntry = log2.find((entry) => entry.event === "steer");
    assert.ok(steerEntry);
    assert.equal(steerEntry.expectedOk, true);
    assert.equal(steerEntry.expectedTurnId, "turn-2");
    assert.equal(steerEntry.pid, turnStarts[0]?.pid);
    assert.deepEqual(steerEntry.input, [
      { type: "text", text: "live codex steer", text_elements: [] },
    ]);
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("CodexAppServerSession: sandbox approval decisions under read-only and workspace-write", async () => {
  const dir = tmpDir("harnesses-codex-approvals-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-codex.mjs", MOCK_CODEX);
  const launcher = makeHarnessLauncher(dir, "codex", scriptPath);
  const logPath = path.join(dir, "codex-approvals.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "codex", launcher);
    const readOnly = await callTool(server, 1, "RunTask", {
      prompt: "APPROVALS read-only",
      harness: "codex",
      model: "codex-default",
      sandbox: "read-only",
      workdir: dir,
    });
    assert.notEqual(readOnly.isError, true);
    assert.equal(readOnly.structuredContent.job.status, "done");
    assert.equal(readOnly.structuredContent.job.final_output, "Codex approvals done");

    const workspace = await callTool(server, 2, "RunTask", {
      prompt: "APPROVALS workspace-write",
      harness: "codex",
      model: "codex-default",
      sandbox: "workspace-write",
      workdir: dir,
    });
    assert.notEqual(workspace.isError, true);
    assert.equal(workspace.structuredContent.job.status, "done");
    assert.equal(workspace.structuredContent.job.final_output, "Codex approvals done");

    const log = readLog(logPath);
    const approvals = log.filter((entry) => entry.event === "approval");

    const readOnlyEntries = approvals.filter(
      (entry) => entry.prompt === "APPROVALS read-only",
    );
    assert.equal(readOnlyEntries.length, 4);
    const roFileInside = readOnlyEntries.find(
      (entry) =>
        entry.method === "item/fileChange/requestApproval" &&
        entry.params?.path === "inside.txt",
    );
    const roFileOutside = readOnlyEntries.find(
      (entry) =>
        entry.method === "item/fileChange/requestApproval" &&
        entry.params?.path === "../outside.txt",
    );
    const roCommand = readOnlyEntries.find(
      (entry) => entry.method === "item/commandExecution/requestApproval",
    );
    const roMovePatch = readOnlyEntries.find(
      (entry) => typeof entry.params?.patch === "string",
    );
    assert.equal(roFileInside?.decision, "decline");
    assert.equal(roFileOutside?.decision, "decline");
    assert.equal(roCommand?.decision, "decline");
    assert.equal(roMovePatch?.decision, "decline");

    const workspaceEntries = approvals.filter(
      (entry) => entry.prompt === "APPROVALS workspace-write",
    );
    assert.equal(workspaceEntries.length, 4);
    const wsFileInside = workspaceEntries.find(
      (entry) =>
        entry.method === "item/fileChange/requestApproval" &&
        entry.params?.path === "inside.txt",
    );
    const wsFileOutside = workspaceEntries.find(
      (entry) =>
        entry.method === "item/fileChange/requestApproval" &&
        entry.params?.path === "../outside.txt",
    );
    const wsCommand = workspaceEntries.find(
      (entry) => entry.method === "item/commandExecution/requestApproval",
    );
    const wsMovePatch = workspaceEntries.find(
      (entry) => typeof entry.params?.patch === "string",
    );
    assert.equal(wsFileInside?.decision, "accept");
    assert.equal(wsFileOutside?.decision, "decline");
    assert.equal(wsCommand?.decision, "decline");
    assert.equal(wsMovePatch?.decision, "decline");
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. Stream JSON (Claude/Qwen/Amp) and Droid JSON-RPC
// ---------------------------------------------------------------------------

test("StreamJsonSession (claude): replay-user-message ignored, tool permission decisions, PID reuse, and live steer", async () => {
  const dir = tmpDir("harnesses-claude-stream-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-claude.mjs", MOCK_CLAUDE);
  const launcher = makeHarnessLauncher(dir, "claude", scriptPath);
  const logPath = path.join(dir, "claude.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "claude", launcher);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "PERMISSIONS check",
      harness: "claude",
      model: "claude-sonnet",
      sandbox: "workspace-write",
      workdir: dir,
    });
    assert.notEqual(started.isError, true);
    const job1Id = started.structuredContent.job_id as string;
    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [job1Id],
      timeout_seconds: 5,
    });
    assert.notEqual(waited.isError, true);

    const job1 = server.manager.get(job1Id);
    assert.ok(job1);
    assert.equal(job1.status, "done");
    assert.equal(job1.transport, "claude-stream-json");
    assert.equal(job1.session_id, "claude-sess-1");
    assert.equal(job1.final_output, "Claude permissions done");
    assert.equal(
      job1.events.some((event) =>
        `${event.title} ${event.text}`.includes("REPLAY_ECHO_SHOULD_NOT_BE_ASSISTANT"),
      ),
      false,
      "echoed replay user frame must not become assistant output",
    );

    const log1 = readLog(logPath);
    const responses = new Map(
      log1
        .filter((entry) => entry.event === "control_response")
        .map((entry) => [entry.request_id, entry.response]),
    );
    const insideAllow = responses.get("cr-1");
    assert.equal(insideAllow?.behavior, "allow");
    assert.equal(
      path.resolve(insideAllow?.updatedInput?.file_path),
      path.resolve(dir, "inside.txt"),
    );
    assert.equal(responses.get("cr-2")?.behavior, "deny");
    assert.equal(responses.get("cr-3")?.behavior, "deny");

    const resumed = await callTool(server, 3, "ResumeTask", {
      prompt: "HOLD live claude",
      session_id: "claude-sess-1",
      async: true,
    });
    assert.notEqual(resumed.isError, true);
    const job2Id = resumed.structuredContent.job_id as string;
    const job2 = server.manager.get(job2Id);
    assert.ok(job2);
    await waitFor(
      () =>
        job2.status === "running" &&
        readLog(logPath).some(
          (entry) =>
            entry.event === "turn_waiting" && entry.prompt === "HOLD live claude",
        ),
    );
    await delay(30);

    const steered = await callTool(server, 4, "SteerTask", {
      job_id: job2Id,
      prompt: "claude live steer",
      mode: "steer",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "steered_live");
    assert.equal(payload.delivery, "live");
    assert.equal(payload.steered_live_count, 1);

    await waitFor(() => job2.status === "done");
    assert.equal(job2.transport, "claude-stream-json");
    assert.equal(job2.session_id, "claude-sess-1");
    assert.equal(job2.final_output, "Claude steered: claude live steer");

    const log2 = readLog(logPath);
    const starts = log2.filter((entry) => entry.event === "start");
    assert.equal(starts.length, 1, "must not spawn a second Claude process");
    const prompts = log2.filter((entry) => entry.event === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.pid, prompts[1]?.pid);
    const steerEntry = log2.find((entry) => entry.event === "steer");
    assert.ok(steerEntry);
    assert.equal(steerEntry.prompt, "claude live steer");
    assert.equal(steerEntry.pid, prompts[0]?.pid);
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("StreamJsonSession (qwen/amp) completes multi-turn sessions on the same process", async () => {
  const dir = tmpDir("harnesses-qwen-amp-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    for (const [protocol, marker] of [
      ["qwen-stream-json", "// input-format\n"],
      ["amp-stream-json", "// stream-json-input\n"],
    ] as const) {
      const scriptPath = writeScript(
        dir,
        `mock-${protocol}.mjs`,
        marker + MOCK_STREAM_BODY,
      );
      const logPath = path.join(dir, `${protocol}.log`);
      const session = createStreamJsonSession({
        command: [process.execPath, scriptPath],
        cwd: dir,
        env: { ...process.env, MOCK_LOG: logPath },
        protocol,
      });
      try {
        const makePrep = (prompt: string, resumeSessionId: string | null): PreparedRun =>
          ({
            backend: protocol === "qwen-stream-json" ? "qwen" : "amp",
            harness_id: protocol === "qwen-stream-json" ? "qwen" : "amp",
            model: "default",
            reasoning_effort: null,
            prompt,
            label: null,
            workdir: dir,
            worktree: null,
            cwd: dir,
            sandbox: "read-only",
            resumeSessionId,
            createCommand: () => [],
          }) as PreparedRun;

        const job1 = makeRunningJob(
          manager,
          protocol === "qwen-stream-json" ? "qwen" : "amp",
          protocol === "qwen-stream-json" ? "qwen" : "amp",
          "default",
          dir,
          `${protocol} turn one`,
        );
        const result1 = await session.runTurn(job1, makePrep(`${protocol} turn one`, null));
        assert.equal(result1.isError, false, result1.error ?? "");
        assert.equal(result1.finalOutput, `Stream reply: ${protocol} turn one`);
        assert.equal(session.sessionId, "stream-sess-1");

        const job2 = makeRunningJob(
          manager,
          protocol === "qwen-stream-json" ? "qwen" : "amp",
          protocol === "qwen-stream-json" ? "qwen" : "amp",
          "default",
          dir,
          `${protocol} turn two`,
        );
        const result2 = await session.runTurn(
          job2,
          makePrep(`${protocol} turn two`, "stream-sess-1"),
        );
        assert.equal(result2.isError, false, result2.error ?? "");
        assert.equal(job2.session_id, "stream-sess-1");
        assert.equal(result2.finalOutput, `Stream reply: ${protocol} turn two`);

        const log = readLog(logPath);
        assert.equal(log.filter((entry) => entry.event === "start").length, 1);
        const prompts = log.filter((entry) => entry.event === "prompt");
        assert.equal(prompts.length, 2);
        assert.equal(prompts[0]?.pid, prompts[1]?.pid);
      } finally {
        await session.close(2000);
      }
    }
  } finally {
    await manager.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("DroidJsonRpcSession: initialize, permission sandbox enforcement, and multi-turn completion on the same PID", async () => {
  const dir = tmpDir("harnesses-droid-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-droid.mjs", MOCK_DROID);
  const launcher = makeHarnessLauncher(dir, "droid", scriptPath);
  const logPath = path.join(dir, "droid.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "droid", launcher);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "DROID_TURN_1",
      harness: "droid",
      model: "droid-default",
      sandbox: "workspace-write",
      workdir: dir,
    });
    assert.notEqual(started.isError, true);
    const job1Id = started.structuredContent.job_id as string;
    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [job1Id],
      timeout_seconds: 5,
    });
    assert.notEqual(waited.isError, true);

    const job1 = server.manager.get(job1Id);
    assert.ok(job1);
    assert.equal(job1.status, "done");
    assert.equal(job1.transport, "droid-jsonrpc");
    assert.equal(job1.session_id, "droid-sess-1");
    assert.equal(job1.final_output, "Droid reply: DROID_TURN_1");

    const log1 = readLog(logPath);
    assert.equal(
      log1.filter((entry) => entry.event === "initialize_session").length,
      1,
    );
    const turn1Perms = log1.filter(
      (entry) => entry.event === "permission" && entry.prompt === "DROID_TURN_1",
    );
    assert.equal(turn1Perms.length, 5);
    const permById = new Map(turn1Perms.map((entry) => [entry.id, entry.result]));
    assert.equal(permById.get(9001)?.allowed, true); // read
    assert.equal(permById.get(9002)?.allowed, true); // in-cwd edit
    assert.equal(permById.get(9003)?.allowed, false); // out-of-cwd edit
    assert.equal(permById.get(9004)?.allowed, true); // workspace bash
    assert.equal(permById.get(9005)?.allowed, false); // escaping bash

    const resumed = await callTool(server, 3, "ResumeTask", {
      prompt: "DROID_TURN_2",
      session_id: "droid-sess-1",
    });
    assert.notEqual(resumed.isError, true);
    const job2Id = resumed.structuredContent.job_id as string;
    const job2 = server.manager.get(job2Id);
    assert.ok(job2);
    assert.equal(job2.status, "done");
    assert.equal(job2.transport, "droid-jsonrpc");
    assert.equal(job2.session_id, "droid-sess-1");
    assert.equal(job2.final_output, "Droid reply: DROID_TURN_2");

    const log2 = readLog(logPath);
    assert.equal(
      log2.filter((entry) => entry.event === "initialize_session").length,
      1,
      "resumed Droid turn must reuse the warm process",
    );
    const userMessages = log2.filter(
      (entry) => entry.event === "add_user_message",
    );
    assert.equal(userMessages.length, 2);
    assert.equal(userMessages[0]?.pid, userMessages[1]?.pid);
    assert.equal(userMessages[1]?.prompt, "DROID_TURN_2");

    // Read-only sandbox denies write/execute permissions while allowing reads.
    const readOnly = await callTool(server, 4, "RunTask", {
      prompt: "DROID_READONLY",
      harness: "droid",
      model: "droid-default",
      sandbox: "read-only",
      workdir: dir,
    });
    assert.notEqual(readOnly.isError, true);
    assert.equal(readOnly.structuredContent.job.final_output, "Droid reply: DROID_READONLY");
    const log3 = readLog(logPath);
    const readOnlyPerms = log3.filter(
      (entry) => entry.event === "permission" && entry.prompt === "DROID_READONLY",
    );
    assert.equal(readOnlyPerms.length, 5);
    const roById = new Map(readOnlyPerms.map((entry) => [entry.id, entry.result]));
    assert.equal(roById.get(9001)?.allowed, true); // read allowed
    assert.equal(roById.get(9002)?.allowed, false); // edit denied
    assert.equal(roById.get(9003)?.allowed, false); // edit denied
    assert.equal(roById.get(9004)?.allowed, false); // execute denied
    assert.equal(roById.get(9005)?.allowed, false); // execute denied
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. ACP persistent session, sandbox unlock, fallback, fail-closed
// ---------------------------------------------------------------------------

test("AcpPersistentSession: ACP capability unlocks read-only/workspace-write prepareExec and reuses PID across turns", async () => {
  const dir = tmpDir("harnesses-acp-reuse-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-acp.mjs", MOCK_ACP);
  const launcher = makeHarnessLauncher(dir, "copilot", scriptPath);
  const logPath = path.join(dir, "acp.log");

  // prepareExec succeeds with strict sandboxes when ACP is detected.
  const config = defaultUserConfig({});
  config.harnesses.copilot = {
    ...config.harnesses.copilot!,
    enabled: true,
    command: launcher,
  };
  for (const sandbox of ["read-only", "workspace-write"] as const) {
    const prep = prepareExec(
      {
        prompt: "acp prep",
        harness: "copilot",
        model: "copilot-default",
        sandbox,
        workdir: dir,
      },
      {},
      config,
    );
    assert.equal(prep.bidirectional?.protocol, "acp");
    const command = prep.bidirectional!.createCommand();
    assert.ok(command.includes("--acp"));
    assert.ok(command.includes("--stdio"));
  }

  // One-shot Copilot still rejects strict sandboxes.
  const oneShotScript = writeScript(
    dir,
    "oneshot-copilot.mjs",
    'console.log("one-shot copilot");\n',
  );
  const oneShotLauncher = makeHarnessLauncher(
    dir,
    "copilot-oneshot",
    oneShotScript,
  );
  const oneShotConfig = defaultUserConfig({});
  oneShotConfig.harnesses.copilot = {
    ...oneShotConfig.harnesses.copilot!,
    enabled: true,
    command: oneShotLauncher,
  };
  assert.throws(
    () =>
      prepareExec(
        {
          prompt: "one-shot",
          harness: "copilot",
          model: "copilot-default",
          sandbox: "read-only",
          workdir: dir,
        },
        {},
        oneShotConfig,
      ),
    /Copilot CLI headless mode requires --allow-all|cannot enforce sandbox/i,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "copilot", launcher);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "ACP_TURN_ONE",
      harness: "copilot",
      model: "copilot-default",
      sandbox: "read-only",
      workdir: dir,
    });
    assert.notEqual(started.isError, true);
    const job1Id = started.structuredContent.job_id as string;
    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [job1Id],
      timeout_seconds: 5,
    });
    assert.notEqual(waited.isError, true);
    const job1 = server.manager.get(job1Id);
    assert.ok(job1);
    assert.equal(job1.status, "done");
    assert.equal(job1.transport, "acp");
    assert.equal(job1.session_id, "acp-session-1");
    assert.equal(job1.final_output, "Hello ACP");

    const resumed = await callTool(server, 3, "ResumeTask", {
      prompt: "ACP_TURN_TWO",
      session_id: "acp-session-1",
    });
    assert.notEqual(resumed.isError, true);
    const job2Id = resumed.structuredContent.job_id as string;
    const job2 = server.manager.get(job2Id);
    assert.ok(job2);
    assert.equal(job2.status, "done");
    assert.equal(job2.transport, "acp");
    assert.equal(job2.session_id, "acp-session-1");
    assert.equal(job2.final_output, "Hello ACP");

    const log = readLog(logPath);
    assert.equal(log.filter((entry) => entry.event === "start").length, 1);
    const prompts = log.filter((entry) => entry.event === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.pid, prompts[1]?.pid);
    assert.equal(prompts[0]?.sessionId, "acp-session-1");
    assert.equal(prompts[1]?.sessionId, "acp-session-1");
    assert.equal(prompts[1]?.prompt, "ACP_TURN_TWO");
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("AcpPersistentSession: SteerTask(mode=steer) mid-turn falls back to front-of-queue ahead of existing follow-up", async () => {
  const dir = tmpDir("harnesses-acp-queue-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const scriptPath = writeScript(dir, "mock-acp.mjs", MOCK_ACP);
  const launcher = makeHarnessLauncher(dir, "copilot", scriptPath);
  const logPath = path.join(dir, "acp-queue.log");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    saveHarnessConfig(server, "copilot", launcher);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "HOLD acp turn",
      harness: "copilot",
      model: "copilot-default",
      sandbox: "read-only",
      workdir: dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(
      () =>
        job.status === "running" &&
        job.session_id === "acp-session-1" &&
        readLog(logPath).some(
          (entry) =>
            entry.event === "prompt" && entry.prompt === "HOLD acp turn",
        ),
    );
    assert.equal(job.liveTurnHandle?.supportsLiveSteer, false);

    const existing = await callTool(server, 2, "SteerTask", {
      job_id: jobId,
      prompt: "existing followup",
      mode: "followup",
    });
    assert.notEqual(existing.isError, true);
    assert.equal(existing.structuredContent.status, "queued_followup");

    const steered = await callTool(server, 3, "SteerTask", {
      job_id: jobId,
      prompt: "front steer",
      mode: "steer",
    });
    assert.notEqual(steered.isError, true);
    const payload = steered.structuredContent;
    assert.equal(payload.status, "queued_front");
    assert.equal(payload.mode, "steer");
    assert.equal(payload.delivery, "queued_front");
    assert.equal(payload.followup.index, 0);
    assert.equal(payload.queued_count, 2);
    assert.deepEqual(
      payload.queued_followups.map((item: any) => item.prompt),
      ["front steer", "existing followup"],
    );
    assert.deepEqual(
      payload.queued_followups.map((item: any) => item.index),
      [0, 1],
    );
    assert.equal(job.pendingFollowups[0]?.prompt, "front steer");
    assert.equal(job.pendingFollowups[1]?.prompt, "existing followup");

    const detail = await callTool(server, 4, "app_get_job", { job_id: jobId });
    assert.deepEqual(
      detail.structuredContent.job.queued_followups.map((item: any) => item.prompt),
      ["front steer", "existing followup"],
    );

    await callTool(server, 5, "app_cancel_job", { job_id: jobId });
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("Copilot read-only ACP handshake failure fails closed instead of falling back to one-shot --allow-all", async () => {
  const dir = tmpDir("harnesses-acp-failclosed-");
  const scriptPath = writeScript(dir, "mock-acp-fail.mjs", MOCK_ACP_FAIL_CLOSED);
  const launcher = makeHarnessLauncher(dir, "copilot-fail", scriptPath);
  const logPath = path.join(dir, "fail-closed.log");
  const config = defaultUserConfig({});
  config.harnesses.copilot = {
    ...config.harnesses.copilot!,
    enabled: true,
    command: launcher,
    env: { MOCK_LOG: logPath },
  };
  const env: NodeJS.ProcessEnv = { ...process.env };
  const prep = prepareExec(
    {
      prompt: "fail closed",
      harness: "copilot",
      model: "copilot-default",
      sandbox: "read-only",
      workdir: dir,
    },
    env,
    config,
  );
  assert.equal(prep.bidirectional?.protocol, "acp");
  const manager = new JobManager({ env, maxWorkers: 1 });
  try {
    const job = makeRunningJob(
      manager,
      "copilot",
      "copilot",
      "default",
      dir,
      "fail closed",
      { sandbox: "read-only" },
    );
    const outcome: RunOutcome = await runPreparedJob(job, prep, env);
    assert.equal(outcome.isError, true);
    assert.match(
      outcome.error ?? "",
      /Copilot CLI headless mode requires --allow-all|cannot enforce sandbox 'read-only'/i,
    );
    assert.equal(outcome.transport, "acp");
    assert.equal(
      job.events.some((event) => event.title === "Protocol fallback"),
      false,
    );
    const log = readLog(logPath);
    assert.equal(log.length, 1, "must not invoke a one-shot --allow-all fallback");
    const args = log[0]?.args as string[];
    assert.ok(args.includes("--acp"));
    assert.ok(!args.includes("--allow-all"));
  } finally {
    await manager.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("pre-turn bidirectional failure falls back to one-shot and caches unsupported; mid-turn tool_call crash does not fall back", async () => {
  const dir = tmpDir("harnesses-fallback-");
  const manager = new JobManager({ env: {}, maxWorkers: 1 });
  try {
    // Case 1: pre-turn handshake failure -> automatic one-shot fallback.
    const fallbackScript = writeScript(
      dir,
      "mock-pi-fallback.mjs",
      MOCK_PI_FALLBACK,
    );
    const fallbackLog = path.join(dir, "fallback.log");
    const fallbackEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CLI_JS: fallbackScript,
      MOCK_LOG: fallbackLog,
    };
    const fallbackConfig = defaultUserConfig({});
    const fallbackPrep = prepareExec(
      {
        prompt: "fallback please",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: dir,
      },
      fallbackEnv,
      fallbackConfig,
    );
    assert.equal(fallbackPrep.bidirectional?.protocol, "pi-rpc");
    const fallbackJob = makeRunningJob(
      manager,
      "pi",
      "pi",
      "default",
      dir,
      "fallback please",
      { sandbox: "read-only", reasoningEffort: "high" },
    );
    const outcome = await runPreparedJob(fallbackJob, fallbackPrep, fallbackEnv);
    assert.equal(outcome.isError, false, outcome.error ?? "");
    assert.equal(outcome.finalOutput, "oneshot fallback ok");
    assert.equal(outcome.transport, "one-shot");
    assert.equal(outcome.protocolFallbackUsed, true);
    assert.equal(fallbackJob.transport, "one-shot");
    assert.ok(
      fallbackJob.events.some(
        (event) =>
          event.kind === "status" && event.title === "Protocol fallback",
      ),
    );
    const fallbackInvocations = readLog(fallbackLog);
    assert.equal(fallbackInvocations.length, 2);
    assert.ok(fallbackInvocations[0]?.args.includes("--mode"));
    assert.equal(
      fallbackInvocations[0]?.args[
        fallbackInvocations[0]?.args.indexOf("--mode") + 1
      ],
      "rpc",
    );
    assert.equal(
      fallbackInvocations[1]?.args[
        fallbackInvocations[1]?.args.indexOf("--mode") + 1
      ],
      "json",
    );

    // markBidirectionalUnsupported cache must now suppress detection.
    clearBidirectionalCapabilityCache();
    assert.equal(
      probeBidirectionalCapability({
        backend: "pi",
        command: [process.execPath, fallbackScript],
        resolvedPath: fallbackScript,
        env: fallbackEnv,
      })?.protocol,
      "pi-rpc",
    );
    // Re-run the fallback to populate the runtime unsupported cache, then verify.
    const secondJob = makeRunningJob(
      manager,
      "pi",
      "pi",
      "default",
      dir,
      "fallback again",
      { sandbox: "read-only", reasoningEffort: "high" },
    );
    const secondPrep = prepareExec(
      {
        prompt: "fallback again",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: dir,
      },
      fallbackEnv,
      fallbackConfig,
    );
    assert.equal(secondPrep.bidirectional?.protocol, "pi-rpc");
    const secondOutcome = await runPreparedJob(
      secondJob,
      secondPrep,
      fallbackEnv,
    );
    assert.equal(secondOutcome.transport, "one-shot");
    assert.equal(
      probeBidirectionalCapability({
        backend: "pi",
        command: [process.execPath, fallbackScript],
        resolvedPath: fallbackScript,
        env: fallbackEnv,
      }),
      null,
    );
    const afterMarkPrep = prepareExec(
      {
        prompt: "after mark",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: dir,
      },
      fallbackEnv,
      fallbackConfig,
    );
    assert.equal(afterMarkPrep.bidirectional, null);
    clearBidirectionalCapabilityCache();

    // Case 2: crash after emitting tool_call must NOT fall back to one-shot.
    const crashScript = writeScript(
      dir,
      "mock-pi-crash.mjs",
      MOCK_PI_MIDTURN_CRASH,
    );
    const crashLog = path.join(dir, "crash.log");
    const crashEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CLI_JS: crashScript,
      MOCK_LOG: crashLog,
    };
    const crashConfig = defaultUserConfig({});
    const crashPrep = prepareExec(
      {
        prompt: "crash mid-turn",
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
        workdir: dir,
      },
      crashEnv,
      crashConfig,
    );
    assert.equal(crashPrep.bidirectional?.protocol, "pi-rpc");
    const crashJob = makeRunningJob(
      manager,
      "pi",
      "pi",
      "default",
      dir,
      "crash mid-turn",
      { sandbox: "read-only", reasoningEffort: "high" },
    );
    const crashOutcome = await runPreparedJob(crashJob, crashPrep, crashEnv);
    assert.equal(crashOutcome.isError, true);
    assert.equal(crashOutcome.transport, "pi-rpc");
    assert.notEqual(crashOutcome.protocolFallbackUsed, true);
    assert.equal(crashJob.transport, "pi-rpc");
    assert.ok(
      crashJob.events.some((event) => event.kind === "tool_call"),
      "tool_call activity should have been emitted before the crash",
    );
    assert.equal(
      crashJob.events.some(
        (event) =>
          event.kind === "status" && event.title === "Protocol fallback",
      ),
      false,
    );
    const crashLogEntries = readLog(crashLog);
    assert.equal(
      crashLogEntries.filter((entry) => entry.event === "invoke").length,
      1,
      "one-shot retry must not run",
    );
    assert.equal(
      crashLogEntries.filter((entry) => entry.event === "prompt").length,
      1,
    );
    assert.equal(
      crashLogEntries.some((entry) => entry.event === "oneshot_invoked"),
      false,
    );
  } finally {
    clearBidirectionalCapabilityCache();
    await manager.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. LiveSessionPool + SteerTask queue management
// ---------------------------------------------------------------------------

test("LiveSessionPool LRU evicts oldest idle session and never evicts checked-out active sessions", async () => {
  const pool = new LiveSessionPool({ maxIdleSessions: 2 });
  const makeSession = (id: string) => {
    const child = new EventEmitter() as any;
    child.pid = 1000;
    const session = {
      protocol: "pi-rpc" as const,
      supportsLiveSteer: true,
      child,
      sessionId: id,
      closed: false,
      isAlive() {
        return !this.closed;
      },
      canReuseFor() {
        return true;
      },
      async runTurn() {
        return {
          finalOutput: null,
          error: null,
          isError: false,
          exitCode: 0,
        };
      },
      async steerLive() {
        return false;
      },
      async interruptTurn() {
        return true;
      },
      async close() {
        if (this.closed) return;
        this.closed = true;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      },
    };
    return session;
  };

  const s1 = makeSession("s1");
  const s2 = makeSession("s2");
  const s3 = makeSession("s3");
  const s4 = makeSession("s4");
  const s5 = makeSession("s5");

  try {
    await pool.checkin("h", "s1", s1 as any);
    await pool.checkin("h", "s2", s2 as any);
    assert.equal(pool.size, 2);
    assert.equal(s1.closed, false);
    assert.equal(s2.closed, false);

    // Third idle session evicts and terminates the oldest idle (s1).
    await pool.checkin("h", "s3", s3 as any);
    assert.equal(pool.size, 2);
    assert.equal(s1.closed, true);
    assert.equal(s2.closed, false);
    assert.equal(s3.closed, false);

    // Check out s2 (active); it must not be evicted while checked out.
    const active = pool.checkout("h", "s2");
    assert.equal(active, s2);
    assert.equal(pool.size, 1);
    assert.equal(s2.closed, false);

    await pool.checkin("h", "s4", s4 as any);
    assert.equal(pool.size, 2);
    assert.equal(s3.closed, false);
    assert.equal(s4.closed, false);

    await pool.checkin("h", "s5", s5 as any);
    assert.equal(pool.size, 2);
    assert.equal(s3.closed, true);
    assert.equal(s4.closed, false);
    assert.equal(s5.closed, false);
    assert.equal(s2.closed, false, "checked-out active session must not be evicted");

    await pool.closeAll(1000);
    assert.equal(pool.size, 0);
    assert.equal(s4.closed, true);
    assert.equal(s5.closed, true);
  } finally {
    await pool.closeAll(1000);
  }
});

test("SteerTask/app_steer_job queue management: edit/remove/replace/clear, redaction, and CheckTasks omission", async () => {
  const dir = tmpDir("harnesses-queue-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const secret = "QUEUE_SECRET_TOKEN_123456";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    API_TOKEN: secret,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 2,
    disableHistory: true,
    disableLiveSignals: true,
  });
  try {
    const job = server.manager.createJob({
      prompt: "main queue task",
      label: "queue-job",
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: "high",
      workdir: dir,
      worktree: null,
      originSandbox: "read-only",
    });
    job.status = "running";
    job.session_id = "sess-queue";
    const jobId = job.job_id;

    // Queue A, B (via app_steer_job), C.
    const qA = await callTool(server, 1, "SteerTask", {
      job_id: jobId,
      prompt: "A",
      mode: "followup",
    });
    assert.notEqual(qA.isError, true);
    assert.equal(qA.structuredContent.status, "queued_followup");
    assert.equal(qA.structuredContent.followup.index, 0);
    const idA = qA.structuredContent.followup.followup_id as string;
    assert.ok(idA);

    const qB = await callTool(server, 2, "app_steer_job", {
      job_id: jobId,
      prompt: "B",
      mode: "followup",
    });
    assert.notEqual(qB.isError, true);
    assert.equal(qB.structuredContent.followup.index, 1);
    const idB = qB.structuredContent.followup.followup_id as string;
    assert.ok(idB);

    const qC = await callTool(server, 3, "SteerTask", {
      job_id: jobId,
      prompt: "C",
      mode: "followup",
    });
    assert.notEqual(qC.isError, true);
    assert.equal(qC.structuredContent.followup.index, 2);
    assert.equal(qC.structuredContent.queued_count, 3);
    const idC = qC.structuredContent.followup.followup_id as string;
    assert.ok(idC);

    const detail1 = await callTool(server, 4, "app_get_job", { job_id: jobId });
    const views1 = detail1.structuredContent.job.queued_followups as any[];
    assert.deepEqual(
      views1.map((item) => item.prompt),
      ["A", "B", "C"],
    );
    assert.deepEqual(
      views1.map((item) => item.index),
      [0, 1, 2],
    );
    assert.deepEqual(
      views1.map((item) => item.followup_id),
      [idA, idB, idC],
    );

    const check1 = await callTool(server, 5, "CheckTasks", {
      job_ids: [jobId],
    });
    const checkViews1 = check1.structuredContent.jobs[0].queued_followups as any[];
    assert.deepEqual(
      checkViews1.map((item) => item.prompt),
      ["A", "B", "C"],
    );
    assert.deepEqual(
      checkViews1.map((item) => item.index),
      [0, 1, 2],
    );

    // edit_followup by followup_id updates fields and moves to front.
    const edited = await callTool(server, 6, "SteerTask", {
      job_id: jobId,
      mode: "edit_followup",
      followup_id: idB,
      prompt: "B edited",
      reasoning_effort: "low",
      label: "edited-label",
      new_index: 0,
    });
    assert.notEqual(edited.isError, true);
    assert.equal(edited.structuredContent.status, "queue_updated");
    assert.equal(edited.structuredContent.followup.prompt, "B edited");
    assert.equal(edited.structuredContent.followup.reasoning_effort, "low");
    assert.equal(edited.structuredContent.followup.label, "edited-label");
    assert.equal(edited.structuredContent.followup.index, 0);
    assert.deepEqual(
      job.pendingFollowups.map((item) => item.prompt),
      ["B edited", "A", "C"],
    );

    // edit_followup by followup_index reorders to the end.
    const reordered = await callTool(server, 7, "app_steer_job", {
      job_id: jobId,
      mode: "edit_followup",
      followup_index: 0,
      new_index: 2,
    });
    assert.notEqual(reordered.isError, true);
    assert.equal(reordered.structuredContent.followup.index, 2);
    assert.equal(reordered.structuredContent.followup.prompt, "B edited");
    assert.deepEqual(
      job.pendingFollowups.map((item) => item.prompt),
      ["A", "C", "B edited"],
    );

    // remove_followup by followup_id.
    const removedById = await callTool(server, 8, "SteerTask", {
      job_id: jobId,
      mode: "remove_followup",
      followup_id: idA,
    });
    assert.notEqual(removedById.isError, true);
    assert.equal(removedById.structuredContent.removed_followup.prompt, "A");
    assert.equal(removedById.structuredContent.queued_count, 2);
    assert.deepEqual(
      job.pendingFollowups.map((item) => item.prompt),
      ["C", "B edited"],
    );

    // remove_followup by followup_index.
    const removedByIndex = await callTool(server, 9, "SteerTask", {
      job_id: jobId,
      mode: "remove_followup",
      followup_index: 0,
    });
    assert.notEqual(removedByIndex.isError, true);
    assert.equal(removedByIndex.structuredContent.removed_followup.prompt, "C");
    assert.equal(removedByIndex.structuredContent.queued_count, 1);
    assert.deepEqual(
      job.pendingFollowups.map((item) => item.prompt),
      ["B edited"],
    );

    // replace_queue with a fresh ordered list.
    const replaced = await callTool(server, 10, "SteerTask", {
      job_id: jobId,
      mode: "replace_queue",
      queue: [
        { prompt: "X", reasoning_effort: "low", label: "x-label" },
        { prompt: "Y" },
      ],
    });
    assert.notEqual(replaced.isError, true);
    assert.equal(replaced.structuredContent.status, "queue_updated");
    assert.equal(replaced.structuredContent.queued_count, 2);
    assert.deepEqual(
      replaced.structuredContent.queued_followups.map((item: any) => item.prompt),
      ["X", "Y"],
    );
    assert.deepEqual(
      replaced.structuredContent.queued_followups.map((item: any) => item.index),
      [0, 1],
    );
    assert.ok(
      replaced.structuredContent.queued_followups.every(
        (item: any) => typeof item.followup_id === "string" && item.followup_id,
      ),
    );

    // replace_queue with [] empties the queue.
    const emptied = await callTool(server, 11, "app_steer_job", {
      job_id: jobId,
      mode: "replace_queue",
      queue: [],
    });
    assert.notEqual(emptied.isError, true);
    assert.equal(emptied.structuredContent.queued_count, 0);
    assert.deepEqual(emptied.structuredContent.queued_followups, []);
    const detailEmpty = await callTool(server, 12, "app_get_job", {
      job_id: jobId,
    });
    assert.deepEqual(detailEmpty.structuredContent.job.queued_followups, []);

    // clear_queue clears remaining items and returns cleared_count.
    await callTool(server, 13, "SteerTask", {
      job_id: jobId,
      prompt: "clear me 1",
      mode: "followup",
    });
    await callTool(server, 14, "SteerTask", {
      job_id: jobId,
      prompt: "clear me 2",
      mode: "followup",
    });
    const cleared = await callTool(server, 15, "SteerTask", {
      job_id: jobId,
      mode: "clear_queue",
    });
    assert.notEqual(cleared.isError, true);
    assert.equal(cleared.structuredContent.status, "queue_cleared");
    assert.equal(cleared.structuredContent.cleared_count, 2);
    assert.equal(cleared.structuredContent.queued_count, 0);
    assert.deepEqual(cleared.structuredContent.queued_followups, []);

    // CheckTasks omits queued_followups when the queue is empty.
    const checkEmpty = await callTool(server, 16, "CheckTasks", {
      job_ids: [jobId],
    });
    const emptySummary = checkEmpty.structuredContent.jobs[0];
    assert.equal(
      Object.prototype.hasOwnProperty.call(emptySummary, "queued_followups"),
      false,
    );

    // Secret redaction in CheckTasks queued_followups.
    await callTool(server, 17, "SteerTask", {
      job_id: jobId,
      prompt: `use secret ${secret}`,
      label: `label ${secret}`,
      mode: "followup",
    });
    const checkRedacted = await callTool(server, 18, "CheckTasks", {
      job_ids: [jobId],
    });
    const redactedQueued =
      checkRedacted.structuredContent.jobs[0].queued_followups;
    assert.equal(redactedQueued.length, 1);
    assert.ok(redactedQueued[0].prompt.includes("[REDACTED]"));
    assert.equal(redactedQueued[0].prompt.includes(secret), false);
    assert.equal(redactedQueued[0].label.includes(secret), false);
    assert.equal(JSON.stringify(checkRedacted).includes(secret), false);
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("inherited gates and merged edits reject before changing a running or queued job", async () => {
  const dir = tmpDir("harnesses-inherited-effort-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
  try {
    for (const status of ["queued", "running"] as const) {
      const job = makeRunningJob(server.manager, "codex", "codex", "gpt-5.4", dir, "original", {
        reasoningEffort: "max",
      });
      job.status = status;
      if (status === "running") job.setSessionId("gated-session");
      const steer = (request: Record<string, unknown>) =>
        callTool(server, 1, "SteerTask", { job_id: job.job_id, ...request });
      const accepted = await steer({
        mode: "followup", prompt: "keep me", reasoning_effort: "max", allow_user_gated_effort: true,
      });
      assert.notEqual(accepted.isError, true);
      const before = structuredClone(job.pendingFollowups);
      for (const request of [
        { mode: "interrupt", prompt: "replace" },
        { mode: "interrupt", prompt: "replace", preserve_queue: true },
        { mode: "followup", prompt: "inherited" },
        { mode: "steer", prompt: "inherited" },
        { mode: "replace_queue", queue: [{ prompt: "inherited" }] },
        { mode: "edit_followup", followup_index: 0, prompt: "changed", allow_user_gated_effort: false },
      ]) {
        const result = await steer(request);
        assert.equal(result.isError, true, request.mode);
        assert.match(result.content[0].text, /user-gated/);
        assert.equal(job.status, status);
        assert.equal(job.cancelled, false);
        assert.deepEqual(job.pendingFollowups, before);
      }
      const edit = await steer({ mode: "edit_followup", followup_index: 0, prompt: "authorized edit" });
      assert.notEqual(edit.isError, true);
      assert.equal(job.pendingFollowups[0]?.allow_user_gated_effort, true);
    }
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

test("live effort changes queue on the selected profile and drain skips a newly disallowed head", async () => {
  const dir = tmpDir("harnesses-live-effort-");
  const logPath = path.join(dir, "pi.log");
  const env = {
    ...process.env,
    HARNESSES_DATA_DIR: dir,
    PI_CLI_JS: writeScript(dir, "mock-pi.mjs", MOCK_PI_RPC),
    MOCK_LOG: logPath,
  };
  const server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
  try {
    const config = server.configStore.getConfig();
    const pi = config.models.find((entry) => entry.id === "pi-default")!;
    const restricted = { ...pi, id: "restricted", aliases: [], allowedEfforts: ["medium", "high"] };
    config.models.push(restricted);
    server.configStore.save(config);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "HOLD original", model: restricted.id, sandbox: "read-only", workdir: dir,
    });
    const job = server.manager.get(started.structuredContent.job_id)!;
    await waitFor(() => !!job.session_id && !!job.liveTurnHandle?.supportsLiveSteer);
    assert.equal(job.profile_id, restricted.id);
    assert.equal(server.manager.sessions.get(job.session_id!)?.profile_id, restricted.id);
    const steer = (request: Record<string, unknown>) =>
      callTool(server, 2, "SteerTask", { job_id: job.job_id, ...request });
    const blocked = await steer({ mode: "steer", prompt: "blocked", reasoning_effort: "low" });
    assert.match(blocked.content[0].text, /not allowed on 'restricted'/);
    await steer({ mode: "followup", prompt: "valid tail", reasoning_effort: "medium" });
    const changed = await steer({ mode: "steer", prompt: "next", reasoning_effort: "medium" });
    assert.equal(changed.structuredContent.status, "queued_front");
    assert.equal(job.pendingFollowups[0]?.reasoning_effort, "medium");
    assert.equal(job.steered_live_count, 0);
    await steer({ mode: "edit_followup", followup_index: 0, reasoning_effort: "high" });
    restricted.allowedEfforts = ["medium"];
    restricted.defaultEffort = "medium";
    server.configStore.save(config);
    const before = structuredClone(job.pendingFollowups);
    for (const mode of ["steer", "interrupt"]) {
      const invalid = await steer({ mode, prompt: "inherit disallowed high" });
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0].text, /not allowed on 'restricted'/);
      assert.equal(job.status, "running");
      assert.deepEqual(job.pendingFollowups, before);
    }
    assert.equal(readLog(logPath).some((entry) => entry.event === "steer"), false);
    const replacement = await steer({
      mode: "interrupt", prompt: "replacement", reasoning_effort: "medium", preserve_queue: true,
    });
    assert.notEqual(replacement.isError, true, replacement.content[0].text);
    const resumed = server.manager.get(replacement.structuredContent.job_id)!;
    await waitFor(() => !!resumed.steered_to_job_id);
    assert.ok(resumed.events.some((event) => event.title === "Follow-up skipped"));
    const tail = server.manager.get(resumed.steered_to_job_id!)!;
    await waitFor(() => tail.status === "done");
    assert.equal(tail.prompt, "valid tail");
    assert.equal(tail.profile_id, restricted.id);
    assert.equal(tail.reasoning_effort, "medium");
    const rejected = await callTool(server, 3, "ResumeTask", {
      session_id: tail.session_id, prompt: "invalid override", reasoning_effort: "high",
    });
    assert.match(rejected.content[0].text, /not allowed on 'restricted'/);
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});

for (const role of ["advisor", "execution"] as const) {
  test(`roleEfforts enforce ${role} on resume, steering and queue mutations`, async () => {
    const dir = tmpDir("harnesses-role-efforts-");
    const env = { ...process.env, HARNESSES_DATA_DIR: dir, CODEX_CLI_PATH: process.execPath };
    const server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
    server.manager.startJob = async () => {};
    try {
      const config = server.configStore.getConfig();
      const profile = config.models.find((entry) => entry.id === "codex-default")!;
      profile.roleEfforts = {
        execution: { allowedEfforts: ["low", "medium"], defaultEffort: "medium" },
        advisor: { allowedEfforts: ["high", "xhigh", "ultra"], defaultEffort: "high", userGatedEfforts: ["ultra"] },
      };
      config.defaultAdvisorProfile = profile.id;
      server.configStore.save(config);
      const valid = role === "advisor" ? "xhigh" : "low";
      const invalid = role === "advisor" ? "medium" : "high";
      for (const tool of ["StartTask", "RunTask", "StartBatch"]) {
        const args = { prompt: "reject", role, reasoning_effort: invalid, allow_user_gated_effort: true };
        const result = await callTool(server, 1, tool, tool === "StartBatch" ? { tasks: [args] } : args);
        assert.equal(result.isError, true, tool);
        assert.match(result.content[0].text, new RegExp(`for role '${role}'`));
      }
      assert.equal(server.manager.jobs.size, 0);
      const start = await callTool(server, 1, "StartTask", { prompt: "initial", workdir: dir, role });
      assert.notEqual(start.isError, true, start.content[0].text);
      const job = server.manager.get(start.structuredContent.job_id)!;
      assert.equal(job.reasoning_effort, role === "advisor" ? "high" : "medium");
      const steer = (args: Record<string, unknown>) =>
        callTool(server, 2, "SteerTask", { job_id: job.job_id, ...args });
      const queued = await steer({ prompt: "keep", mode: "followup", reasoning_effort: valid });
      assert.notEqual(queued.isError, true, queued.content[0].text);
      const before = structuredClone(job.pendingFollowups);
      for (const [effort, allow] of [[invalid, true], ["ultra", role === "execution"]] as const) {
        for (const mode of ["followup", "steer", "interrupt", "edit_followup", "replace_queue"]) {
          const item = { prompt: "blocked", reasoning_effort: effort };
          const request = mode === "replace_queue" ? { queue: [item] }
            : mode === "edit_followup" ? { ...item, followup_index: 0 } : item;
          const result = await steer({ mode, ...request, allow_user_gated_effort: allow });
          assert.equal(result.isError, true, mode);
          assert.match(result.content[0].text, new RegExp(`for role '${role}'`), mode);
          assert.deepEqual(job.pendingFollowups, before);
          assert.equal(job.status, "queued");
        }
      }
      const interrupt = await steer({ mode: "interrupt", prompt: "replace", reasoning_effort: valid });
      assert.notEqual(interrupt.isError, true, interrupt.content[0].text);
      const parent = server.manager.get(interrupt.structuredContent.job_id)!;
      assert.equal(parent.role, role);
      assert.equal(parent.reasoning_effort, valid);
      parent.status = "done";
      parent.session_id = "role-session";
      const resume = (effort: string, allow = false) => callTool(server, 3, "ResumeTask", {
        session_id: parent.session_id, prompt: "resume", reasoning_effort: effort, allow_user_gated_effort: allow,
      });
      const blocked = await resume(invalid, true);
      assert.match(blocked.content[0].text, new RegExp(`not allowed.*for role '${role}'`));
      if (role === "advisor") {
        assert.match((await resume("ultra")).content[0].text, /user-gated.*for role 'advisor'/);
      }
      const resumed = await resume(role === "advisor" ? "ultra" : valid, true);
      assert.notEqual(resumed.isError, true, resumed.content[0].text);
      const next = server.manager.get(resumed.structuredContent.job_id)!;
      assert.equal(next.role, role);
      assert.equal(next.reasoning_effort, role === "advisor" ? "ultra" : valid);
      server.manager.sessions.set("role-session", { backend: "codex", model: profile.model, role });
      next.role = null;
      const updated = await callTool(server, 4, "SteerTask", {
        job_id: next.job_id, mode: "interrupt", prompt: "change resume", reasoning_effort: valid,
      });
      assert.notEqual(updated.isError, true, updated.content[0].text);
      const replacement = server.manager.get(updated.structuredContent.job_id)!;
      assert.equal(replacement.role, role);
      assert.equal(replacement.reasoning_effort, valid);
      replacement.status = "done";
      replacement.session_id = "role-session";
      // A parent job's role takes priority over stale session metadata.
      server.manager.sessions.set("role-session", {
        backend: "codex", model: profile.model, role: role === "advisor" ? "execution" : "advisor",
      });
      const followup = await callTool(server, 5, "SteerTask", {
        job_id: replacement.job_id, mode: "followup", prompt: "continue", reasoning_effort: valid,
      });
      assert.notEqual(followup.isError, true, followup.content[0].text);
      const continued = server.manager.get(followup.structuredContent.job_id)!;
      assert.equal(continued.role, role);
      assert.equal(continued.reasoning_effort, valid);
    } finally {
      await server.shutdownAndWait(2500);
      cleanupDir(dir);
    }
  });

  test(`Model gating applies to ${role} edit_followup and replace_queue`, async () => {
    const dir = tmpDir("harnesses-advisor-queue-");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HARNESSES_DATA_DIR: dataDir,
    };
    const server = new OrchestratorServer({
      env,
      maxWorkers: 2,
      disableHistory: true,
      disableLiveSignals: true,
    });
    try {
      const config = server.configStore.getConfig();
      const profile = config.models.find((entry) => entry.id === "codex-default")!;
      profile.allowedEfforts = ["medium", "high", "max", "ultra"];
      profile.userGatedEfforts = ["max", "ultra"];
      server.configStore.save(config);

      const job = server.manager.createJob({
        prompt: "advisor task",
        label: "advisor-job",
        backend: "codex",
        harness_id: "codex",
        model: profile.model,
        reasoning_effort: "high",
        workdir: dir,
        worktree: null,
        originSandbox: "read-only",
        role,
      });
      job.status = "running";
      job.session_id = "sess-advisor";
      const jobId = job.job_id;

      const queued = await callTool(server, 1, "SteerTask", {
        job_id: jobId,
        prompt: "base followup",
        mode: "followup",
      });
      assert.notEqual(queued.isError, true);
      const followupId = queued.structuredContent.followup.followup_id as string;
      for (const request of [
        { mode: "followup", prompt: "blocked", reasoning_effort: "xhigh" },
        { mode: "steer", prompt: "blocked", reasoning_effort: "xhigh" },
        { mode: "interrupt", prompt: "blocked", reasoning_effort: "xhigh" },
        { mode: "edit_followup", followup_id: followupId, reasoning_effort: "xhigh" },
        { mode: "replace_queue", queue: [{ prompt: "blocked", reasoning_effort: "xhigh" }] },
      ]) {
        const blocked = await callTool(server, 10, "SteerTask", {
          job_id: jobId, ...request, allow_user_gated_effort: true,
        });
        assert.equal(blocked.isError, true);
        assert.match(blocked.content[0].text, /not allowed/);
        assert.equal(job.status, "running");
      }

      const rejectedEdit = await callTool(server, 2, "SteerTask", {
        job_id: jobId,
        mode: "edit_followup",
        followup_id: followupId,
        reasoning_effort: "max",
      });
      assert.equal(rejectedEdit.isError, true);
      assert.match(
        rejectedEdit.content[0].text,
        /user-gated/i,
      );
      assert.equal(job.pendingFollowups[0]?.reasoning_effort, null);

      const allowedEdit = await callTool(server, 3, "SteerTask", {
        job_id: jobId,
        mode: "edit_followup",
        followup_id: followupId,
        reasoning_effort: "max",
        allow_user_gated_effort: true,
      });
      assert.notEqual(allowedEdit.isError, true);
      assert.equal(allowedEdit.structuredContent.followup.reasoning_effort, "max");

      const rejectedReplace = await callTool(server, 4, "app_steer_job", {
        job_id: jobId,
        mode: "replace_queue",
        queue: [{ prompt: "gated", reasoning_effort: "ultra" }],
      });
      assert.equal(rejectedReplace.isError, true);
      assert.match(
        rejectedReplace.content[0].text,
        /user-gated/i,
      );
      assert.equal(job.pendingFollowups.length, 1);
      assert.equal(job.pendingFollowups[0]?.prompt, "base followup");

      const allowedReplace = await callTool(server, 5, "app_steer_job", {
        job_id: jobId,
        mode: "replace_queue",
        allow_user_gated_effort: true,
        queue: [
          { prompt: "gated allowed", reasoning_effort: "ultra", label: "gated" },
        ],
      });
      assert.notEqual(allowedReplace.isError, true);
      assert.equal(allowedReplace.structuredContent.queued_count, 1);
      assert.equal(
        allowedReplace.structuredContent.queued_followups[0].reasoning_effort,
        "ultra",
      );
      assert.equal(job.pendingFollowups[0]?.prompt, "gated allowed");
      assert.equal(job.pendingFollowups[0]?.allow_user_gated_effort, true);
    } finally {
      await server.shutdownAndWait(2500);
      cleanupDir(dir);
    }
  });
}

test("Advisor audit regressions: read-only flag escapes, env-var shell escapes, and exact read tool allowlist", () => {
  const dir = tmpDir("harnesses-opus-regressions-");
  try {
    // 1. Read-only shell blocks dangerous rg/git flags & out-of-cwd paths while allowing safe commands.
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "rg --pre=sh needle",
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "git diff --output=../leak.patch",
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "git grep -O needle",
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "git -c core.sshCommand=evil status",
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "rg needle src",
      }).behavior,
      "allow",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Bash", {
        command: "git status",
      }).behavior,
      "allow",
    );

    // 2. Prefix-spoofed / network tools and out-of-cwd Read are denied in read-only.
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "read_and_delete", {
        file_path: path.join(dir, "a.txt"),
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "WebFetch", {
        url: "https://example.com",
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Read", {
        file_path: path.join(path.dirname(dir), "outside.txt"),
      }).behavior,
      "deny",
    );
    assert.equal(
      evaluateCanUseToolDecision("read-only", dir, "Read", {
        file_path: path.join(dir, "inside.txt"),
      }).behavior,
      "allow",
    );

    // 3. Workspace-write shell denies Windows %VAR%, PowerShell $env:, and ${VAR} escapes.
    for (const cmd of [
      "type %USERPROFILE%\\secret.txt",
      "Get-Content $env:USERPROFILE\\secret.txt",
      "cat ${HOME}/secret.txt",
      "cat $HOME/secret.txt",
    ]) {
      assert.equal(
        evaluateCanUseToolDecision("workspace-write", dir, "Bash", {
          command: cmd,
        }).behavior,
        "deny",
        `expected command to be denied: ${cmd}`,
      );
    }
  } finally {
    cleanupDir(dir);
  }
});

test("running advisor enforces roleEfforts during live Pi steering and follow-up drain", async () => {
  const dir = tmpDir("harnesses-live-role-effort-");
  const logPath = path.join(dir, "pi.log");
  const env = {
    ...process.env, HARNESSES_DATA_DIR: dir, MOCK_LOG: logPath,
    PI_CLI_JS: writeScript(dir, "mock-pi.mjs", MOCK_PI_RPC),
  };
  const server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
  try {
    const config = server.configStore.getConfig();
    const profile = config.models.find((entry) => entry.id === "pi-default")!;
    profile.role = "both";
    profile.roleEfforts = {
      execution: { allowedEfforts: ["low"] },
      advisor: { allowedEfforts: ["high", "xhigh"], defaultEffort: "high" },
    };
    server.configStore.save(config);
    const started = await callTool(server, 1, "StartTask", {
      prompt: "HOLD audit", model: profile.id, role: "advisor", workdir: dir,
    });
    const job = server.manager.get(started.structuredContent.job_id)!;
    await waitFor(
      () =>
        job.status === "running" &&
        !!job.session_id &&
        !!job.liveTurnHandle?.supportsLiveSteer &&
        readLog(logPath).some((entry) => entry.event === "turn_waiting"),
    );
    await delay(30);
    const steer = (mode: string, prompt: string, reasoning_effort: string) =>
      callTool(server, 2, "SteerTask", { job_id: job.job_id, mode, prompt, reasoning_effort });
    for (const mode of ["steer", "followup", "interrupt"]) {
      const rejected = await steer(mode, "blocked", "low");
      assert.match(rejected.content[0].text, /not allowed.*for role 'advisor'/);
    }
    assert.equal(job.pendingFollowups.length, 0);
    const live = await steer("steer", "live", "high");
    assert.equal(live.structuredContent.delivery, "live");
    assert.deepEqual(readLog(logPath).filter((row) => row.event === "steer").map((row) => row.message), ["live"]);
    await steer("followup", "first", "xhigh");
    await steer("followup", "tail", "high");
    profile.roleEfforts.advisor = { allowedEfforts: ["high"] };
    server.configStore.save(config);
    const replacement = await callTool(server, 3, "SteerTask", {
      job_id: job.job_id, mode: "interrupt", prompt: "finish", preserve_queue: true,
    });
    const resumed = server.manager.get(replacement.structuredContent.job_id)!;
    await waitFor(() => !!resumed.steered_to_job_id);
    assert.ok(resumed.events.some((event) => event.title === "Follow-up skipped" && event.text.includes("for role 'advisor'")));
    const tail = server.manager.get(resumed.steered_to_job_id!)!;
    await waitFor(() => tail.status === "done");
    assert.equal(tail.role, "advisor");
    assert.equal(tail.reasoning_effort, "high");
    assert.equal(tail.prompt, "tail");
  } finally {
    await server.shutdownAndWait(2500);
    cleanupDir(dir);
  }
});
