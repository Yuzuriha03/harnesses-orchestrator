import test from "node:test";
import assert from "node:assert/strict";
import type { EventKind, StreamSink, TokenUsage } from "../src/types.ts";
import { formatToolArgs } from "../src/util.ts";
import {
  CopilotStreamParser,
  assertCopilotSandbox,
  buildCopilotArgs,
  findCopilotCommand,
} from "../src/backends/copilot.ts";
import {
  CursorStreamParser,
  buildCursorArgs,
  findCursorCommand,
} from "../src/backends/cursor.ts";
import {
  QwenStreamParser,
  buildQwenArgs,
  findQwenCommand,
} from "../src/backends/qwen.ts";
import {
  KimiStreamParser,
  assertKimiSandbox,
  buildKimiArgs,
  findKimiCommand,
} from "../src/backends/kimi.ts";
import {
  DROID_RESUME_SESSION_REQUIRED_ERROR,
  DroidStreamParser,
  buildDroidArgs,
  findDroidCommand,
} from "../src/backends/droid.ts";
import {
  AmpStreamParser,
  assertAmpSandbox,
  buildAmpArgs,
  findAmpCommand,
} from "../src/backends/amp.ts";
import {
  GooseStreamParser,
  assertGooseSandbox,
  buildGooseArgs,
  findGooseCommand,
} from "../src/backends/goose.ts";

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

function eventsOf(sink: FakeSink, kind: EventKind) {
  return sink.events.filter((event) => event.kind === kind);
}

// ---------------------------------------------------------------------------
// Command discovery
// ---------------------------------------------------------------------------

test("find* commands reject missing configured overrides with clear errors", () => {
  const missing = "definitely-missing-native-backend-binary-xyz";
  assert.throws(
    () => findCopilotCommand(process.env, { command: missing }),
    /Could not locate Copilot CLI/,
  );
  assert.throws(
    () => findCursorCommand(process.env, { command: missing }),
    /Could not locate Cursor CLI/,
  );
  assert.throws(
    () => findQwenCommand(process.env, { command: missing }),
    /Could not locate Qwen CLI/,
  );
  assert.throws(
    () => findKimiCommand(process.env, { command: missing }),
    /Could not locate Kimi CLI/,
  );
  assert.throws(
    () => findDroidCommand(process.env, { command: missing }),
    /Could not locate Droid CLI/,
  );
  assert.throws(
    () => findAmpCommand(process.env, { command: missing }),
    /Could not locate Amp CLI/,
  );
  assert.throws(
    () => findGooseCommand(process.env, { command: missing }),
    /Could not locate Goose CLI/,
  );
});

// ---------------------------------------------------------------------------
// Argument builders and sandbox assertions
// ---------------------------------------------------------------------------

test("buildCopilotArgs builds defaults, flags, resume and extra args", () => {
  assert.deepEqual(
    buildCopilotArgs({ model: "default", prompt: "hi" }),
    ["-p", "hi", "--output-format", "json"],
  );
  assert.deepEqual(
    buildCopilotArgs({ model: "", prompt: "hi", resume: true }),
    ["-p", "hi", "--output-format", "json", "--continue"],
  );
  assert.deepEqual(
    buildCopilotArgs({
      model: "gpt-4",
      prompt: "fix it",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "sess-1",
      extraArgs: ["--verbose"],
    }),
    [
      "-p",
      "fix it",
      "--output-format",
      "json",
      "--model",
      "gpt-4",
      "--allow-all",
      "--resume",
      "sess-1",
      "--verbose",
    ],
  );
  assert.doesNotThrow(() => assertCopilotSandbox(undefined));
  assert.doesNotThrow(() => assertCopilotSandbox("danger-full-access"));
  assert.throws(() => assertCopilotSandbox("read-only"), /allow-all|danger-full-access/);
  assert.throws(
    () => assertCopilotSandbox("workspace-write"),
    /allow-all|danger-full-access/,
  );
  assert.throws(
    () => buildCopilotArgs({ model: "x", prompt: "y", sandbox: "read-only" }),
    /Copilot CLI/,
  );
});

