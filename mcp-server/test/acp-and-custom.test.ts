import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AcpSessionDriver,
  chooseAcpPermissionOption,
  type AcpDriverResult,
} from "../src/backends/acp.ts";
import { CustomStreamParser } from "../src/backends/custom.ts";
import type {
  EventKind,
  SandboxMode,
  StreamSink,
  TokenUsage,
} from "../src/types.ts";

class FakeSink implements StreamSink {
  events: Array<{ kind: EventKind; title: string; text: string }> = [];
  activities: string[] = [];
  sessionId: string | null = null;
  usage: TokenUsage | null = null;

  addEvent(kind: EventKind, title: string, text: string): void {
    this.events.push({ kind, title, text });
  }
  updateActivity(text: string): void {
    this.activities.push(text);
  }
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }
  setUsage(usage: TokenUsage): void {
    this.usage = { ...usage };
  }
}

function acpOptions() {
  return [
    { optionId: "allow-1", kind: "allow_once", name: "Allow once" },
    { optionId: "allow-always", kind: "allow_always", name: "Allow always" },
    { optionId: "reject-1", kind: "reject_once", name: "Reject once" },
    { optionId: "reject-always", kind: "reject_always", name: "Reject" },
  ];
}

test("chooseAcpPermissionOption enforces read-only, workspace-write, and full access policies", () => {
  const cwd = path.resolve(os.tmpdir(), "acp-permission-workspace");

  // read-only
  for (const kind of ["read", "search", "think"]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall: { kind } },
        "read-only",
        cwd,
      ),
      { outcome: "selected", optionId: "allow-1" },
    );
  }
  for (const kind of [
    "execute",
    "edit",
    "delete",
    "move",
    "fetch",
    "unknown",
    undefined,
  ]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall: { kind } },
        "read-only",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  }
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: [{ optionId: "allow-1", kind: "allow_once" }],
        toolCall: { kind: "execute" },
      },
      "read-only",
      cwd,
    ),
    { outcome: "cancelled" },
  );

  // workspace-write
  const inside = path.join(cwd, "src", "file.ts");
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: acpOptions(),
        toolCall: { kind: "edit", locations: [{ path: inside }] },
      },
      "workspace-write",
      cwd,
    ),
    { outcome: "selected", optionId: "allow-1" },
  );
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: acpOptions(),
        toolCall: { kind: "edit", locations: ["src/file.ts"] },
      },
      "workspace-write",
      cwd,
    ),
    { outcome: "selected", optionId: "allow-1" },
  );
  const outside = path.join(path.dirname(cwd), "outside.txt");
  for (const locations of [
    ["../escape.txt"],
    [outside],
    [{ path: inside }, { path: "../escape.txt" }],
  ]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall: { kind: "edit", locations } },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  }
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: acpOptions(),
        toolCall: {
          kind: "edit",
          rawInput: { file_path: "../escape.txt" },
        },
      },
      "workspace-write",
      cwd,
    ),
    { outcome: "selected", optionId: "reject-1" },
  );
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: acpOptions(),
        toolCall: { kind: "delete", rawInput: { Path: inside } },
      },
      "workspace-write",
      cwd,
    ),
    { outcome: "selected", optionId: "allow-1" },
  );
  // workspace-write always rejects execute (even with in-workspace locations)
  for (const toolCall of [
    { kind: "execute" },
    { kind: "execute", locations: [{ path: inside }] },
    { kind: "execute", locations: [{ path: outside }] },
  ]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  }

  // workspace-write fails closed for edits without any extractable target path
  for (const kind of ["edit", "delete", "move"]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall: { kind } },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  }

  // workspace-write rejects a real symlink that escapes cwd
  const symlinkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-symlink-"));
  try {
    const realWorkspace = path.join(symlinkRoot, "workspace");
    const realOutside = path.join(symlinkRoot, "outside");
    fs.mkdirSync(realWorkspace, { recursive: true });
    fs.mkdirSync(realOutside, { recursive: true });
    const outsideFile = path.join(realOutside, "secret.txt");
    fs.writeFileSync(outsideFile, "secret");
    const linkPath = path.join(realWorkspace, "escape-link");
    fs.symlinkSync(
      realOutside,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.deepEqual(
      chooseAcpPermissionOption(
        {
          options: acpOptions(),
          toolCall: {
            kind: "edit",
            locations: [{ path: path.join(linkPath, "secret.txt") }],
          },
        },
        "workspace-write",
        realWorkspace,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  } finally {
    fs.rmSync(symlinkRoot, { recursive: true, force: true });
  }

  for (const kind of ["fetch", "bogus", undefined]) {
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: acpOptions(), toolCall: { kind } },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-1" },
    );
  }

  // danger-full-access
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: acpOptions(),
        toolCall: { kind: "execute", locations: [{ path: outside }] },
      },
      "danger-full-access",
      cwd,
    ),
    { outcome: "selected", optionId: "allow-1" },
  );
  assert.deepEqual(
    chooseAcpPermissionOption(
      {
        options: [{ optionId: "reject-1", kind: "reject_once" }],
        toolCall: { kind: "read" },
      },
      "danger-full-access",
      cwd,
    ),
    { outcome: "cancelled" },
  );
});

