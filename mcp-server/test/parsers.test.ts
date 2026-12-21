import test from "node:test";
import assert from "node:assert/strict";
import { PiStreamParser } from "../src/backends/pi.ts";
import { CodexStreamParser } from "../src/backends/codex.ts";
import { ClaudeStreamParser } from "../src/backends/claude.ts";
import { GeminiStreamParser } from "../src/backends/gemini.ts";
import { OpenCodeStreamParser } from "../src/backends/opencode.ts";
import { formatToolArgs } from "../src/util.ts";
import type { EventKind, StreamEvent, StreamSink } from "../src/types.ts";

class FakeSink implements StreamSink {
  events: Array<{ kind: EventKind; title: string; text: string }> = [];
  activities: string[] = [];
  sessionId: string | null = null;

  addEvent(kind: EventKind, title: string, text: string): void {
    this.events.push({ kind, title, text });
  }
  updateActivity(text: string): void {
    this.activities.push(text);
  }
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }
}

test("PiStreamParser parses session, tool events, messages, and dedupes", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);

  parser.feedLine(JSON.stringify({ type: "session", id: "pi-session-1" }));
  assert.equal(parser.sessionId, "pi-session-1");
  assert.equal(sink.sessionId, "pi-session-1");

  parser.feedLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "read",
      args: { path: "src/index.ts" },
    }),
  );
  const toolCall = sink.events.find((event) => event.kind === "tool_call");
  assert.ok(toolCall);
  assert.equal(toolCall?.title, "Tool call: read");
  assert.ok(toolCall?.text.includes("src/index.ts"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "read",
      isError: false,
      result: { content: [{ type: "text", text: "file contents" }] },
    }),
  );
  const toolResult = sink.events.find((event) => event.kind === "tool_result");
  assert.ok(toolResult);
  assert.equal(toolResult?.title, "Tool result: read");
  assert.ok(toolResult?.text.includes("file contents"));

  parser.feedLine(
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "hmm" },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello " },
    }),
  );
  assert.ok(sink.activities.some((activity) => activity.includes("Thinking: hmm")));
  assert.ok(sink.activities.some((activity) => activity.includes("Writing: Hello")));

  const messageEvent = {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "deep thought" },
        { type: "text", text: "Hello world" },
        { type: "toolCall", id: "t2", name: "grep", arguments: { pattern: "x" } },
      ],
      stopReason: "stop",
    },
  };
  parser.feedLine(JSON.stringify(messageEvent));
  assert.equal(parser.finalMessage, "Hello world");
  assert.equal(parser.error, "");

  const messageEvents = sink.events.filter((event) => event.kind === "message");
  assert.equal(messageEvents.length, 1);
  assert.equal(messageEvents[0]?.text, "Hello world");
  assert.ok(sink.events.some((event) => event.kind === "thinking" && event.text === "deep thought"));
  assert.ok(
    sink.events.some(
      (event) =>
        event.kind === "tool_call" &&
        event.title === "Tool call: grep" &&
        event.text.includes('"pattern": "x"'),
    ),
  );

  // Duplicate delivery of the same message must be ignored.
  parser.feedLine(JSON.stringify(messageEvent));
  assert.equal(sink.events.filter((event) => event.kind === "message").length, 1);

  // Streamed text emitted without message_end is flushed on finalize().
  const streamSink = new FakeSink();
  const streamParser = new PiStreamParser(streamSink);
  streamParser.feedLine(
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "streamed final" },
    }),
  );
  streamParser.finalize();
  assert.equal(streamParser.finalMessage, "streamed final");
  assert.equal(streamSink.events.at(-1)?.kind, "message");
  assert.equal(streamSink.events.at(-1)?.text, "streamed final");
});