test("buildCursorArgs maps models, sandbox modes, resume and extra args", () => {
  assert.deepEqual(
    buildCursorArgs({ model: "auto" }),
    ["-p", "--output-format", "stream-json"],
  );
  assert.deepEqual(
    buildCursorArgs({
      model: "gpt-5",
      sandbox: "read-only",
      resume: true,
      sessionId: "c-1",
      extraArgs: ["--foo"],
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--model",
      "gpt-5",
      "--mode",
      "ask",
      "--resume",
      "c-1",
      "--foo",
    ],
  );
  assert.deepEqual(
    buildCursorArgs({
      model: "default",
      sandbox: "workspace-write",
      resume: true,
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--force",
      "--sandbox",
      "enabled",
      "--continue",
    ],
  );
  assert.deepEqual(
    buildCursorArgs({
      model: "gpt-5",
      sandbox: "danger-full-access",
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--model",
      "gpt-5",
      "--force",
      "--sandbox",
      "disabled",
    ],
  );
});

test("buildQwenArgs builds prompt, model, sandbox modes and resume", () => {
  assert.deepEqual(
    buildQwenArgs({ model: "default" }),
    ["-p", "", "--output-format", "stream-json"],
  );
  assert.deepEqual(
    buildQwenArgs({
      model: "qwen-coder",
      prompt: "hello",
      sandbox: "read-only",
      resume: true,
      sessionId: "q1",
      extraArgs: ["--x"],
    }),
    [
      "-p",
      "hello",
      "--output-format",
      "stream-json",
      "-m",
      "qwen-coder",
      "--approval-mode",
      "plan",
      "--resume",
      "q1",
      "--x",
    ],
  );
  assert.deepEqual(
    buildQwenArgs({ model: "", prompt: "p", sandbox: "workspace-write", resume: true }),
    [
      "-p",
      "p",
      "--output-format",
      "stream-json",
      "--approval-mode",
      "auto-edit",
      "--continue",
    ],
  );
  assert.deepEqual(
    buildQwenArgs({ model: "m", prompt: "p", sandbox: "danger-full-access" }),
    ["-p", "p", "--output-format", "stream-json", "-m", "m", "--yolo"],
  );
});

test("buildKimiArgs enforces sandbox, yolo, model and resume", () => {
  assert.deepEqual(
    buildKimiArgs({ model: "default", prompt: "hi" }),
    ["--print", "--output-format", "stream-json", "--prompt", "hi"],
  );
  assert.deepEqual(
    buildKimiArgs({
      model: "k2",
      prompt: "hi",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "s9",
      extraArgs: ["--z"],
    }),
    [
      "--print",
      "--output-format",
      "stream-json",
      "--prompt",
      "hi",
      "--model",
      "k2",
      "--yolo",
      "--session",
      "s9",
      "--z",
    ],
  );
  assert.deepEqual(
    buildKimiArgs({ model: "", prompt: "hi", resume: true }),
    [
      "--print",
      "--output-format",
      "stream-json",
      "--prompt",
      "hi",
      "--continue",
    ],
  );
  assert.doesNotThrow(() => assertKimiSandbox(undefined));
  assert.doesNotThrow(() => assertKimiSandbox("danger-full-access"));
  assert.throws(() => assertKimiSandbox("read-only"), /--yolo|danger-full-access/);
  assert.throws(
    () => assertKimiSandbox("workspace-write"),
    /--yolo|danger-full-access/,
  );
});

test("buildDroidArgs handles sandbox/effort/resume and requires session id on resume", () => {
  assert.throws(
    () => buildDroidArgs({ model: "m", resume: true }),
    (error: unknown) =>
      error instanceof Error &&
      error.message === DROID_RESUME_SESSION_REQUIRED_ERROR,
  );
  assert.deepEqual(
    buildDroidArgs({ model: "default", sandbox: "read-only" }),
    ["exec", "--output-format", "stream-json"],
  );
  assert.deepEqual(
    buildDroidArgs({
      model: "d1",
      effort: "high",
      sandbox: "workspace-write",
      resume: true,
      sessionId: "droid-s",
      extraArgs: ["--extra"],
    }),
    [
      "exec",
      "--output-format",
      "stream-json",
      "-m",
      "d1",
      "-r",
      "high",
      "--auto",
      "medium",
      "--session-id",
      "droid-s",
      "--extra",
    ],
  );
  assert.deepEqual(
    buildDroidArgs({
      model: "",
      effort: "",
      sandbox: "danger-full-access",
    }),
    [
      "exec",
      "--output-format",
      "stream-json",
      "--auto",
      "high",
    ],
  );
});

test("buildCursorArgs, buildQwenArgs, and buildDroidArgs reject sandbox escalation flags in extraArgs unless danger-full-access", () => {
  const cursorFlags = ["--yolo", "--force", "-f", "--sandbox", "--mode"];
  for (const flag of cursorFlags) {
    for (const form of [flag, `${flag}=override`]) {
      assert.throws(
        () =>
          buildCursorArgs({
            model: "gpt-5",
            sandbox: "workspace-write",
            extraArgs: [form],
          }),
        /extraArgs/,
      );
      assert.throws(
        () =>
          buildCursorArgs({
            model: "gpt-5",
            sandbox: "read-only",
            extraArgs: [form],
          }),
        /extraArgs/,
      );
      assert.throws(
        () => buildCursorArgs({ model: "gpt-5", extraArgs: [form] }),
        /extraArgs/,
      );
      assert.doesNotThrow(() =>
        buildCursorArgs({
          model: "gpt-5",
          sandbox: "danger-full-access",
          extraArgs: [form],
        }),
      );
    }
  }

  const qwenFlags = ["--yolo", "-y", "--approval-mode"];
  for (const flag of qwenFlags) {
    for (const form of [flag, `${flag}=override`]) {
      assert.throws(
        () =>
          buildQwenArgs({
            model: "qwen-coder",
            prompt: "p",
            sandbox: "workspace-write",
            extraArgs: [form],
          }),
        /extraArgs/,
      );
      assert.throws(
        () =>
          buildQwenArgs({
            model: "qwen-coder",
            prompt: "p",
            sandbox: "read-only",
            extraArgs: [form],
          }),
        /extraArgs/,
      );
      assert.throws(
        () => buildQwenArgs({ model: "qwen-coder", prompt: "p", extraArgs: [form] }),
        /extraArgs/,
      );
      assert.doesNotThrow(() =>
        buildQwenArgs({
          model: "qwen-coder",
          prompt: "p",
          sandbox: "danger-full-access",
          extraArgs: [form],
        }),
      );
    }
  }

  for (const form of ["--auto", "--auto=high"]) {
    assert.throws(
      () =>
        buildDroidArgs({
          model: "d1",
          sandbox: "workspace-write",
          extraArgs: [form],
        }),
      /extraArgs/,
    );
    assert.throws(
      () =>
        buildDroidArgs({
          model: "d1",
          sandbox: "read-only",
          extraArgs: [form],
        }),
      /extraArgs/,
    );
    assert.throws(
      () => buildDroidArgs({ model: "d1", extraArgs: [form] }),
      /extraArgs/,
    );
    assert.doesNotThrow(() =>
      buildDroidArgs({
        model: "d1",
        sandbox: "danger-full-access",
        extraArgs: [form],
      }),
    );
  }
});

test("buildAmpArgs enforces sandbox, resume threads, modes and danger flag", () => {
  assert.deepEqual(
    buildAmpArgs({ model: "default" }),
    ["--execute", "--stream-json"],
  );
  assert.deepEqual(
    buildAmpArgs({
      model: "Deep",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "thread-7",
      extraArgs: ["--extra"],
    }),
    [
      "threads",
      "continue",
      "thread-7",
      "--execute",
      "--stream-json",
      "--mode",
      "deep",
      "--dangerously-allow-all",
      "--extra",
    ],
  );
  assert.deepEqual(
    buildAmpArgs({ model: "rush", resume: true }),
    [
      "threads",
      "continue",
      "--execute",
      "--stream-json",
      "--mode",
      "rush",
    ],
  );
  assert.deepEqual(
    buildAmpArgs({ model: "custom-model" }),
    ["--execute", "--stream-json"],
  );
  assert.doesNotThrow(() => assertAmpSandbox(undefined));
  assert.doesNotThrow(() => assertAmpSandbox("danger-full-access"));
  assert.throws(() => assertAmpSandbox("read-only"), /danger-full-access/);
  assert.throws(() => assertAmpSandbox("workspace-write"), /danger-full-access/);
});

test("buildGooseArgs enforces sandbox, model, resume and extra args", () => {
  assert.deepEqual(
    buildGooseArgs({ model: "default" }),
    ["run", "-i", "-", "--output-format", "stream-json"],
  );
  assert.deepEqual(
    buildGooseArgs({
      model: "gpt-4",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "goose-1",
      extraArgs: ["--quiet"],
    }),
    [
      "run",
      "-i",
      "-",
      "--output-format",
      "stream-json",
      "--model",
      "gpt-4",
      "--resume",
      "--name",
      "goose-1",
      "--quiet",
    ],
  );
  assert.deepEqual(
    buildGooseArgs({ model: "", resume: true }),
    [
      "run",
      "-i",
      "-",
      "--output-format",
      "stream-json",
      "--resume",
    ],
  );
  assert.doesNotThrow(() => assertGooseSandbox(undefined));
  assert.doesNotThrow(() => assertGooseSandbox("danger-full-access"));
  assert.throws(() => assertGooseSandbox("read-only"), /GOOSE_MODE|danger-full-access/);
  assert.throws(
    () => assertGooseSandbox("workspace-write"),
    /GOOSE_MODE|danger-full-access/,
  );
});

// ---------------------------------------------------------------------------
// formatToolArgs priority ordering
// ---------------------------------------------------------------------------

test("formatToolArgs preserves priority key ordering and string passthrough", () => {
  const formatted = formatToolArgs({
    extra: "e",
    timeout: 5,
    command: "c",
    path: "p",
    description: "d",
    toolAction: "a",
    toolSummary: "s",
  });
  const parsed = JSON.parse(formatted) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), [
    "toolSummary",
    "toolAction",
    "description",
    "path",
    "command",
    "timeout",
    "extra",
  ]);
  assert.equal(formatToolArgs("plain text"), "plain text");
});

// ---------------------------------------------------------------------------
// Copilot parser
// ---------------------------------------------------------------------------

test("CopilotStreamParser parses sessions, deltas, messages, tools, usage and errors", () => {
  const sink = new FakeSink();
  const parser = new CopilotStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("not json"));
  parser.feedLine(JSON.stringify({ type: "session.start", data: { sessionId: "cp-1" } }));
  assert.equal(parser.sessionId, "cp-1");
  assert.equal(sink.sessionId, "cp-1");

  parser.feedLine(JSON.stringify({ type: "assistant.message_delta", data: { deltaContent: "Hel" } }));
  parser.feedLine(JSON.stringify({ type: "assistant.message_delta", data: { delta: "lo" } }));
  assert.ok(sink.activities.some((a) => a.includes("Writing: Hello")));

  const assistantMessage = {
    type: "assistant.message",
    data: {
      messageId: "m1",
      reasoningText: "deep",
      content: "Hello",
      toolRequests: [
        { id: "tc1", name: "read", arguments: { command: "cat", path: "a.ts", description: "read file" } },
      ],
    },
  };
  parser.feedLine(JSON.stringify(assistantMessage));
  assert.equal(parser.finalMessage, "Hello");
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "deep"));
  assert.equal(eventsOf(sink, "message").length, 1);
  const copilotCall = eventsOf(sink, "tool_call")[0];
  assert.equal(copilotCall?.title, "Tool call: read");
  assert.ok(
    (copilotCall?.text.indexOf('"description"') ?? -1) <
      (copilotCall?.text.indexOf('"path"') ?? -1),
  );
  assert.ok(
    (copilotCall?.text.indexOf('"path"') ?? -1) <
      (copilotCall?.text.indexOf('"command"') ?? -1),
  );
  // Duplicate assistant message is ignored.
  parser.feedLine(JSON.stringify(assistantMessage));
  assert.equal(eventsOf(sink, "message").length, 1);
  assert.equal(eventsOf(sink, "thinking").length, 1);
  assert.equal(eventsOf(sink, "tool_call").length, 1);

  parser.feedLine(
    JSON.stringify({
      type: "tool.execution_start",
      data: { toolCallId: "t1", toolName: "bash", arguments: { command: "echo hi" } },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "tool.execution_start",
      data: { toolCallId: "t1", toolName: "bash", arguments: { command: "echo hi" } },
    }),
  );
  assert.equal(eventsOf(sink, "tool_call").length, 2);

  parser.feedLine(
    JSON.stringify({
      type: "tool.execution_complete",
      data: { toolCallId: "t1", result: "hi", success: true },
    }),
  );
  const okResult = eventsOf(sink, "tool_result").at(-1);
  assert.equal(okResult?.title, "Tool result: bash");
  assert.equal(okResult?.text, "hi");

  parser.feedLine(
    JSON.stringify({
      type: "tool.execution_start",
      data: { toolCallId: "t2", toolName: "bash", arguments: { command: "bad" } },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "tool.execution_complete",
      data: { toolCallId: "t2", error: "exploded", success: false },
    }),
  );
  const errResult = eventsOf(sink, "tool_result").at(-1);
  assert.equal(errResult?.title, "Tool error: bash");
  assert.equal(errResult?.text, "exploded");

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "done",
      usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2 },
    }),
  );
  assert.equal(parser.finalMessage, "done");
  assert.deepEqual(parser.usage, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 2,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(JSON.stringify({ type: "error", error: { message: "broken" } }));
  assert.equal(parser.error, "broken");
  assert.ok(eventsOf(sink, "error").some((e) => e.text === "broken" && e.title === "Copilot error"));
});