interface DriverHarness {
  sink: FakeSink;
  sent: Array<Record<string, unknown>>;
  results: AcpDriverResult[];
  driver: AcpSessionDriver;
}

function makeDriver(
  overrides: Partial<{
    sandbox: SandboxMode;
    model: string;
    resumeSessionId: string | null;
    cwd: string;
  }> = {},
): DriverHarness {
  const sink = new FakeSink();
  const sent: Array<Record<string, unknown>> = [];
  const results: AcpDriverResult[] = [];
  const driver = new AcpSessionDriver({
    sink,
    prompt: "do the thing",
    cwd: overrides.cwd ?? path.resolve(os.tmpdir(), "acp-workspace"),
    sandbox: overrides.sandbox ?? "workspace-write",
    model: overrides.model,
    resumeSessionId: overrides.resumeSessionId ?? null,
    sendMessage: (msg) => sent.push(msg),
    onDone: (result) => results.push(result),
  });
  return { sink, sent, results, driver };
}

function feedJson(
  driver: AcpSessionDriver,
  value: Record<string, unknown>,
): void {
  driver.feedLine(JSON.stringify(value));
}

function sessionUpdate(
  driver: AcpSessionDriver,
  update: Record<string, unknown>,
): void {
  feedJson(driver, {
    jsonrpc: "2.0",
    method: "session/update",
    params: { update },
  });
}