test("PiStreamParser accumulates multi-turn usage without double-counting turn_end duplicates and marks first token", () => {
  let firstTokenMarks = 0;
  const sink: StreamSink = {
    addEvent() {},
    updateActivity() {},
    setSessionId() {},
    markFirstToken() {
      firstTokenMarks += 1;
    },
  };
  const parser = new PiStreamParser(sink);

  parser.feedLine(
    JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "plan" },
    }),
  );
  assert.equal(firstTokenMarks, 1);

  const turn1Msg = {
    role: "assistant",
    content: [{ type: "text", text: "turn 1" }],
    stopReason: "toolUse",
    usage: { input: 1000, output: 200, cacheRead: 500, totalTokens: 1700 },
  };
  parser.feedLine(JSON.stringify({ type: "message_end", message: turn1Msg }));
  // Duplicate turn_end carrying the same message must NOT double-count usage.
  parser.feedLine(JSON.stringify({ type: "turn_end", message: turn1Msg }));
  assert.deepEqual(parser.usage, {
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 500,
    total_tokens: 1700,
  });

  const turn2Msg = {
    role: "assistant",
    content: [{ type: "text", text: "turn 2" }],
    stopReason: "stop",
    usage: { input: 300, output: 450, cacheRead: 1600, totalTokens: 2350 },
  };
  parser.feedLine(JSON.stringify({ type: "message_end", message: turn2Msg }));
  parser.feedLine(JSON.stringify({ type: "turn_end", message: turn2Msg }));
  assert.deepEqual(parser.usage, {
    input_tokens: 1300,
    output_tokens: 650,
    cache_read_tokens: 2100,
    total_tokens: 4050,
  });
});

test("PiStreamParser records turn_end event usage when message_end had no usage", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  const message = {
    role: "assistant",
    content: [{ type: "text", text: "usage arrives later" }],
    stopReason: "stop",
  };

  parser.feedLine(JSON.stringify({ type: "message_end", message }));
  assert.equal(parser.usage, null);

  parser.feedLine(
    JSON.stringify({
      type: "turn_end",
      message,
      usage: { input: 100, output: 20, cacheRead: 30, totalTokens: 150 },
    }),
  );
  assert.deepEqual(parser.usage, {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 30,
    total_tokens: 150,
  });

  // message.usage on turn_end is also accepted for a usage-less message_end.
  const sink2 = new FakeSink();
  const parser2 = new PiStreamParser(sink2);
  const message2 = {
    role: "assistant",
    content: [{ type: "text", text: "usage in turn message" }],
    stopReason: "stop",
  };
  parser2.feedLine(JSON.stringify({ type: "message_end", message: message2 }));
  parser2.feedLine(
    JSON.stringify({
      type: "turn_end",
      message: {
        ...message2,
        usage: { input: 10, output: 5, cacheRead: 0, totalTokens: 15 },
      },
    }),
  );
  assert.deepEqual(parser2.usage, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    total_tokens: 15,
  });
});

test("PiStreamParser clamps negative token counts to zero", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  parser.feedLine(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "negative usage" }],
        stopReason: "stop",
        usage: {
          input: -100,
          output: 50,
          cacheRead: -25,
          reasoning: -10,
          totalTokens: -999,
        },
      },
    }),
  );
  assert.deepEqual(parser.usage, {
    input_tokens: 0,
    output_tokens: 50,
    cache_read_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 50,
  });
});

test("PiStreamParser counts identical timestamp-less turns delivered via message_end", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  const turn = {
    role: "assistant",
    content: [{ type: "text", text: "same text" }],
    stopReason: "stop",
    usage: { input: 100, output: 10, cacheRead: 0, totalTokens: 110 },
  };
  parser.feedLine(JSON.stringify({ type: "message_end", message: turn }));
  parser.feedLine(JSON.stringify({ type: "turn_end", message: turn }));
  assert.equal(parser.usage?.total_tokens, 110);

  const secondTurn = {
    ...turn,
    content: [{ type: "text", text: "same text" }],
    usage: { input: 100, output: 10, cacheRead: 0, totalTokens: 110 },
  };
  parser.feedLine(JSON.stringify({ type: "message_end", message: secondTurn }));
  parser.feedLine(JSON.stringify({ type: "turn_end", message: secondTurn }));
  assert.deepEqual(parser.usage, {
    input_tokens: 200,
    output_tokens: 20,
    cache_read_tokens: 0,
    total_tokens: 220,
  });
});