test("CopilotStreamParser tolerates Claude-like assistant/tool_call/tool_result shapes", () => {
  const sink = new FakeSink();
  const parser = new CopilotStreamParser(sink);
  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "Claude-ish" },
          { type: "tool_use", id: "c1", name: "grep", input: { query: "x" } },
        ],
      },
    }),
  );
  assert.equal(parser.finalMessage, "Claude-ish");
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "hmm"));
  assert.ok(eventsOf(sink, "tool_call").some((e) => e.title === "Tool call: grep"));
  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      tool_use_id: "c1",
      content: "match",
      is_error: false,
    }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: grep" && e.text === "match",
    ),
  );
  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      name: "shell",
      arguments: { command: "ls", description: "list" },
    }),
  );
  const shellCall = eventsOf(sink, "tool_call").at(-1);
  assert.ok((shellCall?.text.indexOf('"description"') ?? -1) < (shellCall?.text.indexOf('"command"') ?? -1));
});

test("CopilotStreamParser streams deltas flushed by finalize", () => {
  const sink = new FakeSink();
  const parser = new CopilotStreamParser(sink);
  parser.feedLine(JSON.stringify({ type: "assistant.message_delta", data: { text: "streamed" } }));
  parser.finalize();
  assert.equal(parser.finalMessage, "streamed");
  assert.equal(eventsOf(sink, "message").at(-1)?.text, "streamed");
});