test("AcpSessionDriver runs initialize, set_model fallback, streaming, tools, permissions, usage, and completion", () => {
  const h = makeDriver({ model: "gpt-test" });
  h.driver.start();
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientInfo: {
        name: "harnesses-orchestrator",
        version: JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
      },
      clientCapabilities: {},
    },
  });

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 1,
    result: { agentCapabilities: { loadSession: true } },
  });
  assert.equal(h.sent[1]?.method, "session/new");
  assert.equal(h.sent[1]?.id, 2);
  assert.deepEqual(h.sent[1]?.params, {
    cwd: path.resolve(os.tmpdir(), "acp-workspace"),
    mcpServers: [],
  });

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-1" },
  });
  assert.equal(h.driver.sessionId, "sess-1");
  assert.equal(h.sink.sessionId, "sess-1");
  assert.equal(h.sent[2]?.method, "session/set_model");
  assert.equal(h.sent[2]?.id, 3);
  assert.deepEqual(h.sent[2]?.params, {
    sessionId: "sess-1",
    modelId: "gpt-test",
  });

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 3,
    error: { code: -32601, message: "Method not found" },
  });
  assert.equal(h.driver.error, "");
  assert.ok(
    h.sink.events.some(
      (event) => event.kind === "status" && /set_model/.test(event.text),
    ),
  );
  assert.equal(h.sent[3]?.method, "session/prompt");
  assert.equal(h.sent[3]?.id, 4);
  assert.deepEqual(h.sent[3]?.params, {
    sessionId: "sess-1",
    prompt: [{ type: "text", text: "do the thing" }],
  });

  sessionUpdate(h.driver, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Think " },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "hard" },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello " },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "world" },
  });
  assert.ok(
    h.sink.events.some(
      (event) => event.kind === "thinking" && event.text === "Think hard",
    ),
  );

  sessionUpdate(h.driver, {
    sessionUpdate: "tool_call",
    toolCallId: "tc1",
    kind: "edit",
    title: "Edit file",
    rawInput: {
      zeta: "last",
      path: "src/a.ts",
      description: "Desc",
    },
  });
  const toolCall = h.sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: edit",
  );
  assert.ok(toolCall);
  const callText = toolCall?.text ?? "";
  assert.ok(callText.indexOf("description") < callText.indexOf("title"));
  assert.ok(callText.indexOf("title") < callText.indexOf("path"));
  assert.ok(callText.indexOf("path") < callText.indexOf("zeta"));
  assert.ok(callText.includes("Edit file"));
  assert.ok(
    h.sink.events.some(
      (event) =>
        event.kind === "message" && event.text === "Hello world",
    ),
  );

  sessionUpdate(h.driver, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
    rawOutput: { text: "edited ok" },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc1",
    status: "completed",
    rawOutput: { text: "duplicate ignored" },
  });
  const toolResults = h.sink.events.filter(
    (event) =>
      event.kind === "tool_result" &&
      event.title === "Tool result: edit",
  );
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0]?.text, "edited ok");

  sessionUpdate(h.driver, {
    sessionUpdate: "tool_call",
    toolCallId: "tc2",
    kind: "execute",
    rawInput: { command: "false" },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tc2",
    status: "failed",
    rawOutput: "command failed",
  });
  const toolError = h.sink.events.find(
    (event) =>
      event.kind === "tool_result" &&
      event.title === "Tool error: execute",
  );
  assert.ok(toolError);
  assert.equal(toolError?.text, "command failed");

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 99,
    method: "session/request_permission",
    params: {
      options: acpOptions(),
      toolCall: { kind: "read", locations: [] },
    },
  });
  const permissionReply = h.sent[h.sent.length - 1];
  assert.equal(permissionReply?.id, 99);
  assert.deepEqual(permissionReply?.result, {
    outcome: { outcome: "selected", optionId: "allow-1" },
  });

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 100,
    method: "fs/read_text_file",
    params: { path: "x" },
  });
  const unsupportedReply = h.sent[h.sent.length - 1];
  assert.equal(unsupportedReply?.id, 100);
  assert.deepEqual(unsupportedReply?.error, {
    code: -32601,
    message: "Method not supported by client",
  });

  sessionUpdate(h.driver, {
    sessionUpdate: "agent_message_chunk",
    text: " Done",
  });
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 4,
    result: {
      stopReason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  });
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0]?.finalMessage, "Hello world Done");
  assert.equal(h.results[0]?.error, "");
  assert.deepEqual(h.results[0]?.usage, {
    input_tokens: 10,
    output_tokens: 5,
  });
  assert.equal(h.results[0]?.stopReason, "end_turn");
  assert.deepEqual(h.sink.usage, {
    input_tokens: 10,
    output_tokens: 5,
  });
});

test("AcpSessionDriver fails on non--32601 session/set_model errors", () => {
  const h = makeDriver({ model: "gpt-test" });
  h.driver.start();
  feedJson(h.driver, { jsonrpc: "2.0", id: 1, result: {} });
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-model-error" },
  });
  assert.equal(h.sent[2]?.method, "session/set_model");

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 3,
    error: { code: -32602, message: "Model not authorized" },
  });
  assert.equal(h.results.length, 1);
  assert.match(h.results[0]?.error ?? "", /Model not authorized/);
  assert.equal(h.sent.some((msg) => msg.method === "session/prompt"), false);
});

