import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import {
  deleteCliSession,
  forEachJsonlLineSync,
  forkCliSession,
  getBackendTranscriptCapabilities,
  invalidateTranscriptCache,
  locateCliTranscript,
  MAX_STREAMED_JSONL_BYTES,
  readCliTranscript,
  rewindCliSession,
} from "../src/session-transcripts.ts";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { HistoryStore } from "../src/history.ts";
import { ConfigStore, defaultUserConfig, saveUserConfig } from "../src/user-config.ts";
import { getToolDefinition } from "../src/tool-definitions.ts";
import type { Job } from "../src/jobs.ts";

const requireBuiltin = createRequire(import.meta.url);

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(file: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
}

function baseEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, USERPROFILE: home, ...extra };
}

function claudeFixture(home: string, sid: string, extraErrors = true): { file: string; env: NodeJS.ProcessEnv; cwd: string } {
  const cwd = path.join(home, "workspace", "proj");
  fs.mkdirSync(cwd, { recursive: true });
  const projectDir = path.join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const records: unknown[] = [
    { type: "summary", summary: "test session", sessionId: sid },
    { type: "user", sessionId: sid, timestamp: "2025-01-01T00:00:00.000Z", message: { role: "user", content: "First question" } },
    { type: "assistant", sessionId: sid, timestamp: "2025-01-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "think" }, { type: "text", text: "First answer" }] } },
    { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } },
    { type: "user", sessionId: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    { type: "user", sessionId: sid, message: { role: "user", content: "Second question" } },
    { type: "api-request", sessionId: sid, payload: {} },
  ];
  if (extraErrors) {
    records.push(
      { type: "assistant", isApiErrorMessage: true, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "API Error: 402 insufficient credit" }] } },
      { type: "assistant", isApiErrorMessage: true, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "API Error: 402 retry failed" }] } },
      { type: "assistant", isApiErrorMessage: true, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "API Error: 402 final" }] } },
    );
  }
  const file = path.join(projectDir, `${sid}.jsonl`);
  writeJsonl(file, records);
  return { file, env: baseEnv(home), cwd };
}

function makeTerminalJob(server: OrchestratorServer, backend: Job["backend"], sessionId: string, workdir: string, status: "done" | "error" = "done"): Job {
  const job = server.manager.createJob({
    prompt: "tracked prompt",
    label: "Tracked",
    backend,
    harness_id: backend,
    model: `${backend}-model`,
    reasoning_effort: null,
    workdir,
    worktree: null,
    originSandbox: "workspace-write",
  });
  job.session_id = sessionId;
  job.status = status;
  job.finished_at_ms = Date.now();
  if (status === "error") job.error = "stale plugin error";
  job.addEvent("message", "Assistant message", "stale plugin event");
  job.resolveDone();
  return job;
}

async function rpcCall(server: OrchestratorServer, id: number, name: string, args: Record<string, unknown>) {
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return (response as { result: { isError?: boolean; structuredContent?: Record<string, any>; content: Array<{ text: string }> } }).result;
}