// ---------------------------------------------------------------------------
// Cursor parser
// ---------------------------------------------------------------------------

test("CursorStreamParser parses system, thinking, assistant, tools, result and errors", () => {
  const sink = new FakeSink();
  const parser = new CursorStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("garbage"));
  parser.feedLine(JSON.stringify({ type: "system", subtype: "init", session_id: "cur-1" }));
  assert.equal(parser.sessionId, "cur-1");

  parser.feedLine(JSON.stringify({ type: "thinking", text: "pondering" }));
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "pondering"));

  const assistant = {
    type: "assistant",
    message: {
      id: "a1",
      content: [
        { type: "thinking", thinking: "inner" },
        { type: "text", text: "Hi there" },
        { type: "tool_use", id: "u1", name: "read", input: { command: "cat", path: "q.ts" } },
      ],
    },
  };
  parser.feedLine(JSON.stringify(assistant));
  assert.equal(parser.finalMessage, "Hi there");
  assert.ok(eventsOf(sink, "message").some((e) => e.text === "Hi there"));
  const assistantCall = eventsOf(sink, "tool_call")[0];
  assert.equal(assistantCall?.title, "Tool call: read");
  assert.ok((assistantCall?.text.indexOf('"path"') ?? -1) < (assistantCall?.text.indexOf('"command"') ?? -1));
  parser.feedLine(JSON.stringify(assistant));
  assert.equal(eventsOf(sink, "message").length, 1);
  assert.equal(eventsOf(sink, "tool_call").length, 1);

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      subtype: "started",
      call_id: "tc1",
      tool_call: {
        shellToolCall: { args: { command: "echo hi", description: "run" } },
      },
    }),
  );
  const started = eventsOf(sink, "tool_call").at(-1);
  assert.equal(started?.title, "Tool call: shellToolCall");
  assert.ok((started?.text.indexOf('"description"') ?? -1) < (started?.text.indexOf('"command"') ?? -1));

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      call_id: "tc1",
      tool_call: { shellToolCall: { result: { success: true, output: "hi" } } },
    }),
  );
  const completed = eventsOf(sink, "tool_result").at(-1);
  assert.equal(completed?.title, "Tool result: shellToolCall");
  assert.equal(completed?.text, "hi");

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      call_id: "tc2",
      tool_call: { shellToolCall: { args: { command: "fail" }, result: { success: false, output: "nope" } } },
    }),
  );
  const failed = eventsOf(sink, "tool_result").at(-1);
  assert.equal(failed?.title, "Tool error: shellToolCall");
  assert.equal(failed?.text, "nope");

  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      tool_call_id: "tc-direct",
      toolName: "shellToolCall",
      output: "direct output",
      is_error: false,
    }),
  );
  assert.ok(eventsOf(sink, "tool_result").some((e) => e.text === "direct output"));

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "final answer",
      usage: { inputTokens: 3, outputTokens: 4, cachedTokens: 1 },
    }),
  );
  assert.equal(parser.finalMessage, "final answer");
  assert.deepEqual(parser.usage, {
    input_tokens: 3,
    output_tokens: 4,
    cache_read_tokens: 1,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(JSON.stringify({ type: "error", message: "cursor broke" }));
  assert.equal(parser.error, "cursor broke");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Cursor error" && e.text === "cursor broke"));

  parser.feedLine(JSON.stringify({ type: "result", is_error: true, error: "failed run" }));
  assert.equal(parser.error, "failed run");
});