test("AcpSessionDriver bounds thought/message buffers and tool tracking maps", () => {
  const h = makeDriver();
  h.driver.start();
  feedJson(h.driver, { jsonrpc: "2.0", id: 1, result: {} });
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-bounds" },
  });

  sessionUpdate(h.driver, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "t".repeat(100 * 1024) },
  });
  sessionUpdate(h.driver, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "more" },
  });

  for (let i = 0; i < 4; i += 1) {
    sessionUpdate(h.driver, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "m".repeat(1024 * 1024) },
    });
  }

  for (let i = 0; i < 2050; i += 1) {
    sessionUpdate(h.driver, {
      sessionUpdate: "tool_call",
      toolCallId: `tc-${i}`,
      kind: "read",
      title: `Read ${i}`,
    });
  }
  for (let i = 0; i < 2050; i += 1) {
    sessionUpdate(h.driver, {
      sessionUpdate: "tool_call_update",
      toolCallId: `tc-${i}`,
      status: "completed",
      rawOutput: `result ${i}`,
    });
  }

  const internals = h.driver as unknown as {
    thoughtBuffer: string;
    streamText: string;
    fullText: string;
    toolNames: Map<string, string>;
    seenToolResults: Set<string>;
  };
  assert.ok(
    Buffer.byteLength(internals.thoughtBuffer, "utf8") <= 64 * 1024,
  );
  assert.ok(
    Buffer.byteLength(internals.streamText, "utf8") <= 2 * 1024 * 1024,
  );
  assert.ok(
    Buffer.byteLength(internals.fullText, "utf8") <= 2 * 1024 * 1024,
  );
  assert.ok(internals.toolNames.size <= 2000);
  assert.ok(internals.seenToolResults.size <= 2000);
  assert.equal(internals.toolNames.has("tc-0"), false);
  assert.equal(internals.toolNames.has("tc-2049"), true);
  const truncationEvents = h.sink.events.filter(
    (event) => event.kind === "status" && /truncated/i.test(event.title),
  );
  assert.equal(truncationEvents.length, 1);
});

test("AcpSessionDriver supports session/load resume and fails cleanly when loadSession is false", () => {
  const h = makeDriver({
    resumeSessionId: "resume-123",
    model: "default",
  });
  h.driver.start();
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 1,
    result: { agentCapabilities: { loadSession: true } },
  });
  assert.equal(h.sent[1]?.method, "session/load");
  assert.deepEqual(h.sent[1]?.params, {
    sessionId: "resume-123",
    cwd: path.resolve(os.tmpdir(), "acp-workspace"),
    mcpServers: [],
  });

  feedJson(h.driver, { jsonrpc: "2.0", id: 2, result: {} });
  assert.equal(h.driver.sessionId, "resume-123");
  assert.equal(h.sent[2]?.method, "session/prompt");

  const blocked = makeDriver({ resumeSessionId: "resume-123" });
  blocked.driver.start();
  feedJson(blocked.driver, {
    jsonrpc: "2.0",
    id: 1,
    result: { agentCapabilities: { loadSession: false } },
  });
  assert.equal(blocked.sent.length, 1);
  assert.equal(blocked.results.length, 1);
  assert.equal(
    blocked.results[0]?.error,
    "ACP agent does not advertise session/load capability.",
  );
  assert.equal(blocked.driver.error, blocked.results[0]?.error);
});

test("AcpSessionDriver reports refusal, handles cancel, and emits onDone once", () => {
  const h = makeDriver();
  h.driver.start();
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 1,
    result: {},
  });
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-2" },
  });
  assert.equal(h.sent[2]?.method, "session/prompt");

  const countBeforeCancel = h.sent.length;
  h.driver.cancel();
  assert.equal(h.sent.length, countBeforeCancel + 1);
  assert.deepEqual(h.sent[h.sent.length - 1], {
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId: "sess-2" },
  });

  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 4,
    result: { stopReason: "refusal" },
  });
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0]?.error, "ACP agent refused the request.");
  assert.equal(h.results[0]?.stopReason, "refusal");

  const countAfterDone = h.sent.length;
  h.driver.cancel();
  assert.equal(h.sent.length, countAfterDone);

  // Duplicate prompt response must not call onDone again.
  feedJson(h.driver, {
    jsonrpc: "2.0",
    id: 4,
    result: { stopReason: "cancelled" },
  });
  assert.equal(h.results.length, 1);

  const cancelFlow = makeDriver();
  cancelFlow.driver.start();
  feedJson(cancelFlow.driver, { jsonrpc: "2.0", id: 1, result: {} });
  feedJson(cancelFlow.driver, {
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-3" },
  });
  feedJson(cancelFlow.driver, {
    jsonrpc: "2.0",
    id: 4,
    result: { stopReason: "cancelled" },
  });
  assert.equal(cancelFlow.results[0]?.error, "ACP prompt cancelled.");
  assert.equal(cancelFlow.results[0]?.stopReason, "cancelled");
});