test("PiStreamParser records errors and ignores garbage lines", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("not json"));
  parser.feedLine(JSON.stringify({ type: "error", error: { message: "boom" } }));
  assert.equal(parser.error, "boom");
  assert.ok(sink.events.some((event) => event.kind === "error" && event.text === "boom"));

  const sink2 = new FakeSink();
  const parser2 = new PiStreamParser(sink2);
  parser2.feedLine(
    JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: [], stopReason: "aborted" },
    }),
  );
  assert.match(parser2.error, /aborted/);

  const sink3 = new FakeSink();
  const parser3 = new PiStreamParser(sink3);
  parser3.feedLine(
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [], stopReason: "length" },
    }),
  );
  assert.match(parser3.error, /truncated/i);
});

test("CodexStreamParser parses thread, commands, reasoning, files, MCP calls, and agent messages", () => {
  const sink = new FakeSink();
  const parser = new CodexStreamParser(sink);

  parser.feedLine(JSON.stringify({ type: "thread.started", thread_id: "thread-9" }));
  assert.equal(parser.sessionId, "thread-9");
  assert.equal(sink.sessionId, "thread-9");

  parser.feedLine(JSON.stringify({ type: "turn.started" }));
  parser.feedLine(
    JSON.stringify({
      type: "item.started",
      item: { id: "i1", type: "command_execution", command: "npm test" },
    }),
  );
  const commandCall = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Command",
  );
  assert.ok(commandCall);
  assert.equal(commandCall?.text, "npm test");

  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i1",
        type: "command_execution",
        command: "npm test",
        aggregated_output: "12 passing",
        exit_code: 0,
      },
    }),
  );
  const commandResult = sink.events.find(
    (event) => event.kind === "tool_result" && event.title === "Command result (exit 0)",
  );
  assert.ok(commandResult);
  assert.ok(commandResult?.text.includes("$ npm test"));
  assert.ok(commandResult?.text.includes("12 passing"));

  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "i2", type: "reasoning", summary: [{ type: "text", text: "planning" }] },
    }),
  );
  const reasoning = sink.events.find((event) => event.kind === "thinking");
  assert.ok(reasoning);
  assert.equal(reasoning?.title, "Reasoning");
  assert.equal(reasoning?.text, "planning");

  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i3",
        type: "file_change",
        changes: [{ kind: "update", path: "src/a.ts" }],
      },
    }),
  );
  const fileChange = sink.events.find((event) => event.title === "File changes");
  assert.ok(fileChange);
  assert.ok(fileChange?.text.includes("update: src/a.ts"));

  parser.feedLine(
    JSON.stringify({
      type: "item.started",
      item: {
        id: "i4",
        type: "mcp_tool_call",
        server: "github",
        tool: "search",
        arguments: { q: "mcp" },
      },
    }),
  );
  assert.ok(sink.events.some((event) => event.title === "MCP github.search"));

  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: {
        id: "i4",
        type: "mcp_tool_call",
        server: "github",
        tool: "search",
        result: { text: "found it" },
      },
    }),
  );
  const mcpResult = sink.events.find((event) => event.title === "MCP github.search result");
  assert.ok(mcpResult);
  assert.ok(mcpResult?.text.includes("found it"));

  parser.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "i5", type: "agent_message", text: "All done" },
    }),
  );
  assert.equal(parser.finalMessage, "All done");
  const message = sink.events.find((event) => event.kind === "message");
  assert.equal(message?.title, "Agent message");
  assert.equal(message?.text, "All done");

  parser.feedLine(JSON.stringify({ type: "turn.completed" }));
  parser.finalize();
  assert.equal(parser.error, "");
});

test("CodexStreamParser captures turn failures and errors", () => {
  const sink = new FakeSink();
  const parser = new CodexStreamParser(sink);
  assert.doesNotThrow(() => parser.feedLine("garbage"));
  parser.feedLine(
    JSON.stringify({ type: "turn.failed", error: { message: "rate limited" } }),
  );
  assert.equal(parser.error, "rate limited");
  assert.ok(sink.events.some((event) => event.kind === "error" && event.text === "rate limited"));

  const sink2 = new FakeSink();
  const parser2 = new CodexStreamParser(sink2);
  parser2.feedLine(JSON.stringify({ type: "error", message: "network down" }));
  assert.equal(parser2.error, "network down");

  const sink3 = new FakeSink();
  const parser3 = new CodexStreamParser(sink3);
  parser3.feedLine(
    JSON.stringify({
      type: "item.completed",
      item: { id: "e1", type: "error", text: "item failed" },
    }),
  );
  assert.equal(parser3.error, "item failed");
});