// ---------------------------------------------------------------------------
// Qwen parser
// ---------------------------------------------------------------------------

test("QwenStreamParser parses Gemini-style events", () => {
  const sink = new FakeSink();
  const parser = new QwenStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("not-json"));
  parser.feedLine(JSON.stringify({ type: "init", session_id: "qw-1" }));
  assert.equal(parser.sessionId, "qw-1");
  parser.feedLine(JSON.stringify({ type: "thought", text: "let me think" }));
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "let me think"));

  parser.feedLine(JSON.stringify({ type: "message", role: "assistant", delta: true, content: "Hel" }));
  parser.feedLine(JSON.stringify({ type: "message", role: "assistant", delta: true, content: "lo" }));
  parser.finalize();
  assert.equal(parser.finalMessage, "Hello");
  assert.equal(eventsOf(sink, "message").at(-1)?.text, "Hello");

  parser.feedLine(
    JSON.stringify({
      type: "tool_use",
      tool_name: "read",
      tool_id: "q-t1",
      parameters: { command: "cat", path: "f.ts" },
    }),
  );
  const call = eventsOf(sink, "tool_call").at(-1);
  assert.equal(call?.title, "Tool call: read");
  assert.ok((call?.text.indexOf('"path"') ?? -1) < (call?.text.indexOf('"command"') ?? -1));

  parser.feedLine(
    JSON.stringify({ type: "tool_result", tool_id: "q-t1", output: "contents" }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: read" && e.text === "contents",
    ),
  );
  parser.feedLine(
    JSON.stringify({ type: "tool_result", tool_name: "bash", result: "bad", is_error: true }),
  );
  assert.ok(eventsOf(sink, "tool_result").some((e) => e.title === "Tool error: bash" && e.text === "bad"));

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "answer",
      usage: { input_tokens: 6, output_tokens: 2, total_tokens: 8 },
    }),
  );
  assert.equal(parser.finalMessage, "answer");
  assert.deepEqual(parser.usage, {
    input_tokens: 6,
    output_tokens: 2,
    total_tokens: 8,
  });
  parser.feedLine(JSON.stringify({ type: "error", error: "qwen fail" }));
  assert.equal(parser.error, "qwen fail");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Qwen error"));
});