test("CustomStreamParser prioritizes tool args, parses nested content, unwraps data envelopes, and degrades to plain text", () => {
  const sink = new FakeSink();
  const parser = new CustomStreamParser(sink);
  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      call_id: "args-1",
      name: "shell",
      args: {
        zeta: 1,
        command: "ls",
        path: "/tmp",
        title: "List",
        description: "Show files",
      },
    }),
  );
  const call = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: shell",
  );
  assert.ok(call);
  const text = call?.text ?? "";
  assert.ok(text.indexOf("description") < text.indexOf("title"));
  assert.ok(text.indexOf("title") < text.indexOf("path"));
  assert.ok(text.indexOf("path") < text.indexOf("command"));
  assert.ok(text.indexOf("command") < text.indexOf("zeta"));

  const nestedSink = new FakeSink();
  const nested = new CustomStreamParser(nestedSink);
  nested.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "nested thought" },
          { type: "text", text: "nested answer" },
          {
            type: "tool_use",
            id: "tu-1",
            name: "read_file",
            input: { zeta: 2, path: "src/index.ts" },
          },
          {
            type: "tool_result",
            tool_use_id: "tu-1",
            content: [{ type: "text", text: "file contents" }],
          },
        ],
      },
    }),
  );
  assert.equal(nested.finalMessage, "nested answer");
  assert.ok(
    nestedSink.events.some(
      (event) => event.kind === "thinking" && event.text === "nested thought",
    ),
  );
  const nestedCall = nestedSink.events.find(
    (event) =>
      event.kind === "tool_call" && event.title === "Tool call: read_file",
  );
  assert.ok(nestedCall);
  assert.ok(
    (nestedCall?.text.indexOf("path") ?? -1) <
      (nestedCall?.text.indexOf("zeta") ?? -1),
  );
  const nestedResult = nestedSink.events.find(
    (event) =>
      event.kind === "tool_result" &&
      event.title === "Tool result: read_file",
  );
  assert.ok(nestedResult);
  assert.equal(nestedResult?.text, "file contents");

  const plainEnvelopeSink = new FakeSink();
  const plainEnvelope = new CustomStreamParser(plainEnvelopeSink);
  plainEnvelope.feedLine(
    JSON.stringify({
      type: "assistant",
      data: {
        message: {
          content: [{ type: "text", text: "plain data envelope" }],
        },
      },
    }),
  );
  assert.equal(plainEnvelope.finalMessage, "plain data envelope");
  assert.ok(
    plainEnvelopeSink.events.some(
      (event) =>
        event.kind === "message" && event.text === "plain data envelope",
    ),
  );

  const envelopeSink = new FakeSink();
  const envelope = new CustomStreamParser(envelopeSink);
  envelope.feedLine(
    JSON.stringify({
      type: "assistant.message",
      data: { text: "from envelope" },
    }),
  );
  assert.equal(envelope.finalMessage, "from envelope");
  envelope.feedLine(
    JSON.stringify({
      type: "tool.execution_start",
      data: {
        id: "env-tool-1",
        name: "pwd_tool",
        args: { zeta: 3, command: "pwd" },
      },
    }),
  );
  const envCall = envelopeSink.events.find(
    (event) =>
      event.kind === "tool_call" && event.title === "Tool call: pwd_tool",
  );
  assert.ok(envCall);
  assert.ok(
    (envCall?.text.indexOf("command") ?? -1) <
      (envCall?.text.indexOf("zeta") ?? -1),
  );

  const fallbackSink = new FakeSink();
  const fallback = new CustomStreamParser(fallbackSink);
  fallback.feedLine("plain line one");
  fallback.feedLine("   ");
  fallback.feedLine("not json {");
  fallback.feedLine("[1,2,3]");
  fallback.finalize();
  assert.equal(fallback.finalMessage, "plain line one\nnot json {\n[1,2,3]");
  assert.ok(
    fallbackSink.events.some(
      (event) =>
        event.kind === "message" &&
        event.text === "plain line one\nnot json {\n[1,2,3]",
    ),
  );

  const noFallback = new CustomStreamParser(new FakeSink());
  noFallback.feedLine("noise before json");
  noFallback.feedLine(JSON.stringify({ type: "result", text: "clean result" }));
  noFallback.finalize();
  assert.equal(noFallback.finalMessage, "clean result");
});