test("locateCliTranscript + readCliTranscript: Claude noise filtering, 402 trailing error run, and traversal guard", () => {
  const home = tmpDir("st-claude-");
  try {
    const sid = "claude-sess-001";
    const fixture = claudeFixture(home, sid);
    const loc = locateCliTranscript("claude", sid, { home, env: fixture.env, cwd: fixture.cwd });
    assert.ok(loc);
    assert.equal(loc!.path, fixture.file);
    assert.deepEqual(loc!.capabilities, { read: true, rewind: true, fork: true, delete: true });

    const read = readCliTranscript("claude", sid, { home, env: fixture.env, cwd: fixture.cwd });
    assert.equal(read.has_trailing_error, true);
    assert.equal(read.raw_line_count, 10);
    // Physical line 8 is the first of the three 402 records (line 7 is api-request noise).
    assert.equal(read.first_trailing_error_line, 8);
    assert.match(read.last_error ?? "", /402 final/);
    assert.equal(read.final_output, "First answer");
    assert.ok(read.events.some((event) => event.kind === "thinking"));
    assert.ok(read.events.some((event) => event.kind === "tool_call" && event.title === "Tool call: Bash"));
    assert.ok(read.events.some((event) => event.kind === "tool_result"));
    assert.ok(!read.events.some((event) => event.title === "api-request"));
    assert.equal(read.rewind_points.filter((point) => point.kind === "user").length, 2);

    assert.equal(locateCliTranscript("claude", "../evil", { home, env: fixture.env }), null);
    assert.equal(locateCliTranscript("claude", "a/b", { home }), null);
    assert.equal(locateCliTranscript("claude", "a\\b", { home }), null);
    assert.equal(locateCliTranscript("claude", "bad\0id", { home }), null);
    assert.throws(() => rewindCliSession("claude", "../evil", { home, mode: "before_error" }), /Invalid or unsafe session_id/);
    invalidateTranscriptCache();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("rewindCliSession: before_error creates .bak, to_line/to_seq/drop_last_turns preserve headers, legacy JSON slices messages", () => {
  const home = tmpDir("st-rewind-");
  try {
    const sid = "claude-rw-002";
    const fixture = claudeFixture(home, sid);
    const backupDir = path.join(home, "orchestrator-data", "session-backups");
    const rw = rewindCliSession("claude", sid, { home, env: fixture.env, mode: "before_error", backupDir });
    assert.equal(rw.ok, true);
    assert.equal(rw.lines_before, 10);
    assert.equal(rw.lines_after, 7);
    assert.equal(rw.removed_lines, 3);
    assert.equal(rw.transcript.has_trailing_error, false);
    assert.equal(rw.transcript.first_trailing_error_line, null);
    assert.ok(path.basename(rw.backup_path).startsWith(`claude-${sid}-`));
    assert.ok(rw.backup_path.endsWith(".bak"));
    assert.ok(fs.existsSync(rw.backup_path));
    const backupLines = fs.readFileSync(rw.backup_path, "utf8").trim().split("\n");
    assert.equal(backupLines.length, 10);
    const afterLines = fs.readFileSync(fixture.file, "utf8").trim().split("\n");
    assert.equal(afterLines.length, 7);

    const rwLine = rewindCliSession("claude", sid, { home, env: fixture.env, mode: "to_line", to_line: 3 });
    assert.equal(rwLine.lines_after, 3);
    assert.throws(() => rewindCliSession("claude", sid, { home, env: fixture.env, mode: "to_line", to_line: 3 }), /to_line/);

    // Recreate original and drop 1 turn.
    fs.copyFileSync(rw.backup_path, fixture.file);
    invalidateTranscriptCache(fixture.file);
    const seqRead = readCliTranscript("claude", sid, { home, env: fixture.env });
    const seqOfSecondTurn = seqRead.events.find((e) => e.kind === "status" && e.text === "Second question")!.seq;
    const rwSeq = rewindCliSession("claude", sid, { home, env: fixture.env, mode: "to_seq", to_seq: seqOfSecondTurn });
    assert.equal(rwSeq.transcript.has_trailing_error, false);

    fs.copyFileSync(rw.backup_path, fixture.file);
    invalidateTranscriptCache(fixture.file);
    const rwDrop = rewindCliSession("claude", sid, { home, env: fixture.env, mode: "drop_last_turns", drop_turns: 1 });
    assert.ok(rwDrop.transcript.rewind_points.filter((p) => p.kind === "user").length === 1);
    assert.equal(rwDrop.transcript.has_trailing_error, false);

    // Legacy Gemini monolithic JSON.
    const gemSid = "gem-legacy-1";
    const gemFile = path.join(home, ".gemini", "tmp", "hash1", "chats", `session-${gemSid}.json`);
    fs.mkdirSync(path.dirname(gemFile), { recursive: true });
    fs.writeFileSync(gemFile, JSON.stringify({
      sessionId: gemSid,
      messages: [
        { id: "m1", type: "user", content: "q1" },
        { id: "m2", type: "gemini", content: "a1", thoughts: [{ subject: "s", description: "d" }] },
        { id: "m3", type: "user", content: "q2" },
      ],
    }, null, 2));
    const gemLoc = locateCliTranscript("gemini", gemSid, { home, env: { HOME: home } });
    assert.ok(gemLoc);
    assert.equal(gemLoc!.format, "json");
    const gemRead = readCliTranscript(gemLoc!);
    assert.equal(gemRead.raw_line_count, 3);
    assert.equal(gemRead.final_output, "a1");
    const gemRw = rewindCliSession("gemini", gemSid, { home, env: { HOME: home }, mode: "to_line", to_line: 2 });
    assert.equal(gemRw.lines_after, 2);
    const parsedJson = JSON.parse(fs.readFileSync(gemFile, "utf8"));
    assert.equal(parsedJson.messages.length, 2);
    assert.equal(parsedJson.sessionId, gemSid);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Codex JSONL and .jsonl.zst locate/read/rewind/fork round-trip", () => {
  const home = tmpDir("st-codex-");
  try {
    const sid = "019caaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const dayDir = path.join(home, ".codex", "sessions", "2025", "01", "02");
    fs.mkdirSync(dayDir, { recursive: true });
    const records = [
      { type: "session_meta", payload: { id: sid, cwd: home } },
      { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "system instructions" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Build it" }] } },
      { type: "response_item", payload: { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] } },
      { type: "response_item", payload: { type: "function_call", name: "shell", arguments: "{\"cmd\":\"ls\"}" } },
      { type: "response_item", payload: { type: "function_call_output", output: "done" } },
      { type: "event_msg", payload: { type: "error", message: "stream disconnected" } },
    ];
    const zst = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;
    const useZst = typeof zst === "function";
    const file = path.join(dayDir, `rollout-2025-01-02T00-00-00-${sid}.jsonl${useZst ? ".zst" : ""}`);
    if (useZst) fs.writeFileSync(file, zst!(Buffer.from(`${records.map((r) => JSON.stringify(r)).join("\n")}\n`)));
    else fs.writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);

    const env = baseEnv(home, { CODEX_HOME: path.join(home, ".codex") });
    const loc = locateCliTranscript("codex", sid, { env, home });
    assert.ok(loc);
    const read = readCliTranscript("codex", sid, { env, home });
    assert.equal(read.has_trailing_error, true);
    assert.equal(read.final_output, null);
    assert.ok(!read.events.some((e) => e.text === "system instructions"));

    const rw = rewindCliSession("codex", sid, { env, home, mode: "before_error" });
    assert.equal(rw.transcript.has_trailing_error, false);
    assert.equal(rw.transcript.capabilities.read, true);

    // Append a clean message and fork full history.
    const originalText = useZst
      ? (zlib as any).zstdDecompressSync(fs.readFileSync(file)).toString("utf8")
      : fs.readFileSync(file, "utf8");
    const cleanRecords = [...records.slice(0, -1), { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Built!" }] } }];
    const fullText = `${cleanRecords.map((r) => JSON.stringify(r)).join("\n")}\n`;
    fs.writeFileSync(file, useZst ? zst!(Buffer.from(fullText)) : fullText);
    invalidateTranscriptCache(file);
    const fork = forkCliSession("codex", sid, { env, home });
    assert.notEqual(fork.new_session_id, sid);
    assert.equal(fork.source_path, file);
    assert.ok(fs.existsSync(fork.path));
    assert.equal(fs.readFileSync(file, "utf8").length > 0, true);
    const forkedLines = (useZst ? (zlib as any).zstdDecompressSync(fs.readFileSync(fork.path)).toString("utf8") : fs.readFileSync(fork.path, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(forkedLines[0].payload.id, fork.new_session_id);
    assert.equal(readCliTranscript("codex", fork.new_session_id, { env, home }).final_output, "Built!");
    void originalText;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Pi and DSH native formats parse thinking/tool/error and fork with updated native IDs", () => {
  const home = tmpDir("st-pi-dsh-");
  try {
    const piSid = "pi-sid-123";
    const piFile = path.join(home, ".pi", "agent", "sessions", "--tmp-proj--", `2025-01-01T00-00-00_${piSid}.jsonl`);
    writeJsonl(piFile, [
      { type: "session", version: 3, id: piSid, timestamp: "2025-01-01T00:00:00Z" },
      { type: "message", message: { role: "user", content: "pi prompt" } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "deep" }, { type: "toolCall", name: "bash", arguments: { command: "pwd" } }, { type: "text", text: "pi answer" }] } },
      { type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "bad cmd" }] } },
      { type: "message", message: { role: "assistant", stopReason: "error", errorMessage: "Pi quota exceeded", content: [] } },
    ]);
    const piRead = readCliTranscript("pi", piSid, { home, env: { HOME: home } });
    assert.equal(piRead.has_trailing_error, true);
    assert.equal(piRead.last_error, "Pi quota exceeded");
    assert.ok(piRead.events.some((e) => e.title === "Tool error: bash"));
    const piFork = forkCliSession("pi", piSid, { home, env: { HOME: home }, before_error: true });
    assert.equal(piFork.transcript.has_trailing_error, false);
    const piHeader = JSON.parse(fs.readFileSync(piFork.path, "utf8").split("\n")[0]);
    assert.equal(piHeader.id, piFork.new_session_id);
    assert.equal(piHeader.parentSession, piFile);

    const dshBare = "dsh-sess-456";
    const dshDir = path.join(home, ".dsh", "sessions", "-tmp-proj", `session-${dshBare}`);
    const dshFile = path.join(dshDir, "session.v4.jsonl.zstd");
    const compress = (zlib as any).zstdCompressSync as ((b: Buffer) => Buffer) | undefined;
    const dshRecords = [
      { type: "session", id: `session-${dshBare}`, sessionId: `session-${dshBare}` },
      { type: "user/message", content: [{ type: "text", text: "dsh prompt" }] },
      { type: "assistant/message", content: [{ type: "reasoning", text: "thinking" }, { type: "tool_use", name: "read", input: { path: "a" } }, { type: "text", text: "dsh answer" }] },
      { type: "turn/error", error: { message: "DSH 502 bad gateway" } },
    ];
    const text = `${dshRecords.map((r) => JSON.stringify(r)).join("\n")}\n`;
    fs.mkdirSync(dshDir, { recursive: true });
    if (compress) fs.writeFileSync(dshFile, compress(Buffer.from(text)));
    else fs.writeFileSync(dshFile.replace(/\.zstd$/, ""), text);
    const dshEnv = { HOME: home, DSH_HOME: "~/.dsh" };
    const dshLoc = locateCliTranscript("dsh", `session-${dshBare}`, { home, env: dshEnv });
    assert.ok(dshLoc);
    const dshRead = readCliTranscript(`dsh`, `session-${dshBare}`, { home, env: dshEnv });
    assert.equal(dshRead.has_trailing_error, true);
    assert.equal(dshRead.final_output, "dsh answer");
    const dshFork = forkCliSession("dsh", dshBare, { home, env: dshEnv, before_error: true });
    assert.ok(dshFork.new_session_id.startsWith("session-"));
    assert.ok(dshFork.path.includes(`session-${dshFork.new_session_id.slice(8)}`));
    assert.equal(dshFork.transcript.has_trailing_error, false);
    const dshForkRead = readCliTranscript("dsh", dshFork.new_session_id, { home, env: dshEnv });
    assert.equal(dshForkRead.final_output, "dsh answer");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Copilot, Gemini JSONL, Qwen, Kimi, Droid, Cursor, Goose JSONL locators and parsers", () => {
  const home = tmpDir("st-backends-");
  try {
    const env = baseEnv(home);

    // Copilot session-state + workspace.yaml
    const copSid = "copilot-001";
    const copDir = path.join(home, ".copilot", "session-state", copSid);
    writeJsonl(path.join(copDir, "events.jsonl"), [
      { type: "session.start", data: { sessionId: copSid }, timestamp: "2025-01-01T00:00:00Z" },
      { type: "user.message", data: { content: "copilot prompt" } },
      { type: "assistant.reasoning", data: { text: "reason" } },
      { type: "assistant.message", data: { content: "copilot answer", toolRequests: [{ name: "shell", arguments: { cmd: "ls" } }] } },
      { type: "tool.execution_complete", data: { success: true, result: "files" } },
    ]);
    fs.writeFileSync(path.join(copDir, "workspace.yaml"), `id: ${copSid}\ncwd: ${home}\n`);
    const copFork = forkCliSession("copilot", copSid, { home, env });
    assert.notEqual(copFork.new_session_id, copSid);
    const newWorkspace = fs.readFileSync(path.join(path.dirname(copFork.path), "workspace.yaml"), "utf8");
    assert.match(newWorkspace, new RegExp(`id: ${copFork.new_session_id}`));
    assert.ok(readCliTranscript(copFork.path, { backend: "copilot" }).events.some((e) => e.title === "User prompt"));

    // Gemini JSONL
    const gemSid = "gem-jsonl-77";
    const gemFile = path.join(home, ".gemini", "tmp", "p1", "chats", `session-${gemSid}.jsonl`);
    writeJsonl(gemFile, [
      { role: "user", content: [{ text: "gemini q" }] },
      { role: "model", content: { parts: [{ thought: true, text: "thinking" }] } },
      { role: "model", parts: [{ text: "gemini answer" }, { functionCall: { name: "grep", args: { pattern: "x" } } }] },
    ]);
    assert.equal(locateCliTranscript("gemini", gemSid, { home, env })?.path, gemFile);
    const gemRead = readCliTranscript("gemini", gemSid, { home, env });
    assert.equal(gemRead.final_output, "gemini answer");
    assert.ok(gemRead.events.some((e) => e.kind === "tool_call"));

    // Qwen projects path
    const qwenSid = "qwen-sess-88";
    const qwenFile = path.join(home, ".qwen", "projects", "-proj", `${qwenSid}.jsonl`);
    writeJsonl(qwenFile, [{ type: "user", message: { role: "user", content: "qwen q" } }, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "qwen a" }] } }]);
    assert.equal(readCliTranscript("qwen", qwenSid, { home, env }).final_output, "qwen a");

    // Kimi agents/main/wire.jsonl
    const kimiSid = "kimi-sess-99";
    const kimiFile = path.join(home, ".kimi-code", "sessions", "wd-1", kimiSid, "agents", "main", "wire.jsonl");
    writeJsonl(kimiFile, [
      { type: "context.append_message", message: { role: "user", content: [{ type: "text", text: "kimi q" }] } },
      { type: "context.append_message", message: { role: "assistant", content: [{ type: "text", text: "kimi a" }] } },
    ]);
    assert.equal(locateCliTranscript("kimi", kimiSid, { home, env })?.path, kimiFile);
    assert.equal(readCliTranscript("kimi", kimiSid, { home, env }).final_output, "kimi a");
    const kimiFork = forkCliSession("kimi", kimiSid, { home, env });
    assert.ok(kimiFork.path.endsWith(path.join("agents", "main", "wire.jsonl")));

    // Droid sessions/<sid>.jsonl
    const droidSid = "droid-sess-101";
    const droidFile = path.join(home, ".factory", "sessions", `${droidSid}.jsonl`);
    writeJsonl(droidFile, [{ type: "message", message: { role: "user", content: "droid q" } }, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "droid a" }] } }]);
    assert.equal(locateCliTranscript("droid", droidSid, { home, env })?.path, droidFile);
    assert.equal(readCliTranscript("droid", droidSid, { home, env }).final_output, "droid a");

    // Cursor agent-transcripts
    const cursorSid = "cursor-sess-102";
    const cursorFile = path.join(home, ".cursor", "projects", "proj-hash", "agent-transcripts", `${cursorSid}.jsonl`);
    writeJsonl(cursorFile, [{ role: "user", message: { content: [{ type: "text", text: "cursor q" }] } }, { role: "assistant", message: { content: [{ type: "text", text: "cursor a" }] } }]);
    assert.equal(locateCliTranscript("cursor", cursorSid, { home, env })?.path, cursorFile);
    assert.equal(readCliTranscript("cursor", cursorSid, { home, env }).final_output, "cursor a");

    // Goose JSONL
    const gooseSid = "goose-sess-103";
    const gooseFile = path.join(home, ".local", "share", "goose", "sessions", `${gooseSid}.jsonl`);
    writeJsonl(gooseFile, [{ role: "user", content: [{ type: "text", text: "goose q" }] }, { role: "assistant", content: [{ type: "text", text: "goose a" }, { type: "toolRequest", name: "developer__shell", arguments: { command: "ls" } }] }]);
    assert.equal(locateCliTranscript("goose", gooseSid, { home, env })?.path, gooseFile);
    assert.equal(readCliTranscript("goose", gooseSid, { home, env }).final_output, "goose a");

    // Unsupported backends
    for (const backend of ["amp", "acp", "custom"]) {
      assert.equal(locateCliTranscript(backend, "anything", { home, env }), null);
      assert.deepEqual(getBackendTranscriptCapabilities(backend), { read: false, rewind: false, fork: false, delete: false });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("OpenCode legacy message dir (and SQLite when available) + Goose SQLite read-only inspection", () => {
  const home = tmpDir("st-opencode-");
  try {
    const dataDir = path.join(home, ".local", "share");
    const env = baseEnv(home, { XDG_DATA_HOME: dataDir });
    const ocSid = "oc-sess-1";
    const msgDir = path.join(dataDir, "opencode", "storage", "message", ocSid);
    fs.mkdirSync(msgDir, { recursive: true });
    fs.writeFileSync(path.join(msgDir, "m1.json"), JSON.stringify({ id: "m1", sessionID: ocSid, role: "user", time: { created: 100 }, content: "oc q" }));
    fs.writeFileSync(path.join(msgDir, "m2.json"), JSON.stringify({ id: "m2", sessionID: ocSid, role: "assistant", time: { created: 200 }, content: [{ type: "text", text: "oc a" }] }));
    const loc = locateCliTranscript("opencode", ocSid, { home, env });
    assert.ok(loc);
    assert.equal(loc!.format, "opencode-dir");
    assert.deepEqual(loc!.capabilities, { read: true, rewind: true, fork: true, delete: true });
    assert.equal(readCliTranscript("opencode", ocSid, { home, env }).final_output, "oc a");
    const fork = forkCliSession("opencode", ocSid, { home, env, to_line: 1 });
    assert.equal(fork.lines_copied, 1);
    assert.ok(fs.existsSync(path.join(fork.path, "m1.json")));

    let hasSqlite = false;
    try {
      const sqlite = requireBuiltin("node:sqlite") as { DatabaseSync: new (p: string) => any };
      hasSqlite = true;
      const dbDir = path.join(home, "sqlite-home");
      const ocDbPath = path.join(dbDir, "opencode", "opencode.db");
      fs.mkdirSync(dbDir, { recursive: true });
      fs.mkdirSync(path.dirname(ocDbPath), { recursive: true });
      const db = new sqlite.DatabaseSync(ocDbPath);
      db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);");
      db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)").run("a1", "sql-oc-sid", 1, JSON.stringify({ role: "user" }));
      db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run("p1", "a1", "sql-oc-sid", 1, JSON.stringify({ type: "text", text: "sql oc prompt" }));
      db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)").run("a2", "sql-oc-sid", 2, JSON.stringify({ role: "assistant" }));
      db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run("p2", "a2", "sql-oc-sid", 2, JSON.stringify({ type: "text", text: "sql oc answer" }));
      db.close();
      const sqlLoc = locateCliTranscript("opencode", "sql-oc-sid", { home: dbDir, env: { XDG_DATA_HOME: dbDir } });
      assert.ok(sqlLoc);
      assert.equal(sqlLoc!.capabilities.rewind, false);
      const sqlRead = readCliTranscript("opencode", "sql-oc-sid", { home: dbDir, env: { XDG_DATA_HOME: dbDir } });
      assert.equal(sqlRead.final_output, "sql oc answer");
      assert.throws(() => rewindCliSession("opencode", "sql-oc-sid", { home: dbDir, env: { XDG_DATA_HOME: dbDir }, mode: "drop_last_turns" }), /not supported|read-only/);

      const gooseRoot = path.join(dbDir, "goose-data");
      const gooseDir = path.join(gooseRoot, "goose", "sessions");
      fs.mkdirSync(gooseDir, { recursive: true });
      const gdb = new sqlite.DatabaseSync(path.join(gooseDir, "sessions.db"));
      gdb.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);");
      gdb.prepare("INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)").run("sql-goose", "user", "goose sql q", 1);
      gdb.prepare("INSERT INTO messages (session_id, role, content, created_at) VALUES (?, ?, ?, ?)").run("sql-goose", "assistant", "goose sql a", 2);
      gdb.close();
      const gLoc = locateCliTranscript("goose", "sql-goose", { home: dbDir, env: { XDG_DATA_HOME: gooseRoot } });
      assert.ok(gLoc);
      assert.equal(gLoc!.capabilities.fork, false);
      assert.equal(readCliTranscript("goose", "sql-goose", { home: dbDir, env: { XDG_DATA_HOME: gooseRoot } }).final_output, "goose sql a");
    } catch (error) {
      if (hasSqlite) throw error;
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("JobManager slim history snapshots and fallback plugin snapshots", () => {
  const home = tmpDir("st-slim-mgr-");
  try {
    const sid = "claude-slim-mgr";
    const fixture = claudeFixture(home, sid, false);
    const managerWithLocator = new JobManager({
      env: fixture.env,
      hasCliTranscript: (job) => Boolean(locateCliTranscript(job.backend, job.session_id ?? "", { env: fixture.env, home })),
    });
    const terminal = managerWithLocator.createJob({
      prompt: "hi", label: null, backend: "claude", model: "m", reasoning_effort: null, workdir: fixture.cwd,
    });
    terminal.session_id = sid;
    terminal.status = "done";
    terminal.finished_at_ms = Date.now();
    terminal.addEvent("message", "msg", "plugin copy");
    const snapshot = managerWithLocator.exportHistorySnapshots()[0]!;
    assert.equal(snapshot.transcript_source, "cli");
    assert.equal(snapshot.events, undefined);

    const plainManager = new JobManager({ env: fixture.env });
    const fallbackJob = plainManager.createJob({
      prompt: "hi", label: null, backend: "claude", model: "m", reasoning_effort: null, workdir: fixture.cwd,
    });
    fallbackJob.session_id = "nonexistent-session-id";
    fallbackJob.status = "done";
    fallbackJob.finished_at_ms = Date.now();
    fallbackJob.addEvent("message", "msg", "plugin fallback");
    const fallbackSnap = plainManager.exportHistorySnapshots()[0]!;
    assert.equal(fallbackSnap.transcript_source, "plugin");
    assert.equal(fallbackSnap.events?.length, 2);

    const directSnap = terminal.historySnapshot({ omitEvents: true });
    assert.equal(directSnap.events, undefined);
    assert.equal(directSnap.transcript_source, "cli");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("OrchestratorServer: live terminal CLI transcript, secret redaction, known_version reset, CheckTasks tail, and slim history.json", async () => {
  const home = tmpDir("st-server-live-");
  let server: OrchestratorServer | undefined;
  try {
    const configPath = path.join(home, "config.json");
    const dataDir = path.join(home, "data");
    const env = baseEnv(home, {
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      HARNESSES_DATA_DIR: dataDir,
    });
    const secret = "sk-ant-" + "abcdefghijklmnop1234567890";
    const patternSecret = "sk-ant-" + "ZYXWVUTSRQPONMLKJIHGFEDCBA";
    const config = defaultUserConfig(env);
    config.harnesses.claude!.env = { ...config.harnesses.claude!.env, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CUSTOM_API_KEY: secret };
    saveUserConfig(config, { configPath, env });
    const configStore = new ConfigStore({ configPath, dataDir, env });
    const historyStore = new HistoryStore({ path: path.join(dataDir, "history.json"), debounceMs: 0 });
    server = new OrchestratorServer({ env, configStore, historyStore, disableLiveSignals: true });

    const sid = "claude-live-server-1";
    const fixture = claudeFixture(home, sid, true);
    const job = makeTerminalJob(server, "claude", sid, fixture.cwd, "error");
    job.error = "Claude API error: stale";
    // Append secret-bearing message after a clean assistant response (and 402 error line).
    fs.appendFileSync(fixture.file, `${JSON.stringify({ type: "assistant", isApiErrorMessage: true, sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: `API Error: 402 token=${secret} key=${patternSecret}` }] } })}\n`);
    invalidateTranscriptCache(fixture.file);

    const first = await rpcCall(server, 1, "app_get_job", { job_id: job.job_id, known_version: "old-version" });
    assert.equal(first.isError, undefined);
    assert.equal(first.structuredContent!.reset_events, true);
    assert.equal(first.structuredContent!.transcript.source, "cli");
    assert.equal(first.structuredContent!.job.error.includes(secret), false);
    const allText = JSON.stringify(first.structuredContent);
    assert.equal(allText.includes(secret), false);
    assert.equal(allText.includes(patternSecret), false);

    const version = first.structuredContent!.transcript.version as string;
    const second = await rpcCall(server, 2, "app_get_job", { job_id: job.job_id, known_version: version, since_seq: 1 });
    assert.equal(second.structuredContent!.reset_events, false);
    assert.ok((second.structuredContent!.events as unknown[]).length < (first.structuredContent!.events as unknown[]).length);

    // External truncation clears trailing error + changes version -> reset_events true and error cleared.
    const cleanRecords = [
      { type: "summary", sessionId: sid },
      { type: "user", sessionId: sid, message: { role: "user", content: "only q" } },
      { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "clean external answer" }] } },
    ];
    writeJsonl(fixture.file, cleanRecords);
    const third = await rpcCall(server, 3, "app_get_job", { job_id: job.job_id, known_version: version, since_seq: 99 });
    assert.equal(third.structuredContent!.reset_events, true);
    assert.equal(third.structuredContent!.job.error, null);
    assert.equal(third.structuredContent!.job.final_output, "clean external answer");
    assert.equal((third.structuredContent!.events as unknown[]).length, 2);

    const checked = await rpcCall(server, 4, "CheckTasks", { job_ids: [job.job_id], tail_events: 2 });
    const recent = checked.structuredContent!.jobs[0].recent_events as unknown[];
    assert.equal(recent.length, 2);

    server.manager.persistHistorySoon();
    server.manager.flushHistory();
    const historyRaw = fs.readFileSync(path.join(dataDir, "history.json"), "utf8");
    const persisted = JSON.parse(historyRaw).jobs.find((entry: { job_id: string }) => entry.job_id === job.job_id);
    assert.equal(persisted.transcript_source, "cli");
    assert.equal("events" in persisted, false);

    // A fresh server hydrates the slim snapshot and still serves full live CLI events.
    const server2 = new OrchestratorServer({
      env,
      configStore: new ConfigStore({ configPath, dataDir, env }),
      historyStore: new HistoryStore({ path: path.join(dataDir, "history.json"), debounceMs: 0 }),
      disableLiveSignals: true,
    });
    try {
      const restored = [...server2.manager.jobs.values()].find((entry) => entry.job_id === job.job_id)!;
      assert.ok(restored?.from_history);
      assert.equal(restored.events.length, 0);
      const restoredView = await rpcCall(server2, 99, "app_get_job", { job_id: restored.job_id });
      assert.equal(restoredView.structuredContent!.transcript.source, "cli");
      assert.equal((restoredView.structuredContent!.events as unknown[]).length, 2);
    } finally {
      server2.shutdown();
    }

    // Plugin fallback transcript descriptor for job with no CLI file.
    const fallbackJob = makeTerminalJob(server, "claude", "no-such-native-session", fixture.cwd, "done");
    const fallbackGet = await rpcCall(server, 5, "app_get_job", { job_id: fallbackJob.job_id });
    assert.equal(fallbackGet.structuredContent!.transcript.source, "plugin");
    assert.equal(fallbackGet.structuredContent!.events.length, fallbackJob.events.length);
  } finally {
    server?.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_get_job streams 400-event CLI transcripts in cursor pages with clipped text and exact metadata", async () => {
  const home = tmpDir("st-server-bounded-");
  let server: OrchestratorServer | undefined;
  try {
    const configPath = path.join(home, "config.json");
    const dataDir = path.join(home, "data");
    const env = baseEnv(home, {
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      HARNESSES_DATA_DIR: dataDir,
    });
    const config = defaultUserConfig(env);
    config.harnesses.claude!.env = { ...config.harnesses.claude!.env, CLAUDE_CONFIG_DIR: path.join(home, ".claude") };
    saveUserConfig(config, { configPath, env });
    const configStore = new ConfigStore({ configPath, dataDir, env });
    const historyStore = new HistoryStore({ path: path.join(dataDir, "history.json"), debounceMs: 0 });
    server = new OrchestratorServer({ env, configStore, historyStore, disableLiveSignals: true });

    const sid = "claude-large-session-1";
    const fixture = claudeFixture(home, sid, false);
    const records: unknown[] = [{ type: "summary", sessionId: sid }];
    for (let i = 1; i <= 100; i++) {
      records.push(
        { type: "user", sessionId: sid, timestamp: "2025-01-01T00:00:00.000Z", message: { role: "user", content: `Prompt ${i}` } },
        { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } },
        { type: "user", sessionId: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "x".repeat(10_000) }] } },
        { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: "answer ".repeat(2000) }] } },
      );
    }
    writeJsonl(fixture.file, records);
    invalidateTranscriptCache(fixture.file);

    const job = makeTerminalJob(server, "claude", sid, fixture.cwd, "done");
    const res = await rpcCall(server, 1, "app_get_job", { job_id: job.job_id });
    assert.equal(res.isError, undefined);
    const sc = res.structuredContent!;
    const events = sc.events as Array<{ seq: number; ts_ms: number; kind: string; title: string; text: string; raw_line?: number }>;

    // Exactly 400 parsed events (100 status + 100 tool_call + 100 tool_result + 100 message).
    assert.equal(sc.next_seq, 400);
    assert.equal(sc.job.event_count, 400);
    assert.equal(sc.total_events, 400);
    assert.equal(sc.has_more_before, true);
    assert.equal(sc.earliest_seq, 281);
    assert.equal(sc.latest_seq, 400);
    assert.equal(events.length, 120);
    assert.equal(events[0]!.seq, 281);
    assert.equal(events[events.length - 1]!.seq, 400);

    for (const event of events) {
      assert.equal(typeof event.ts_ms, "number");
      assert.equal(typeof event.title, "string");
      assert.equal(typeof event.raw_line, "number");
      if (event.kind === "tool_result") assert.ok(event.text.length <= 1500, `tool_result length ${event.text.length}`);
      if (event.kind === "message") {
        assert.ok(event.text.length <= 8000 && event.text.length > 1500, `message length ${event.text.length}`);
      }
    }

    // Full transcript metadata is untouched by event pagination.
    assert.equal(sc.transcript.raw_line_count, records.length);
    assert.equal(sc.transcript.rewind_points.length, 100);

    // Walk backward via before_seq chunks: 161..280, 41..160, 1..40.
    const seenPages: number[][] = [events.map((e) => e.seq)];
    const expectedChunks = [
      { before: 281, first: 161, last: 280, hasMore: true },
      { before: 161, first: 41, last: 160, hasMore: true },
      { before: 41, first: 1, last: 40, hasMore: false },
    ];
    let rpcId = 2;
    for (const chunk of expectedChunks) {
      const pageRes = await rpcCall(server, rpcId++, "app_get_job", {
        job_id: job.job_id,
        known_version: sc.transcript.version,
        before_seq: chunk.before,
      });
      const pageSc = pageRes.structuredContent!;
      const pageEvents = pageSc.events as Array<{ seq: number }>;
      assert.deepEqual(pageEvents.map((e) => e.seq), Array.from({ length: chunk.last - chunk.first + 1 }, (_, i) => chunk.first + i));
      assert.equal(pageSc.earliest_seq, chunk.first);
      assert.equal(pageSc.latest_seq, chunk.last);
      assert.equal(pageSc.total_events, 400);
      assert.equal(pageSc.has_more_before, chunk.hasMore);
      seenPages.unshift(pageEvents.map((e) => e.seq));
    }
    const allSeqs = seenPages.flat();
    assert.deepEqual(allSeqs, Array.from({ length: 400 }, (_, i) => i + 1));
    assert.equal(new Set(allSeqs).size, 400);

    // Explicit limit overrides and clamps to the 300 max.
    const limit250 = await rpcCall(server, 20, "app_get_job", { job_id: job.job_id, limit: 250 });
    const limit250Events = limit250.structuredContent!.events as Array<{ seq: number }>;
    assert.equal(limit250Events.length, 250);
    assert.equal(limit250.structuredContent!.earliest_seq, 151);
    assert.equal(limit250.structuredContent!.latest_seq, 400);
    assert.equal(limit250.structuredContent!.has_more_before, true);

    const limitMax = await rpcCall(server, 21, "app_get_job", { job_id: job.job_id, limit: 9999 });
    const limitMaxEvents = limitMax.structuredContent!.events as Array<{ seq: number }>;
    assert.equal(limitMaxEvents.length, 300);
    assert.equal(limitMax.structuredContent!.earliest_seq, 101);
    assert.equal(limitMax.structuredContent!.latest_seq, 400);

    const limitBack = await rpcCall(server, 22, "app_get_job", { job_id: job.job_id, before_seq: 200, limit: 50 });
    const limitBackEvents = limitBack.structuredContent!.events as Array<{ seq: number }>;
    assert.deepEqual(limitBackEvents.map((e) => e.seq), Array.from({ length: 50 }, (_, i) => 150 + i));
    assert.equal(limitBack.structuredContent!.has_more_before, true);

    // since_seq still delivers incremental tail events.
    const incremental = await rpcCall(server, 30, "app_get_job", { job_id: job.job_id, known_version: sc.transcript.version, since_seq: 395 });
    assert.equal(incremental.structuredContent!.events.length, 5);
    assert.equal(incremental.structuredContent!.next_seq, 400);

    // content[0].text fallback remains valid and matches structuredContent.
    const parsed = JSON.parse(res.content[0]!.text);
    assert.equal(parsed.events.length, 120);
    assert.equal(parsed.next_seq, 400);
    assert.equal(parsed.has_more_before, true);
  } finally {
    server?.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("forEachJsonlLineSync and readCliTranscript decode multi-byte UTF-8 straddling 64 KB boundaries with exact raw_line numbers", () => {
  assert.equal(MAX_STREAMED_JSONL_BYTES, 64 * 1024 * 1024);
  const home = tmpDir("st-utf8-chunk-");
  try {
    const sid = "claude-utf8-straddle-1";
    const fixture = claudeFixture(home, sid, false);
    const enc = (s: string) => Buffer.byteLength(s, "utf8");

    const userHead = `{"type":"user","sessionId":${JSON.stringify(sid)},"message":{"role":"user","content":"`;
    const userTail = `"}}`;
    const asstHead = `{"type":"assistant","sessionId":${JSON.stringify(sid)},"message":{"role":"assistant","content":[{"type":"text","text":"`;
    const asstTail = `"}]}}`;

    // Line 1: 4-byte 🚀 starts at global byte 65535 -> spans 65535..65538 (straddles 65536).
    const pad1 = 65535 - enc(userHead);
    const line1 = `${userHead}${"a".repeat(pad1)}🚀中文${userTail}`;
    const sep1 = "\r\n";

    // Line 2 (whitespace-only) and Line 3 (empty) must keep physical numbering.
    const line2 = "   ";
    const sep2 = "\r\n";
    const line3 = "";
    const sep3 = "\n";

    // Line 4: 3-byte 汉 starts at global byte 131071 -> spans 131071..131073 (straddles 131072).
    const offset4 = enc(line1 + sep1 + line2 + sep2 + line3 + sep3);
    const pad4 = 131071 - offset4 - enc(asstHead);
    const line4 = `${asstHead}${"b".repeat(pad4)}汉字测试🎯${asstTail}`;
    const sep4 = "\r\n";

    // Line 5: 4-byte 😀 starts at global byte 196607 -> spans 196607..196610 (straddles 196608).
    const offset5 = offset4 + enc(line4 + sep4);
    const pad5 = 196607 - offset5 - enc(userHead);
    const line5 = `${userHead}${"c".repeat(pad5)}😀尾🙂${userTail}`;

    const fullText = `${line1}${sep1}${line2}${sep2}${line3}${sep3}${line4}${sep4}${line5}\n`;
    fs.mkdirSync(path.dirname(fixture.file), { recursive: true });
    fs.writeFileSync(fixture.file, fullText, "utf8");
    invalidateTranscriptCache(fixture.file);

    // Direct streaming helper verification.
    const directLines: Array<{ line: string; lineNumber: number }> = [];
    const directCount = forEachJsonlLineSync(fixture.file, (line, lineNumber) => {
      directLines.push({ line, lineNumber });
    });
    assert.equal(directCount, 5);
    assert.deepEqual(directLines, [
      { line: line1, lineNumber: 1 },
      { line: line2, lineNumber: 2 },
      { line: line3, lineNumber: 3 },
      { line: line4, lineNumber: 4 },
      { line: line5, lineNumber: 5 },
    ]);

    // readCliTranscript end-to-end verification: zero mojibake, exact raw_line and raw_line_count.
    const read = readCliTranscript(fixture.file, { backend: "claude" });
    assert.equal(read.raw_line_count, 5);
    assert.equal(read.truncated, false);
    assert.equal(read.events.length, 3);
    assert.deepEqual(read.events.map((e) => e.raw_line), [1, 4, 5]);
    assert.equal(read.events[0]!.kind, "status");
    assert.equal(read.events[1]!.kind, "message");
    assert.equal(read.events[2]!.kind, "status");
    assert.ok(read.events[0]!.text.includes("🚀中文"));
    assert.ok(read.events[1]!.text.includes("汉字测试🎯"));
    assert.ok(read.events[2]!.text.includes("😀尾🙂"));
    assert.equal(JSON.stringify(read.events).includes("\uFFFD"), false);

    // File without trailing newline still numbers final physical line correctly.
    fs.writeFileSync(fixture.file, `${line1}\n\n${line4}`, "utf8");
    invalidateTranscriptCache(fixture.file);
    const noTrail = readCliTranscript(fixture.file, { backend: "claude" });
    assert.equal(noTrail.raw_line_count, 3);
    assert.deepEqual(noTrail.events.map((e) => e.raw_line), [1, 3]);
    assert.equal(noTrail.events[1]!.text.includes("汉字测试🎯"), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("RewindSession / app_rewind_session and ForkSession / app_fork_session RPC end-to-end", async () => {
  const home = tmpDir("st-server-rw-fk-");
  let server: OrchestratorServer | undefined;
  try {
    const configPath = path.join(home, "config.json");
    const dataDir = path.join(home, "data");
    const claudeDir = path.join(home, ".claude");
    const env = baseEnv(home, { CLAUDE_CONFIG_DIR: claudeDir, HARNESSES_DATA_DIR: dataDir });
    const config = defaultUserConfig(env);
    config.harnesses.claude!.env = { CLAUDE_CONFIG_DIR: claudeDir };
    saveUserConfig(config, { configPath, env });
    const configStore = new ConfigStore({ configPath, dataDir, env });
    server = new OrchestratorServer({ env, configStore, disableHistory: true, disableLiveSignals: true });

    assert.deepEqual(getToolDefinition("RewindSession")?.annotations && {
      destructive: getToolDefinition("RewindSession")!.annotations!.destructiveHint,
      openWorld: getToolDefinition("RewindSession")!.annotations!.openWorldHint,
    }, { destructive: true, openWorld: false });
    assert.deepEqual(getToolDefinition("ForkSession")?.annotations && {
      destructive: getToolDefinition("ForkSession")!.annotations!.destructiveHint,
      openWorld: getToolDefinition("ForkSession")!.annotations!.openWorldHint,
    }, { destructive: false, openWorld: false });
    assert.equal(getToolDefinition("app_rewind_session")?._meta?.ui && ((getToolDefinition("app_rewind_session")!._meta!.ui) as Record<string, unknown>).visibility[0], "app");

    const sid = "claude-rpc-session-1";
    const fixture = claudeFixture(home, sid, true);
    const job = makeTerminalJob(server, "claude", sid, fixture.cwd, "error");
    job.harness_id = "claude";

    // Active job on same session refuses rewind.
    const running = server.manager.createJob({ prompt: "active", label: null, backend: "claude", harness_id: "claude", model: "m", reasoning_effort: null, workdir: fixture.cwd });
    running.session_id = sid;
    running.status = "running";
    const refused = await rpcCall(server, 1, "app_rewind_session", { job_id: job.job_id, mode: "before_error" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /active job/);
    running.status = "cancelled";
    running.finished_at_ms = Date.now();

    // Rewind via app RPC before_error.
    const rew = await rpcCall(server, 2, "app_rewind_session", { job_id: job.job_id, mode: "before_error" });
    assert.equal(rew.isError, undefined);
    assert.equal(rew.structuredContent!.lines_after, 7);
    assert.ok(fs.existsSync(rew.structuredContent!.backup_path));
    assert.equal(rew.structuredContent!.transcript.has_trailing_error, false);
    assert.equal(job.error, null);

    // Fork via app RPC without prompt creates a completed forked job selectable in Monitor.
    const forkNoPrompt = await rpcCall(server, 3, "app_fork_session", { job_id: job.job_id, label: "Branch A" });
    assert.equal(forkNoPrompt.isError, undefined);
    const newSid1 = forkNoPrompt.structuredContent!.new_session_id as string;
    assert.ok(newSid1 && newSid1 !== sid);
    assert.notEqual(forkNoPrompt.structuredContent!.forked_job_id, job.job_id);
    const forkedJob = server.manager.get(forkNoPrompt.structuredContent!.forked_job_id)!;
    assert.equal(forkedJob.status, "done");
    assert.equal(forkedJob.session_id, newSid1);
    assert.equal(forkedJob.label, "Branch A");
    assert.equal(server.manager.sessions.get(newSid1)?.backend, "claude");
    const resumedForkMeta = await rpcCall(server, 4, "app_get_job", { job_id: forkedJob.job_id });
    assert.equal(resumedForkMeta.structuredContent!.transcript.source, "cli");

    // Fork model tool with prompt (async=false) using a real executable shim.
    const mockScript = path.join(home, "fake-claude.mjs");
    fs.writeFileSync(mockScript, `
const args = process.argv.slice(2);
const r = args.indexOf("--resume");
const sid = r >= 0 ? args[r + 1] : "fallback-sid";
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sid }) + "\\n");
process.stdout.write(JSON.stringify({ type: "assistant", session_id: sid, message: { role: "assistant", content: [{ type: "text", text: "fork prompt answered" }] } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "fork prompt answered", session_id: sid }) + "\\n");
`, "utf8");
    let commandPath = mockScript;
    if (process.platform === "win32") {
      const cmdPath = path.join(home, "fake-claude.cmd");
      fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0\\fake-claude.mjs" %*\r\n`, "utf8");
      commandPath = cmdPath;
    } else {
      fs.chmodSync(mockScript, 0o755);
    }
    const updatedConfig = server.configStore.getConfig();
    updatedConfig.harnesses.claude!.command = commandPath;
    updatedConfig.harnesses.claude!.transport = "oneshot";
    saveUserConfig(updatedConfig, { configPath, env });
    server.configStore.reloadFromDisk(true);

    // Reset session file to clean fork point so before_error isn't needed.
    const forkWithPrompt = await rpcCall(server, 5, "ForkSession", {
      job_id: job.job_id,
      prompt: "Continue in fork",
      async: false,
      to_line: 3,
      label: "Fork With Prompt",
    });
    assert.equal(forkWithPrompt.isError, undefined, forkWithPrompt.content[0]?.text);
    const newSid2 = forkWithPrompt.structuredContent!.new_session_id as string;
    const newJobId = forkWithPrompt.structuredContent!.job_id as string;
    assert.ok(newSid2 && newJobId);
    const dispatched = server.manager.get(newJobId)!;
    assert.equal(dispatched.session_id, newSid2);
    assert.equal(dispatched.status, "done");
    const newSessionRecord = server.manager.sessions.get(newSid2);
    assert.equal(newSessionRecord?.harness_id ?? newSessionRecord?.backend, "claude");
  } finally {
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("deleteCliSession: capabilities flags and path traversal / graceful no-op guards", () => {
  const home = tmpDir("st-del-caps-");
  try {
    const env = baseEnv(home);
    for (const backend of ["claude", "codex", "pi", "dsh", "copilot", "gemini", "qwen", "kimi", "droid", "cursor", "opencode", "goose"]) {
      assert.equal(getBackendTranscriptCapabilities(backend).delete, true, `${backend} delete capability`);
    }
    for (const backend of ["amp", "acp", "custom"]) {
      assert.deepEqual(getBackendTranscriptCapabilities(backend), { read: false, rewind: false, fork: false, delete: false });
    }

    const fixture = claudeFixture(home, "real-sid-keep", false);
    for (const bad of ["", "  ", "..", "../evil", "..\\evil", "a/b", "a\\b", "bad\0id", " ../evil"]) {
      assert.throws(() => deleteCliSession("claude", bad, { home, env }), /Invalid or unsafe session_id/);
    }
    assert.ok(fs.existsSync(fixture.file), "real session untouched after traversal attempts");

    const noop = deleteCliSession("claude", "missing-sid-123", { home, env });
    assert.deepEqual(noop, { ok: true, backend: "claude", session_id: "missing-sid-123", cli_deleted: false, deleted_paths: [] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("deleteCliSession: native file/dir backends remove only target session storage", () => {
  const home = tmpDir("st-del-native-");
  try {
    const claudeDir = path.join(home, ".claude");
    const codexDir = path.join(home, ".codex");
    const piDir = path.join(home, ".pi", "agent");
    const dshDir = path.join(home, ".dsh");
    const copilotDir = path.join(home, ".copilot");
    const geminiDir = path.join(home, ".gemini");
    const qwenDir = path.join(home, ".qwen");
    const kimiDir = path.join(home, ".kimi-code");
    const factoryDir = path.join(home, ".factory");
    const cursorDir = path.join(home, ".cursor");
    const env = baseEnv(home, {
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
      PI_CODING_AGENT_DIR: piDir,
      DSH_HOME: dshDir,
      COPILOT_HOME: copilotDir,
      GEMINI_CLI_HOME: geminiDir,
      QWEN_HOME: qwenDir,
      KIMI_CODE_HOME: kimiDir,
      FACTORY_HOME: factoryDir,
      CURSOR_HOME: cursorDir,
    });
    const writeFile = (file: string, content = "{}\n") => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, "utf8");
    };

    // Claude: file + sibling <sid>/ dir, other session untouched.
    {
      const sid = "claude-del-1";
      const other = "claude-keep-1";
      const fx = claudeFixture(home, sid, false);
      const otherFx = claudeFixture(home, other, false);
      const projectDir = path.dirname(fx.file);
      fs.mkdirSync(path.join(projectDir, sid), { recursive: true });
      writeFile(path.join(projectDir, sid, "subagents", "agent.jsonl"));
      fs.mkdirSync(path.join(projectDir, other), { recursive: true });
      const res = deleteCliSession("claude", sid, { home, env, cwd: fx.cwd });
      assert.equal(res.ok, true);
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(fx.file), false);
      assert.equal(fs.existsSync(path.join(projectDir, sid)), false);
      assert.equal(fs.existsSync(otherFx.file), true);
      assert.equal(fs.existsSync(path.join(projectDir, other)), true);
      assert.equal(fs.existsSync(path.join(claudeDir, "projects")), true);
    }

    // Codex: rollout .jsonl + .jsonl.zst of same stem removed; sibling session kept.
    {
      const sid = "codex-del-1";
      const other = "codex-keep-1";
      const stem = path.join(codexDir, "sessions", "2025", "01", "01", `rollout-2025-01-01T00-00-00-${sid}`);
      writeFile(`${stem}.jsonl`);
      writeFile(`${stem}.jsonl.zst`, "zst-bytes");
      const otherFile = path.join(codexDir, "sessions", "2025", "01", "01", `rollout-2025-01-01T00-00-00-${other}.jsonl`);
      writeFile(otherFile);
      const loc = locateCliTranscript("codex", sid, { home, env });
      assert.ok(loc && loc.capabilities.delete);
      const res = deleteCliSession("codex", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(`${stem}.jsonl`), false);
      assert.equal(fs.existsSync(`${stem}.jsonl.zst`), false);
      assert.equal(fs.existsSync(otherFile), true);
    }

    // Pi: *_<sid>.jsonl and <sid>.jsonl variants.
    for (const style of ["underscore", "plain"] as const) {
      const sid = `pi-del-${style}`;
      const other = `pi-keep-${style}`;
      const cwd = path.join(home, "pi-ws", style);
      const groupDir = path.join(piDir, "sessions", cwd.replace(/[^A-Za-z0-9]/g, "-"));
      const target = path.join(groupDir, style === "underscore" ? `20250101_${sid}.jsonl` : `${sid}.jsonl`);
      const sibling = path.join(groupDir, style === "underscore" ? `20250101_${other}.jsonl` : `${other}.jsonl`);
      writeFile(target);
      writeFile(sibling);
      const res = deleteCliSession("pi", sid, { home, env, cwd });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(target), false);
      assert.equal(fs.existsSync(sibling), true);
    }

    // DSH: session-<bareSid>/ directory removed whole; loose file deletes only file.
    {
      const bare = "dsh-del-uuid-1";
      const sid = `session-${bare}`;
      const sessionDir = path.join(dshDir, "sessions", "groupA", sid);
      const v4 = path.join(sessionDir, "session.v4.jsonl");
      writeFile(v4);
      writeFile(path.join(sessionDir, "session.v2.jsonl.zstd"), "old");
      const siblingDir = path.join(dshDir, "sessions", "groupA", "session-dsh-keep-1");
      writeFile(path.join(siblingDir, "session.v4.jsonl"));
      const res = deleteCliSession("dsh", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(sessionDir), false);
      assert.equal(fs.existsSync(path.join(dshDir, "sessions", "groupA")), true);
      assert.equal(fs.existsSync(path.join(siblingDir, "session.v4.jsonl")), true);

      const looseBare = "dsh-loose-9";
      const looseFile = path.join(dshDir, "sessions", "groupA", `${looseBare}.jsonl`);
      writeFile(looseFile);
      const looseRes = deleteCliSession("dsh", looseBare, { home, env });
      assert.equal(looseRes.cli_deleted, true);
      assert.equal(fs.existsSync(looseFile), false);
      assert.equal(fs.existsSync(path.join(dshDir, "sessions", "groupA")), true);
    }

    // Copilot: session-state/<sid>/ directory vs chats/<sid>.jsonl fallback.
    {
      const sid = "copilot-del-1";
      const other = "copilot-keep-1";
      const sDir = path.join(copilotDir, "session-state", sid);
      writeFile(path.join(sDir, "events.jsonl"));
      writeFile(path.join(sDir, "workspace.yaml"), "id: test\n");
      writeFile(path.join(copilotDir, "session-state", other, "events.jsonl"));
      const res = deleteCliSession("copilot", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(sDir), false);
      assert.equal(fs.existsSync(path.join(copilotDir, "session-state", other, "events.jsonl")), true);
      assert.equal(fs.existsSync(path.join(copilotDir, "session-state")), true);

      const chatSid = "copilot-chat-del";
      const chatFile = path.join(copilotDir, "chats", `${chatSid}.jsonl`);
      writeFile(chatFile);
      const chatOther = path.join(copilotDir, "chats", "copilot-chat-keep.jsonl");
      writeFile(chatOther);
      const chatRes = deleteCliSession("copilot", chatSid, { home, env });
      assert.equal(chatRes.cli_deleted, true);
      assert.equal(fs.existsSync(chatFile), false);
      assert.equal(fs.existsSync(chatOther), true);
      assert.equal(fs.existsSync(path.join(copilotDir, "chats")), true);
    }

    // Gemini & Qwen: located .json / .jsonl file removed, sibling kept, chats/ intact.
    {
      const gSid = "gemini-del-1";
      const gFile = path.join(geminiDir, "tmp", "projhash", "chats", `${gSid}.json`);
      const gKeep = path.join(geminiDir, "tmp", "projhash", "chats", "gemini-keep-1.json");
      writeFile(gFile, JSON.stringify({ sessionId: gSid, messages: [] }));
      writeFile(gKeep, JSON.stringify({ sessionId: "gemini-keep-1", messages: [] }));
      assert.equal(deleteCliSession("gemini", gSid, { home, env }).cli_deleted, true);
      assert.equal(fs.existsSync(gFile), false);
      assert.equal(fs.existsSync(gKeep), true);
      assert.equal(fs.existsSync(path.dirname(gFile)), true);

      const qSid = "qwen-del-1";
      const qFile = path.join(qwenDir, "projects", "projhash", `${qSid}.jsonl`);
      const qKeep = path.join(qwenDir, "projects", "projhash", "qwen-keep-1.jsonl");
      writeFile(qFile);
      writeFile(qKeep);
      assert.equal(deleteCliSession("qwen", qSid, { home, env }).cli_deleted, true);
      assert.equal(fs.existsSync(qFile), false);
      assert.equal(fs.existsSync(qKeep), true);
    }

    // Kimi: <wdDir>/<sid>/ session dir removed whole (nested agents/main/wire.jsonl).
    {
      const sid = "kimi-del-1";
      const other = "kimi-keep-1";
      const wdDir = path.join(kimiDir, "sessions", "wd-hash");
      writeFile(path.join(wdDir, sid, "agents", "main", "wire.jsonl"));
      writeFile(path.join(wdDir, other, "agents", "main", "wire.jsonl"));
      const res = deleteCliSession("kimi", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(wdDir, sid)), false);
      assert.equal(fs.existsSync(path.join(wdDir, other, "agents", "main", "wire.jsonl")), true);
      assert.equal(fs.existsSync(wdDir), true);
    }

    // Droid: <sid>.jsonl + sibling <sid>.settings.json.
    {
      const sid = "droid-del-1";
      const other = "droid-keep-1";
      const sDir = path.join(factoryDir, "sessions", "-proj");
      writeFile(path.join(sDir, `${sid}.jsonl`));
      writeFile(path.join(sDir, `${sid}.settings.json`), "{}");
      writeFile(path.join(sDir, `${other}.jsonl`));
      writeFile(path.join(sDir, `${other}.settings.json`), "{}");
      const res = deleteCliSession("droid", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(sDir, `${sid}.jsonl`)), false);
      assert.equal(fs.existsSync(path.join(sDir, `${sid}.settings.json`)), false);
      assert.equal(fs.existsSync(path.join(sDir, `${other}.jsonl`)), true);
      assert.equal(fs.existsSync(path.join(sDir, `${other}.settings.json`)), true);
    }

    // Cursor: agent-transcripts/<sid>/ dir and flat <sid>.jsonl + sibling <sid>/.
    {
      const sid = "cursor-del-nested";
      const tDir = path.join(cursorDir, "projects", "proj1", "agent-transcripts");
      writeFile(path.join(tDir, sid, `${sid}.jsonl`));
      writeFile(path.join(tDir, "cursor-keep-nested", "cursor-keep-nested.jsonl"));
      assert.equal(deleteCliSession("cursor", sid, { home, env }).cli_deleted, true);
      assert.equal(fs.existsSync(path.join(tDir, sid)), false);
      assert.equal(fs.existsSync(path.join(tDir, "cursor-keep-nested", "cursor-keep-nested.jsonl")), true);

      const flatSid = "cursor-del-flat";
      writeFile(path.join(tDir, `${flatSid}.jsonl`));
      writeFile(path.join(tDir, flatSid, "extra.jsonl"));
      assert.equal(deleteCliSession("cursor", flatSid, { home, env }).cli_deleted, true);
      assert.equal(fs.existsSync(path.join(tDir, `${flatSid}.jsonl`)), false);
      assert.equal(fs.existsSync(path.join(tDir, flatSid)), false);
      assert.equal(fs.existsSync(tDir), true);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("deleteCliSession: goose (JSONL + SQLite) and opencode (legacy dir + SQLite)", () => {
  const home = tmpDir("st-del-oc-goose-");
  try {
    // Goose legacy JSONL
    const gooseLegacyRoot = path.join(home, "goose-legacy");
    const gooseLegacyEnv = baseEnv(home, { GOOSE_DATA_DIR: gooseLegacyRoot });
    const gSid = "goose-jsonl-del";
    const gFile = path.join(gooseLegacyRoot, "sessions", `${gSid}.jsonl`);
    const gKeep = path.join(gooseLegacyRoot, "sessions", "goose-jsonl-keep.jsonl");
    writeJsonl(gFile, [{ role: "user", content: "hi" }]);
    writeJsonl(gKeep, [{ role: "user", content: "keep" }]);
    assert.equal(deleteCliSession("goose", gSid, { home, env: gooseLegacyEnv }).cli_deleted, true);
    assert.equal(fs.existsSync(gFile), false);
    assert.equal(fs.existsSync(gKeep), true);

    // OpenCode legacy storage/message/<sid> + storage/session/*/<sid>.json
    const ocLegacyRoot = path.join(home, "oc-legacy");
    const ocLegacyEnv = baseEnv(home, { OPENCODE_DATA_DIR: ocLegacyRoot });
    const ocSid = "oc-legacy-del";
    const ocOther = "oc-legacy-keep";
    const ocMsgDir = path.join(ocLegacyRoot, "storage", "message", ocSid);
    writeFileSimple(path.join(ocMsgDir, "m1.json"), "{}");
    writeFileSimple(path.join(ocLegacyRoot, "storage", "session", "proj1", `${ocSid}.json`), "{}");
    writeFileSimple(path.join(ocLegacyRoot, "storage", "message", ocOther, "m1.json"), "{}");
    writeFileSimple(path.join(ocLegacyRoot, "storage", "session", "proj1", `${ocOther}.json`), "{}");
    const ocLoc = locateCliTranscript("opencode", ocSid, { home, env: ocLegacyEnv });
    assert.ok(ocLoc && ocLoc.format === "opencode-dir");
    const ocRes = deleteCliSession("opencode", ocSid, { home, env: ocLegacyEnv });
    assert.equal(ocRes.cli_deleted, true);
    assert.equal(fs.existsSync(ocMsgDir), false);
    assert.equal(fs.existsSync(path.join(ocLegacyRoot, "storage", "session", "proj1", `${ocSid}.json`)), false);
    assert.equal(fs.existsSync(path.join(ocLegacyRoot, "storage", "message", ocOther, "m1.json")), true);
    assert.equal(fs.existsSync(path.join(ocLegacyRoot, "storage", "session", "proj1", `${ocOther}.json`)), true);

    // SQLite backends when node:sqlite is available
    let DatabaseSyncCtor: (new (p: string) => any) | undefined;
    try {
      DatabaseSyncCtor = (requireBuiltin("node:sqlite") as { DatabaseSync?: new (p: string) => any }).DatabaseSync;
    } catch {
      DatabaseSyncCtor = undefined;
    }
    if (DatabaseSyncCtor) {
      // OpenCode SQLite: part (message_id link), message, session
      const ocSqlRoot = path.join(home, "oc-sql");
      const ocDbPath = path.join(ocSqlRoot, "opencode.db");
      fs.mkdirSync(ocSqlRoot, { recursive: true });
      const ocDb = new DatabaseSyncCtor(ocDbPath);
      ocDb.exec("CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT); CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);");
      const insSession = ocDb.prepare("INSERT INTO session (id, title) VALUES (?, ?)");
      insSession.run("sql-oc-del", "target");
      insSession.run("sql-oc-keep", "keep");
      const insMsg = ocDb.prepare("INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)");
      insMsg.run("m-del-1", "sql-oc-del", "{}");
      insMsg.run("m-keep-1", "sql-oc-keep", "{}");
      const insPart = ocDb.prepare("INSERT INTO part (id, message_id, data) VALUES (?, ?, ?)");
      insPart.run("p-del-1", "m-del-1", "{}");
      insPart.run("p-keep-1", "m-keep-1", "{}");
      ocDb.close();

      const ocSqlEnv = baseEnv(home, { OPENCODE_DATA_DIR: ocSqlRoot });
      const ocSqlLoc = locateCliTranscript("opencode", "sql-oc-del", { home, env: ocSqlEnv });
      assert.ok(ocSqlLoc && ocSqlLoc.format === "sqlite");
      assert.equal(ocSqlLoc!.capabilities.delete, true);
      const ocSqlRes = deleteCliSession("opencode", "sql-oc-del", { home, env: ocSqlEnv });
      assert.equal(ocSqlRes.cli_deleted, true);
      assert.ok(fs.existsSync(ocDbPath), "sqlite db file itself remains");
      const ocCheck = new DatabaseSyncCtor(ocDbPath);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM session WHERE id = ?").get("sql-oc-del").c, 0);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM message WHERE session_id = ?").get("sql-oc-del").c, 0);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM part WHERE message_id = ?").get("m-del-1").c, 0);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM session WHERE id = ?").get("sql-oc-keep").c, 1);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM message WHERE session_id = ?").get("sql-oc-keep").c, 1);
      assert.equal(ocCheck.prepare("SELECT COUNT(*) AS c FROM part WHERE message_id = ?").get("m-keep-1").c, 1);
      ocCheck.close();

      // Goose SQLite: messages.session_id and sessions.id
      const gooseSqlRoot = path.join(home, "goose-sql");
      const gooseDbPath = path.join(gooseSqlRoot, "sessions", "sessions.db");
      fs.mkdirSync(path.dirname(gooseDbPath), { recursive: true });
      const gDb = new DatabaseSyncCtor(gooseDbPath);
      gDb.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT);");
      gDb.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("sql-goose-del", "target");
      gDb.prepare("INSERT INTO sessions (id, name) VALUES (?, ?)").run("sql-goose-keep", "keep");
      gDb.prepare("INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)").run("sql-goose-del", "user", "bye");
      gDb.prepare("INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)").run("sql-goose-keep", "user", "keep");
      gDb.close();

      const gooseSqlEnv = baseEnv(home, { GOOSE_DATA_DIR: gooseSqlRoot });
      const gSqlLoc = locateCliTranscript("goose", "sql-goose-del", { home, env: gooseSqlEnv });
      assert.ok(gSqlLoc && gSqlLoc.format === "sqlite");
      assert.equal(gSqlLoc!.capabilities.delete, true);
      const gSqlRes = deleteCliSession("goose", "sql-goose-del", { home, env: gooseSqlEnv });
      assert.equal(gSqlRes.cli_deleted, true);
      const gCheck = new DatabaseSyncCtor(gooseDbPath);
      assert.equal(gCheck.prepare("SELECT COUNT(*) AS c FROM sessions WHERE id = ?").get("sql-goose-del").c, 0);
      assert.equal(gCheck.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get("sql-goose-del").c, 0);
      assert.equal(gCheck.prepare("SELECT COUNT(*) AS c FROM sessions WHERE id = ?").get("sql-goose-keep").c, 1);
      assert.equal(gCheck.prepare("SELECT COUNT(*) AS c FROM messages WHERE session_id = ?").get("sql-goose-keep").c, 1);
      gCheck.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function writeFileSimple(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

test("JobManager.deleteJobs: skips active jobs, drops unreferenced SessionStore entries, persists removals", () => {
  const home = tmpDir("st-del-jobs-");
  try {
    const dataDir = path.join(home, "data");
    const historyStore = new HistoryStore({ path: path.join(dataDir, "history.json"), debounceMs: 0 });
    const env = baseEnv(home, { HARNESSES_DATA_DIR: dataDir });
    const manager = new JobManager({ env, history: historyStore, isHistoryEnabled: () => true });
    manager.attachHistory(historyStore, () => true);

    const mk = (status: Job["status"], sid: string | null) => {
      const j = manager.createJob({ prompt: "p", label: null, backend: "claude", model: "m", reasoning_effort: null, workdir: home });
      j.session_id = sid;
      j.status = status;
      if (status === "done" || status === "error" || status === "cancelled") {
        j.finished_at_ms = Date.now();
        j.resolveDone();
      }
      return j;
    };
    const sharedSid = "shared-sess";
    const terminalA = mk("done", sharedSid);
    const terminalB = mk("error", sharedSid);
    const stillRunning = mk("running", sharedSid);
    const queued = mk("queued", "queued-sess");
    manager.sessions.set(sharedSid, { backend: "claude", model: "m" });
    manager.sessions.set("queued-sess", { backend: "claude", model: "m" });
    manager.persistHistorySoon();
    manager.flushHistory();
    assert.equal(fs.existsSync(path.join(dataDir, "history.json")), true);

    const removed = manager.deleteJobs([terminalA.job_id, terminalB.job_id, stillRunning.job_id, queued.job_id, "nonexistent"]);
    assert.deepEqual(removed.sort(), [terminalA.job_id, terminalB.job_id].sort());
    assert.equal(manager.jobs.has(terminalA.job_id), false);
    assert.equal(manager.jobs.has(stillRunning.job_id), true, "running job skipped");
    assert.equal(manager.jobs.has(queued.job_id), true, "queued job skipped");
    assert.equal(manager.sessions.get(sharedSid)?.backend, "claude", "session record kept while running job still references it");

    manager.jobs.get(stillRunning.job_id)!.status = "cancelled";
    manager.jobs.get(stillRunning.job_id)!.finished_at_ms = Date.now();
    manager.jobs.get(queued.job_id)!.status = "cancelled";
    manager.jobs.get(queued.job_id)!.finished_at_ms = Date.now();
    const removed2 = manager.deleteJobs([stillRunning.job_id, queued.job_id]);
    assert.deepEqual(removed2.sort(), [queued.job_id, stillRunning.job_id].sort());
    assert.equal(manager.sessions.get(sharedSid), undefined);
    assert.equal(manager.sessions.get("queued-sess"), undefined);
    manager.flushHistory();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("DeleteSession / app_delete_session RPC removes native CLI files, jobs, history.json, live signals, and SessionStore", async () => {
  const home = tmpDir("st-server-del-");
  let server: OrchestratorServer | undefined;
  let server2: OrchestratorServer | undefined;
  try {
    const configPath = path.join(home, "config.json");
    const dataDir = path.join(home, "data");
    const liveDir = path.join(dataDir, "live");
    const historyPath = path.join(dataDir, "history.json");
    const claudeDir = path.join(home, ".claude");
    const env = baseEnv(home, { CLAUDE_CONFIG_DIR: claudeDir, HARNESSES_DATA_DIR: dataDir });
    const config = defaultUserConfig(env);
    config.persistHistory = true;
    config.harnesses.claude!.env = { CLAUDE_CONFIG_DIR: claudeDir };
    saveUserConfig(config, { configPath, env });
    const configStore = new ConfigStore({ configPath, dataDir, env });
    const historyStore = new HistoryStore({ path: historyPath, debounceMs: 0 });
    server = new OrchestratorServer({ env, configStore, historyStore, liveDir });

    assert.deepEqual(getToolDefinition("DeleteSession")?.annotations && {
      destructive: getToolDefinition("DeleteSession")!.annotations!.destructiveHint,
      openWorld: getToolDefinition("DeleteSession")!.annotations!.openWorldHint,
    }, { destructive: true, openWorld: false });
    assert.equal(getToolDefinition("app_delete_session")?._meta?.ui && ((getToolDefinition("app_delete_session")!._meta!.ui) as Record<string, unknown>).visibility[0], "app");

    const sid = "claude-del-rpc-sid";
    const fixture = claudeFixture(home, sid, false);
    const projectDir = path.dirname(fixture.file);
    const sessionSubdir = path.join(projectDir, sid);
    writeFileSimple(path.join(sessionSubdir, "subagents", "a.jsonl"), "{}");
    const keepSid = "claude-keep-rpc-sid";
    const keepFixture = claudeFixture(home, keepSid, false);

    const job1 = makeTerminalJob(server, "claude", sid, fixture.cwd, "done");
    const job2 = makeTerminalJob(server, "claude", sid, fixture.cwd, "error");
    job1.harness_id = "claude";
    job2.harness_id = "claude";
    server.manager.sessions.set(sid, { backend: "claude", model: "claude-model", harness_id: "claude" });
    fs.mkdirSync(liveDir, { recursive: true });
    const live1 = path.join(liveDir, `${job1.job_id}.json`);
    const live2 = path.join(liveDir, `${job2.job_id}.json`);
    fs.writeFileSync(live1, JSON.stringify({ job_id: job1.job_id }));
    fs.writeFileSync(live2, JSON.stringify({ job_id: job2.job_id }));

    // Seed a warm session pool entry to verify pool eviction on delete.
    let poolClosed = 0;
    await server.manager.sessionPool.checkin("claude", sid, {
      sessionId: sid,
      isAlive: () => true,
      close: async () => { poolClosed += 1; },
      child: { on: () => {} },
    } as any);
    assert.equal(server.manager.sessionPool.size, 1);

    server.manager.persistHistorySoon();
    server.manager.flushHistory();
    const beforeRaw = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { jobs: Array<{ job_id: string }> };
    assert.ok(beforeRaw.jobs.some((j) => j.job_id === job1.job_id));

    // Active session refusal (running job sharing session_id).
    const running = server.manager.createJob({ prompt: "active", label: null, backend: "claude", harness_id: "claude", model: "m", reasoning_effort: null, workdir: fixture.cwd });
    running.session_id = sid;
    running.status = "running";
    const refused = await rpcCall(server, 1, "DeleteSession", { job_id: job1.job_id });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, /active job/);
    assert.ok(fs.existsSync(fixture.file));
    assert.ok(server.manager.jobs.has(job1.job_id));

    // Target running job itself also refused (session_id null case covered below).
    const refusedSelf = await rpcCall(server, 2, "app_delete_session", { job_id: running.job_id });
    assert.equal(refusedSelf.isError, true);
    running.status = "done";
    running.finished_at_ms = Date.now();

    // Model-visible DeleteSession deletes all terminal jobs for session + native storage.
    const del = await rpcCall(server, 3, "DeleteSession", { job_id: job1.job_id });
    assert.equal(del.isError, undefined, del.content[0]?.text);
    assert.equal(del.structuredContent!.ok, true);
    assert.equal(del.structuredContent!.cli_deleted, true);
    assert.equal(del.structuredContent!.session_id, sid);
    const removedIds = del.structuredContent!.removed_job_ids as string[];
    assert.ok(removedIds.includes(job1.job_id) && removedIds.includes(job2.job_id) && removedIds.includes(running.job_id));
    assert.equal(fs.existsSync(fixture.file), false);
    assert.equal(fs.existsSync(sessionSubdir), false);
    assert.equal(fs.existsSync(keepFixture.file), true, "sibling native session untouched");
    for (const id of removedIds) assert.equal(server.manager.jobs.has(id), false);
    assert.equal(server.manager.sessions.get(sid), undefined);
    assert.equal(fs.existsSync(live1), false);
    assert.equal(fs.existsSync(live2), false);
    assert.equal(server.manager.sessionPool.size, 0);
    assert.equal(poolClosed, 1);

    const afterRaw = JSON.parse(fs.readFileSync(historyPath, "utf8")) as { jobs: Array<{ job_id: string }> };
    for (const id of removedIds) {
      assert.equal(afterRaw.jobs.some((j) => j.job_id === id), false, `${id} dropped from history.json`);
    }
    assert.ok(afterRaw.jobs.length === 0 || afterRaw.jobs.every((j) => !removedIds.includes(j.job_id)));

    // Fresh server reload does not resurrect deleted jobs from history.json.
    server2 = new OrchestratorServer({
      env,
      configStore: new ConfigStore({ configPath, dataDir, env }),
      historyStore: new HistoryStore({ path: historyPath, debounceMs: 0 }),
      liveDir,
    });
    for (const id of removedIds) {
      assert.equal(server2.manager.jobs.has(id), false, `fresh server must not restore ${id}`);
    }
    server2.shutdown();
    server2 = undefined;

    // job_id with session_id: null removes plugin job/history/live without native deletion.
    const noSidJob = makeTerminalJob(server, "claude", "temp", fixture.cwd, "done");
    noSidJob.session_id = null;
    server.manager.persistHistorySoon();
    server.manager.flushHistory();
    assert.ok((JSON.parse(fs.readFileSync(historyPath, "utf8")) as { jobs: Array<{ job_id: string }> }).jobs.some((j) => j.job_id === noSidJob.job_id));
    const noSidLive = path.join(liveDir, `${noSidJob.job_id}.json`);
    fs.writeFileSync(noSidLive, "{}");
    const nullDel = await rpcCall(server, 4, "app_delete_session", { job_id: noSidJob.job_id });
    assert.equal(nullDel.isError, undefined, nullDel.content[0]?.text);
    assert.equal(nullDel.structuredContent!.session_id, null);
    assert.equal(nullDel.structuredContent!.cli_deleted, false);
    assert.deepEqual(nullDel.structuredContent!.removed_job_ids, [noSidJob.job_id]);
    assert.equal(server.manager.jobs.has(noSidJob.job_id), false);
    assert.equal(fs.existsSync(noSidLive), false);
    assert.equal((JSON.parse(fs.readFileSync(historyPath, "utf8")) as { jobs: Array<{ job_id: string }> }).jobs.some((j) => j.job_id === noSidJob.job_id), false);

    // delete_cli_files: false keeps native file on disk while removing plugin tracking.
    const keepNativeSid = "claude-plugin-only-del";
    const keepNativeFx = claudeFixture(home, keepNativeSid, false);
    const pluginOnlyJob = makeTerminalJob(server, "claude", keepNativeSid, keepNativeFx.cwd, "done");
    server.manager.persistHistorySoon();
    server.manager.flushHistory();
    const pluginOnly = await rpcCall(server, 5, "app_delete_session", {
      job_id: pluginOnlyJob.job_id,
      delete_cli_files: false,
    });
    assert.equal(pluginOnly.isError, undefined, pluginOnly.content[0]?.text);
    assert.equal(pluginOnly.structuredContent!.cli_deleted, false);
    assert.ok(fs.existsSync(keepNativeFx.file), "native file preserved with delete_cli_files=false");
    assert.equal(server.manager.jobs.has(pluginOnlyJob.job_id), false);
    assert.equal(server.manager.sessions.get(keepNativeSid), undefined);
  } finally {
    server2?.shutdown();
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