test("QwenStreamParser parses Claude-style events and dedupes", () => {
  const sink = new FakeSink();
  const parser = new QwenStreamParser(sink);
  parser.feedLine(JSON.stringify({ type: "system", session_id: "qw-claude" }));
  assert.equal(parser.sessionId, "qw-claude");
  const assistant = {
    type: "assistant",
    message: {
      id: "msg-1",
      content: [
        { type: "thinking", thinking: "quiet" },
        { type: "text", text: "Claude style" },
        { type: "tool_use", id: "tu1", name: "grep", input: { query: "needle", path: "src" } },
      ],
    },
  };
  parser.feedLine(JSON.stringify(assistant));
  parser.feedLine(JSON.stringify(assistant));
  assert.equal(parser.finalMessage, "Claude style");
  assert.equal(eventsOf(sink, "message").length, 1);
  assert.equal(eventsOf(sink, "thinking").length, 1);
  assert.equal(eventsOf(sink, "tool_call").length, 1);
  parser.feedLine(
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "found", is_error: false }],
      },
    }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: grep" && e.text === "found",
    ),
  );
  parser.feedLine(JSON.stringify({ type: "result", result: "done", is_error: false }));
  assert.equal(parser.finalMessage, "done");
  parser.feedLine(JSON.stringify({ type: "result", is_error: true, error: "boom" }));
  assert.equal(parser.error, "boom");
});

// ---------------------------------------------------------------------------
// Kimi parser
// ---------------------------------------------------------------------------

