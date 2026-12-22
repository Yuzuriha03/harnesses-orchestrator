import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import {
  forkCliSession,
  getBackendTranscriptCapabilities,
  invalidateTranscriptCache,
  locateCliTranscript,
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
    assert.deepEqual(loc!.capabilities, { read: true, rewind: true, fork: true });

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
      assert.deepEqual(getBackendTranscriptCapabilities(backend), { read: false, rewind: false, fork: false });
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
    assert.deepEqual(loc!.capabilities, { read: true, rewind: true, fork: true });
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