test("parser event types conform to StreamEvent expectations", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  parser.feedLine(JSON.stringify({ type: "session", id: "x" }));
  parser.feedLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } }));
  parser.finalize();
  const types: EventKind[] = sink.events.map((event) => event.kind);
  assert.ok(types.every((kind): kind is EventKind => typeof kind === "string"));
  const sample: StreamEvent = {
    seq: 1,
    ts_ms: Date.now(),
    kind: "message",
    title: "Assistant message",
    text: "hi",
  };
  assert.equal(sample.seq, 1);
});

test("PiStreamParser preserves write path ahead of large content via formatToolArgs", () => {
  const sink = new FakeSink();
  const parser = new PiStreamParser(sink);
  parser.feedLine(
    JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "tw1",
      toolName: "write",
      args: { content: "x".repeat(20000), path: "src/big.ts" },
    }),
  );
  const tc = sink.events.find((event) => event.kind === "tool_call");
  assert.ok(tc);
  assert.ok(tc.text.startsWith("{"));
  const pathIdx = tc.text.indexOf('"path"');
  const contentIdx = tc.text.indexOf('"content"');
  assert.ok(pathIdx >= 0 && contentIdx > pathIdx);
  assert.ok(tc.text.includes("src/big.ts"));
});

test("formatToolArgs prioritizes summary keys before path and command", () => {
  const out = formatToolArgs({
    command: "x".repeat(5000),
    path: "src/app.ts",
    title: "Title text",
    summary: "Summary text",
    description: "Description text",
    toolAction: "Running tests",
    toolSummary: "Unit test run",
  });
  const indices = [
    out.indexOf('"toolSummary"'),
    out.indexOf('"toolAction"'),
    out.indexOf('"description"'),
    out.indexOf('"summary"'),
    out.indexOf('"title"'),
    out.indexOf('"path"'),
    out.indexOf('"command"'),
  ];
  for (let i = 0; i < indices.length; i += 1) {
    assert.ok(indices[i] >= 0, `expected key #${i} in output`);
    if (i > 0) {
      assert.ok(indices[i] > indices[i - 1], `expected key #${i} after #${i - 1}`);
    }
  }
});

test("ClaudeStreamParser, GeminiStreamParser, and OpenCodeStreamParser preserve summary fields ahead of large payloads", () => {
  const claudeSink = new FakeSink();
  const claude = new ClaudeStreamParser(claudeSink);
  claude.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "c1",
            name: "Bash",
            input: { command: "echo " + "a".repeat(2000), description: "Run unit tests" },
          },
        ],
      },
    }),
  );
  const claudeCall = claudeSink.events.find((e) => e.kind === "tool_call");
  assert.ok(claudeCall);
  assert.ok(claudeCall.text.indexOf('"description"') < claudeCall.text.indexOf('"command"'));

  const geminiSink = new FakeSink();
  const gemini = new GeminiStreamParser(geminiSink);
  gemini.feedLine(
    JSON.stringify({
      type: "tool_call",
      tool_name: "run_shell_command",
      tool_id: "g1",
      parameters: { command: "npm test " + "b".repeat(2000), description: "Verify build" },
    }),
  );
  const geminiCall = geminiSink.events.find((e) => e.kind === "tool_call");
  assert.ok(geminiCall);
  assert.ok(geminiCall.text.indexOf('"description"') < geminiCall.text.indexOf('"command"'));

  const ocSink = new FakeSink();
  const oc = new OpenCodeStreamParser(ocSink);
  oc.feedLine(
    JSON.stringify({
      type: "tool",
      part: {
        callID: "o1",
        tool: "bash",
        state: {
          status: "running",
          title: "Check git status",
          input: { command: "git status " + "c".repeat(2000) },
        },
      },
    }),
  );
  const ocCall = ocSink.events.find((e) => e.kind === "tool_call");
  assert.ok(ocCall);
  assert.ok(ocCall.text.indexOf('"title"') < ocCall.text.indexOf('"command"'));
  assert.ok(ocCall.text.includes("Check git status"));
});