test("KimiStreamParser parses assistant content blocks, tool calls, tool role and results", () => {
  const sink = new FakeSink();
  const parser = new KimiStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("oops"));
  parser.feedLine(JSON.stringify({ type: "session", session_id: "k-1" }));
  assert.equal(parser.sessionId, "k-1");

  const firstAssistant = {
    role: "assistant",
    content: [
      { type: "think", think: "thinking hard" },
      { type: "text", text: "Hello Kimi" },
      { type: "tool_use", id: "k-t1", name: "read", input: { command: "cat", path: "x.ts" } },
    ],
  };
  parser.feedLine(JSON.stringify(firstAssistant));
  parser.feedLine(JSON.stringify(firstAssistant));
  assert.equal(parser.finalMessage, "Hello Kimi");
  assert.equal(eventsOf(sink, "message").length, 1);
  assert.equal(eventsOf(sink, "tool_call").length, 1);
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "thinking hard"));
  const readCall = eventsOf(sink, "tool_call")[0];
  assert.equal(readCall?.title, "Tool call: read");
  assert.ok((readCall?.text.indexOf('"path"') ?? -1) < (readCall?.text.indexOf('"command"') ?? -1));

  parser.feedLine(JSON.stringify({ role: "assistant", content: "Second message" }));
  assert.equal(parser.finalMessage, "Second message");

  parser.feedLine(
    JSON.stringify({
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "k-t2",
          type: "function",
          function: { name: "bash", arguments: { command: "ls", description: "list dir" } },
        },
      ],
    }),
  );
  const bashCall = eventsOf(sink, "tool_call").at(-1);
  assert.equal(bashCall?.title, "Tool call: bash");
  assert.ok((bashCall?.text.indexOf('"description"') ?? -1) < (bashCall?.text.indexOf('"command"') ?? -1));

  parser.feedLine(JSON.stringify({ role: "tool", tool_call_id: "k-t1", content: "file text" }));
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: read" && e.text === "file text",
    ),
  );
  parser.feedLine(
    JSON.stringify({ type: "tool_call", tool_name: "grep", tool_call_id: "k-t3", arguments: { pattern: "z" } }),
  );
  assert.ok(eventsOf(sink, "tool_call").some((e) => e.title === "Tool call: grep"));
  parser.feedLine(
    JSON.stringify({ type: "tool_result", tool_call_id: "k-t3", content: "fail text", is_error: true }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool error: grep" && e.text === "fail text",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "kimi final",
      usage: { prompt_tokens: 12, completion_tokens: 3 },
    }),
  );
  assert.equal(parser.finalMessage, "kimi final");
  assert.deepEqual(parser.usage, { input_tokens: 12, output_tokens: 3 });
  parser.feedLine(JSON.stringify({ type: "result", is_error: true, error: "kimi failure" }));
  assert.equal(parser.error, "kimi failure");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Kimi error"));
});

// ---------------------------------------------------------------------------
// Droid parser
// ---------------------------------------------------------------------------

test("DroidStreamParser parses system, messages, tools, completion, result and errors", () => {
  const sink = new FakeSink();
  const parser = new DroidStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("invalid"));
  parser.feedLine(JSON.stringify({ type: "system", session_id: "dr-1" }));
  assert.equal(parser.sessionId, "dr-1");

  const message = { type: "message", role: "assistant", content: "Droid says hi" };
  parser.feedLine(JSON.stringify(message));
  parser.feedLine(JSON.stringify(message));
  assert.equal(parser.finalMessage, "Droid says hi");
  assert.equal(eventsOf(sink, "message").length, 1);

  parser.feedLine(JSON.stringify({ type: "thinking", text: "mulling" }));
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "mulling"));

  parser.feedLine(
    JSON.stringify({
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "inner" },
        { type: "text", text: "Block message" },
      ],
    }),
  );
  assert.equal(parser.finalMessage, "Block message");
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "inner"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      toolCallId: "d-t1",
      toolName: "Read",
      parameters: { command: "cat", path: "file.ts" },
    }),
  );
  const call = eventsOf(sink, "tool_call").at(-1);
  assert.equal(call?.title, "Tool call: Read");
  assert.ok((call?.text.indexOf('"path"') ?? -1) < (call?.text.indexOf('"command"') ?? -1));

  parser.feedLine(
    JSON.stringify({ type: "tool_result", toolCallId: "d-t1", value: "file body", isError: false }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: Read" && e.text === "file body",
    ),
  );
  parser.feedLine(
    JSON.stringify({ type: "tool_result", toolName: "Read", value: "nope", isError: true }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool error: Read" && e.text === "nope",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "completion",
      finalText: "All done",
      usage: { input_tokens: 7, output_tokens: 3 },
    }),
  );
  assert.equal(parser.finalMessage, "All done");
  assert.deepEqual(parser.usage, { input_tokens: 7, output_tokens: 3 });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(JSON.stringify({ type: "result", result: "Result text", is_error: false }));
  assert.equal(parser.finalMessage, "Result text");
  parser.feedLine(JSON.stringify({ type: "error", error: { message: "droid crash" } }));
  assert.equal(parser.error, "droid crash");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Droid error"));
});

// ---------------------------------------------------------------------------
// Amp parser
// ---------------------------------------------------------------------------

test("AmpStreamParser parses Claude-compatible events and dedupes", () => {
  const sink = new FakeSink();
  const parser = new AmpStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("bad json"));
  parser.feedLine(JSON.stringify({ type: "system", session_id: "amp-1" }));
  assert.equal(parser.sessionId, "amp-1");

  const assistant = {
    type: "assistant",
    message: {
      id: "a-1",
      content: [
        { type: "thinking", thinking: "considering" },
        { type: "text", text: "Amp answer" },
        { type: "tool_use", id: "at1", name: "read", input: { command: "cat", description: "view", path: "x" } },
      ],
    },
  };
  parser.feedLine(JSON.stringify(assistant));
  parser.feedLine(JSON.stringify(assistant));
  assert.equal(parser.finalMessage, "Amp answer");
  assert.equal(eventsOf(sink, "message").length, 1);
  assert.equal(eventsOf(sink, "thinking").length, 1);
  assert.equal(eventsOf(sink, "tool_call").length, 1);
  const call = eventsOf(sink, "tool_call")[0];
  assert.equal(call?.title, "Tool call: read");
  assert.ok((call?.text.indexOf('"description"') ?? -1) < (call?.text.indexOf('"path"') ?? -1));

  parser.feedLine(
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "at1", content: "amp output", is_error: false }],
      },
    }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: read" && e.text === "amp output",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "amp final",
      usage: { inputTokens: 9, outputTokens: 4 },
    }),
  );
  assert.equal(parser.finalMessage, "amp final");
  assert.deepEqual(parser.usage, { input_tokens: 9, output_tokens: 4 });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(JSON.stringify({ type: "error", message: "amp failed" }));
  assert.equal(parser.error, "amp failed");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Amp error"));

  parser.feedLine(JSON.stringify({ type: "result", is_error: true, error: "amp run error" }));
  assert.equal(parser.error, "amp run error");
});

// ---------------------------------------------------------------------------
// Goose parser
// ---------------------------------------------------------------------------

test("GooseStreamParser parses message content blocks, tool requests/responses, completion, notifications and errors", () => {
  const sink = new FakeSink();
  const parser = new GooseStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("nonsense"));
  parser.feedLine(
    JSON.stringify({
      type: "message",
      session_id: "goose-1",
      message: {
        id: "gm1",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "goose thinks" },
          { type: "text", text: "Goose says hi" },
          {
            type: "toolRequest",
            id: "gt1",
            toolCall: {
              status: "success",
              value: {
                name: "shell",
                arguments: { command: "ls", description: "list files" },
              },
            },
          },
        ],
      },
    }),
  );
  assert.equal(parser.sessionId, "goose-1");
  assert.equal(parser.finalMessage, "Goose says hi");
  assert.ok(eventsOf(sink, "thinking").some((e) => e.text === "goose thinks"));
  const call = eventsOf(sink, "tool_call").at(-1);
  assert.equal(call?.title, "Tool call: shell");
  assert.ok((call?.text.indexOf('"description"') ?? -1) < (call?.text.indexOf('"command"') ?? -1));

  // Duplicate message is ignored.
  const toolCallCount = eventsOf(sink, "tool_call").length;
  parser.feedLine(
    JSON.stringify({
      type: "message",
      session_id: "goose-1",
      message: {
        id: "gm1",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "goose thinks" },
          { type: "text", text: "Goose says hi" },
        ],
      },
    }),
  );
  assert.equal(eventsOf(sink, "tool_call").length, toolCallCount);
  assert.equal(eventsOf(sink, "message").length, 1);

  parser.feedLine(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "toolResponse",
            id: "gt1",
            toolResult: { status: "success", value: { output: "file list" } },
          },
        ],
      },
    }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool result: shell" && e.text === "file list",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "message",
      message: {
        role: "user",
        content: [
          {
            type: "toolResponse",
            id: "gt2",
            toolName: "shell",
            toolResult: { status: "error", value: { output: "permission denied" } },
          },
        ],
      },
    }),
  );
  assert.ok(
    eventsOf(sink, "tool_result").some(
      (e) => e.title === "Tool error: shell" && e.text === "permission denied",
    ),
  );

  parser.feedLine(JSON.stringify({ type: "notification", message: "heads up" }));
  assert.ok(
    eventsOf(sink, "status").some(
      (e) => e.title === "Goose notification" && e.text === "heads up",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "complete",
      finalText: "goose done",
      usage: { input_tokens: 11, output_tokens: 5, reasoning_tokens: 2 },
    }),
  );
  assert.equal(parser.finalMessage, "goose done");
  assert.deepEqual(parser.usage, {
    input_tokens: 11,
    output_tokens: 5,
    reasoning_tokens: 2,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(JSON.stringify({ type: "error", error: "goose error" }));
  assert.equal(parser.error, "goose error");
  assert.ok(eventsOf(sink, "error").some((e) => e.title === "Goose error"));
});

test("GooseStreamParser handles result events with errors", () => {
  const sink = new FakeSink();
  const parser = new GooseStreamParser(sink);
  parser.feedLine(JSON.stringify({ type: "result", result: "finished", success: true }));
  assert.equal(parser.finalMessage, "finished");
  parser.feedLine(JSON.stringify({ type: "result", is_error: true, error: "goose failed" }));
  assert.equal(parser.error, "goose failed");
  assert.ok(eventsOf(sink, "error").some((e) => e.text === "goose failed"));
});
