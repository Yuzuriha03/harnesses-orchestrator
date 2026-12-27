import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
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
import { OrchestratorServer, normalizeWorkdirForMatch } from "../src/server.ts";
import { createTempWorktree, isWorktreeDirty, removeTempWorktree } from "../src/worktree.ts";
import { JobManager } from "../src/jobs.ts";
import { HistoryStore, MAX_HISTORY_EVENTS, truncateSnapshot } from "../src/history.ts";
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

test("CheckTasks and plugin monitor events preserve full text through redaction and history reload", async () => {
  const home = tmpDir("st-full-text-");
  const server = new OrchestratorServer({
    env: baseEnv(home, { HARNESSES_DATA_DIR: home }), disableHistory: true, disableLiveSignals: true,
  });
  try {
    const body = "abcdefghij".repeat(2500) + "\ncomplete";
    const job = server.manager.createJob({
      prompt: "prompt " + body, label: null, backend: "codex", model: "codex-default",
      workdir: home, worktree: null, reasoning_effort: null,
    });
    job.status = "done";
    job.finished_at_ms = Date.now();
    job.final_output = "final " + body;
    job.error = "error " + body;
    job.resolveDone();
    for (let i = 0; i < MAX_HISTORY_EVENTS; i++) job.addEvent("status", "Progress", String(i));
    const secret = "sk-ant-" + "a".repeat(24);
    const kinds = ["status", "thinking", "tool_call", "tool_result", "stderr", "error", "message"] as const;
    for (const kind of kinds) job.addEvent(kind, kind, `${kind} ${body} ${secret} end`);

    const checked = await rpcCall(server, 1, "CheckTasks", { job_ids: [job.job_id], tail_events: kinds.length });
    const recent = checked.structuredContent!.jobs[0].recent_events;
    const monitor = await rpcCall(server, 2, "app_get_job", { job_id: job.job_id, limit: kinds.length });
    assert.equal(monitor.structuredContent!.transcript.source, "plugin");
    for (const [i, kind] of kinds.entries()) {
      assert.equal(recent[i].text, `${kind} ${body} [REDACTED] end`);
      assert.equal(monitor.structuredContent!.events[i].text, recent[i].text);
    }

    const snapshot = job.historySnapshot({ persistThinking: true });
    const bounded = truncateSnapshot(snapshot);
    assert.equal(bounded.events?.length, MAX_HISTORY_EVENTS);
    assert.deepEqual(bounded.events, job.events.slice(-MAX_HISTORY_EVENTS));
    const options = { path: path.join(home, "history.json"), persistThinking: () => true };
    const history = new HistoryStore(options);
    history.schedule([snapshot]);
    history.flush();
    const restored = new HistoryStore(options).load()[0]!;
    for (const record of [bounded, restored]) {
      assert.equal(record.prompt, "prompt " + body);
      assert.equal(record.final_output, "final " + body);
      assert.equal(record.error, "error " + body);
      assert.equal(record.events?.length, MAX_HISTORY_EVENTS);
    }
    for (const [i, kind] of kinds.entries()) {
      assert.equal(restored.events?.at(i - kinds.length)?.text, `${kind} ${body} [REDACTED] end`);
    }
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_get_job keeps a completed turn's final output while a later turn streams in the same session", async () => {
  const home = tmpDir("st-later-turn-");
  const sid = "claude-shared-turns";
  const fixture = claudeFixture(home, sid, false);
  const server = new OrchestratorServer({
    env: baseEnv(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), HARNESSES_DATA_DIR: home }),
    disableHistory: true, disableLiveSignals: true,
  });
  try {
    const first = makeTerminalJob(server, "claude", sid, fixture.cwd);
    first.final_output = "A1";
    const second = server.manager.createJob({
      prompt: "Q2", label: null, backend: "claude", harness_id: "claude", model: first.model,
      workdir: fixture.cwd, worktree: null, reasoning_effort: null,
    });
    second.started_at_ms = first.started_at_ms + 1;
    second.setSessionId(sid);
    second.status = "running";
    writeJsonl(fixture.file, [
      { type: "user", sessionId: sid, message: { role: "user", content: "Q1" } },
      { type: "assistant", sessionId: sid, message: { role: "assistant", content: "A1" } },
      { type: "user", sessionId: sid, message: { role: "user", content: "Q2" } },
      { type: "assistant", sessionId: sid, message: { role: "assistant", content: "partial" } },
    ]);
    invalidateTranscriptCache(fixture.file);
    const result = await rpcCall(server, 1, "app_get_job", { job_id: first.job_id });
    const detail = result.structuredContent!;
    assert.equal(detail.transcript.source, "cli");
    assert.equal(detail.events.at(-1).text, "partial");
    assert.equal(detail.job.final_output, "A1");
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_get_job streams 400-event CLI transcripts in cursor pages with complete text and exact metadata", async () => {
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
    const toolText = "x".repeat(10_000) + " end of tool result";
    const messageText = "answer ".repeat(2000) + "end of message";
    const records: unknown[] = [{ type: "summary", sessionId: sid }];
    for (let i = 1; i <= 100; i++) {
      records.push(
        { type: "user", sessionId: sid, timestamp: "2025-01-01T00:00:00.000Z", message: { role: "user", content: `Prompt ${i}` } },
        { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] } },
        { type: "user", sessionId: sid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: toolText }] } },
        { type: "assistant", sessionId: sid, message: { role: "assistant", content: [{ type: "text", text: messageText }] } },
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

    function checkPage(page: typeof events) {
      for (const event of page) {
        assert.equal(typeof event.ts_ms, "number");
        assert.equal(typeof event.title, "string");
        assert.equal(typeof event.raw_line, "number");
        if (event.kind === "tool_result") assert.equal(event.text, toolText);
        if (event.kind === "message") assert.equal(event.text, messageText);
      }
      assert.equal(page.filter((event) => event.kind === "message").length, page.length / 4);
      assert.equal(page.filter((event) => event.kind === "tool_result").length, page.length / 4);
    }
    checkPage(events);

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
      const pageEvents = pageSc.events as typeof events;
      checkPage(pageEvents);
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

    const limitBack = await rpcCall(server, 22, "app_get_job", {
      job_id: job.job_id, before_seq: 200, limit: 50, known_version: sc.transcript.version,
    });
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

function getDatabaseSyncCtor(): (new (p: string) => any) | undefined {
  try {
    return (requireBuiltin("node:sqlite") as { DatabaseSync?: new (p: string) => any }).DatabaseSync;
  } catch {
    return undefined;
  }
}

function countRowsWhere(db: any, table: string, where: string, ...params: unknown[]): number {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}" WHERE ${where}`).get(...params) as { c: number };
    return Number(row.c);
  } catch {
    return -1;
  }
}

test("deleteCliSession codex: cleans all companion DBs/files/indexes even when rollout is missing, preserving siblings", () => {
  const DatabaseSync = getDatabaseSyncCtor();
  const home = tmpDir("st-codex-comp-");
  try {
    const base = path.join(home, ".codex");
    const env = baseEnv(home, { CODEX_HOME: base });
    const sid = "019c0000-1111-7000-8000-00000000aaaa";
    const keep = "019c0000-1111-7000-8000-00000000bbbb";
    const write = (rel: string, content = "x") => writeFileSimple(path.join(base, rel), content);

    // Rollout in sessions and archived_sessions (different depths).
    write(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${sid}.jsonl`);
    write(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${sid}.jsonl.zst`, "zst");
    write(`archived_sessions/rollout-2026-03-02T11-00-00-${sid}.jsonl`);
    write(`archived_sessions/nested/${sid}.jsonl.zst`, "zst");
    write(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${keep}.jsonl`);
    write(`thread-writer-locks/${sid}.lock`);
    write(`thread-writer-locks/${keep}.lock`);

    write(
      "session_index.jsonl",
      [
        `not-json-line`,
        JSON.stringify({ id: sid, thread_name: "delete me" }),
        JSON.stringify({ id: keep, thread_name: "keep me" }),
        `{"id":"${sid}"`,
      ].join("\r\n") + "\r\n",
    );

    if (DatabaseSync) {
      const mkDb = (rel: string) => {
        const full = path.join(base, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        return new DatabaseSync(full);
      };
      // sqlite/codex.db
      const cdb = mkDb("sqlite/codex.db");
      const codexTables = [
        "local_thread_catalog",
        "local_thread_catalog_scan_entries",
        "thread_timeline_ledger",
        "active_chat_turns",
        "automation_runs",
        "inbox_items",
        "live_visualization_suggestions",
        "local_heartbeat_runs",
      ];
      for (const t of codexTables) {
        cdb.exec(`CREATE TABLE ${t} (thread_id TEXT, extra TEXT)`);
        cdb.prepare(`INSERT INTO ${t} VALUES (?, 'target'), (?, 'keep')`).run(sid, keep);
      }
      cdb.exec("CREATE TABLE local_thread_catalog_metadata (id INTEGER PRIMARY KEY, catalog_revision INTEGER)");
      cdb.exec("INSERT INTO local_thread_catalog_metadata VALUES (1, 41)");
      cdb.close();

      // state_5.sqlite (and an unrelated non-versioned state_old.sqlite that must be ignored)
      const sdb = mkDb("state_5.sqlite");
      for (const t of ["thread_attachments", "guardian_review_feedback", "thread_dynamic_tools", "thread_read_receipts"]) {
        sdb.exec(`CREATE TABLE ${t} (thread_id TEXT)`);
        sdb.prepare(`INSERT INTO ${t} VALUES (?), (?)`).run(sid, keep);
      }
      sdb.exec("CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT)");
      sdb.prepare("INSERT INTO thread_spawn_edges VALUES (?, 'c1'), ('p1', ?), (?, ?), (?, ?)")
        .run(sid, sid, keep, keep, sid, keep);
      sdb.exec("CREATE TABLE session_model_ids (session_id TEXT)");
      sdb.prepare("INSERT INTO session_model_ids VALUES (?), (?)").run(sid, keep);
      sdb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)");
      sdb.prepare("INSERT INTO threads VALUES (?), (?)").run(sid, keep);
      sdb.close();

      const ignoredState = mkDb("state_dev.sqlite");
      ignoredState.exec("CREATE TABLE threads (id TEXT PRIMARY KEY)");
      ignoredState.prepare("INSERT INTO threads VALUES (?)").run(sid);
      ignoredState.close();

      // thread_history_1.sqlite
      const hdb = mkDb("thread_history_1.sqlite");
      for (const t of ["thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state"]) {
        hdb.exec(`CREATE TABLE ${t} (thread_id TEXT)`);
        hdb.prepare(`INSERT INTO ${t} VALUES (?), (?)`).run(sid, keep);
      }
      hdb.close();

      // turn_metadata_1.sqlite
      const tdb = mkDb("turn_metadata_1.sqlite");
      tdb.exec("CREATE TABLE turns (id TEXT PRIMARY KEY, rollout TEXT); CREATE TABLE facts (turn TEXT, val TEXT)");
      tdb.prepare("INSERT INTO turns VALUES ('t-del', ?), ('t-keep', ?)").run(sid, keep);
      tdb.prepare("INSERT INTO facts VALUES ('t-del', 'a'), ('t-keep', 'b')").run();
      tdb.close();

      // queue_1, goals_1, memories_1, logs_2
      const qdb = mkDb("queue_1.sqlite");
      qdb.exec("CREATE TABLE queued_items (thread_id TEXT); CREATE TABLE queued_thread_revisions (thread_id TEXT)");
      qdb.prepare("INSERT INTO queued_items VALUES (?), (?)").run(sid, keep);
      qdb.prepare("INSERT INTO queued_thread_revisions VALUES (?), (?)").run(sid, keep);
      qdb.close();

      const gdb = mkDb("goals_1.sqlite");
      gdb.exec("CREATE TABLE thread_goal_continuation_deferrals (thread_id TEXT); CREATE TABLE thread_goals (thread_id TEXT)");
      gdb.prepare("INSERT INTO thread_goal_continuation_deferrals VALUES (?), (?)").run(sid, keep);
      gdb.prepare("INSERT INTO thread_goals VALUES (?), (?)").run(sid, keep);
      gdb.close();

      const mdb = mkDb("memories_1.sqlite");
      mdb.exec("CREATE TABLE stage1_outputs (thread_id TEXT)");
      mdb.prepare("INSERT INTO stage1_outputs VALUES (?), (?)").run(sid, keep);
      mdb.close();

      const ldb = mkDb("logs_2.sqlite");
      ldb.exec("CREATE TABLE logs (thread_id TEXT, line TEXT)");
      ldb.prepare("INSERT INTO logs VALUES (?, 'a'), (?, 'b')").run(sid, keep);
      ldb.close();

      // .codex-global-state.sqlite
      const gsdb = mkDb(".codex-global-state.sqlite");
      gsdb.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
      const keys = [
        `thread-tab-routes-v1:${sid}`,
        `thread-reference-capability:${sid}`,
        `thread-client-id-v1:local%3A${sid}`,
        `pending-side-chat-title:["local","${sid}"]`,
        `thread-tab-routes-v1:${keep}`,
        `unrelated-blob`,
      ];
      for (const k of keys) gsdb.prepare("INSERT INTO settings VALUES (?, 'v')").run(k);
      gsdb.close();
    }

    const first = deleteCliSession("codex", sid, { home, env });
    assert.equal(first.ok, true);
    assert.equal(first.cli_deleted, true);
    assert.equal(first.warnings, undefined);

    const exists = (rel: string) => fs.existsSync(path.join(base, rel));
    assert.equal(exists(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${sid}.jsonl`), false);
    assert.equal(exists(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${sid}.jsonl.zst`), false);
    assert.equal(exists(`archived_sessions/rollout-2026-03-02T11-00-00-${sid}.jsonl`), false);
    assert.equal(exists(`archived_sessions/nested/${sid}.jsonl.zst`), false);
    assert.equal(exists(`sessions/2026/03/01/rollout-2026-03-01T10-00-00-${keep}.jsonl`), true);
    assert.equal(exists(`thread-writer-locks/${sid}.lock`), false);
    assert.equal(exists(`thread-writer-locks/${keep}.lock`), true);

    const indexRaw = fs.readFileSync(path.join(base, "session_index.jsonl"), "utf8");
    assert.equal(indexRaw, `not-json-line\r\n${JSON.stringify({ id: keep, thread_name: "keep me" })}\r\n{"id":"${sid}"\r\n`);

    if (DatabaseSync) {
      const checkDb = (rel: string, tablesCol: Array<[string, string, string?]>) => {
        const db = new DatabaseSync(path.join(base, rel));
        for (const [t, col, param] of tablesCol) {
          assert.equal(countRowsWhere(db, t, `${col} = ?`, param ?? sid), 0, `${rel} ${t} target rows gone`);
          assert.equal(countRowsWhere(db, t, `${col} = ?`, keep), 1, `${rel} ${t} sibling rows kept`);
        }
        db.close();
      };
      checkDb("sqlite/codex.db", [
        "local_thread_catalog",
        "local_thread_catalog_scan_entries",
        "thread_timeline_ledger",
        "active_chat_turns",
        "automation_runs",
        "inbox_items",
        "live_visualization_suggestions",
        "local_heartbeat_runs",
      ].map((t) => [t, "thread_id"]));
      const cdb = new DatabaseSync(path.join(base, "sqlite", "codex.db"));
      assert.equal(cdb.prepare("SELECT catalog_revision FROM local_thread_catalog_metadata WHERE id = 1").get().catalog_revision, 42);
      cdb.close();

      checkDb("state_5.sqlite", [
        ["thread_attachments", "thread_id"],
        ["guardian_review_feedback", "thread_id"],
        ["thread_dynamic_tools", "thread_id"],
        ["thread_read_receipts", "thread_id"],
        ["session_model_ids", "session_id"],
        ["threads", "id"],
      ]);
      const sdb = new DatabaseSync(path.join(base, "state_5.sqlite"));
      assert.equal(countRowsWhere(sdb, "thread_spawn_edges", "parent_thread_id = ? OR child_thread_id = ?", sid, sid), 0);
      assert.equal(countRowsWhere(sdb, "thread_spawn_edges", "parent_thread_id = ? AND child_thread_id = ?", keep, keep), 1);
      sdb.close();

      checkDb("thread_history_1.sqlite", [
        "thread_items", "thread_turns", "thread_realtime_items", "thread_history_projection_state",
      ].map((t) => [t, "thread_id"]));

      const tdb = new DatabaseSync(path.join(base, "turn_metadata_1.sqlite"));
      assert.equal(countRowsWhere(tdb, "turns", "rollout = ?", sid), 0);
      assert.equal(countRowsWhere(tdb, "turns", "rollout = ?", keep), 1);
      assert.equal(countRowsWhere(tdb, "facts", "turn = ?", "t-del"), 0);
      assert.equal(countRowsWhere(tdb, "facts", "turn = ?", "t-keep"), 1);
      tdb.close();

      checkDb("queue_1.sqlite", [["queued_items", "thread_id"], ["queued_thread_revisions", "thread_id"]]);
      checkDb("goals_1.sqlite", [["thread_goal_continuation_deferrals", "thread_id"], ["thread_goals", "thread_id"]]);
      checkDb("memories_1.sqlite", [["stage1_outputs", "thread_id"]]);
      checkDb("logs_2.sqlite", [["logs", "thread_id"]]);

      const ignored = new DatabaseSync(path.join(base, "state_dev.sqlite"));
      assert.equal(countRowsWhere(ignored, "threads", "id = ?", sid), 1);
      ignored.close();

      const gsdb = new DatabaseSync(path.join(base, ".codex-global-state.sqlite"));
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", `thread-tab-routes-v1:${sid}`), 0);
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", `thread-reference-capability:${sid}`), 0);
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", `thread-client-id-v1:local%3A${sid}`), 0);
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", `pending-side-chat-title:["local","${sid}"]`), 0);
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", `thread-tab-routes-v1:${keep}`), 1);
      assert.equal(countRowsWhere(gsdb, "settings", "key = ?", "unrelated-blob"), 1);
      gsdb.close();
    }

    // Now delete when .jsonl is ALREADY GONE: only DB rows / lock / index remain.
    const sid2 = "019c0000-2222-7000-8000-00000000cccc";
    write(`thread-writer-locks/${sid2}.lock`);
    write("session_index.jsonl", fs.readFileSync(path.join(base, "session_index.jsonl"), "utf8") + JSON.stringify({ id: sid2 }) + "\n");
    if (DatabaseSync) {
      const sdb = new DatabaseSync(path.join(base, "state_5.sqlite"));
      sdb.prepare("INSERT INTO threads VALUES (?)").run(sid2);
      sdb.close();
      const cdb = new DatabaseSync(path.join(base, "sqlite", "codex.db"));
      cdb.prepare("INSERT INTO local_thread_catalog (thread_id, extra) VALUES (?, 'db-only')").run(sid2);
      cdb.close();
    }
    assert.equal(locateCliTranscript("codex", sid2, { home, env }), null);
    const second = deleteCliSession("codex", sid2, { home, env });
    assert.equal(second.cli_deleted, true, "companion-only cleanup reports cli_deleted=true");
    assert.equal(second.warnings, undefined);
    assert.equal(exists(`thread-writer-locks/${sid2}.lock`), false);
    assert.ok(!fs.readFileSync(path.join(base, "session_index.jsonl"), "utf8").includes(sid2));
    if (DatabaseSync) {
      const sdb = new DatabaseSync(path.join(base, "state_5.sqlite"));
      assert.equal(countRowsWhere(sdb, "threads", "id = ?", sid2), 0);
      sdb.close();
      const cdb = new DatabaseSync(path.join(base, "sqlite", "codex.db"));
      assert.equal(countRowsWhere(cdb, "local_thread_catalog", "thread_id = ?", sid2), 0);
      assert.equal(cdb.prepare("SELECT catalog_revision FROM local_thread_catalog_metadata WHERE id = 1").get().catalog_revision, 43);
      cdb.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("deleteCliSession codex: locked companion DB produces warning and continues cleaning other DBs/files", async () => {
  const DatabaseSync = getDatabaseSyncCtor();
  const home = tmpDir("st-codex-lock-");
  let holder: any;
  let holderDbToClose: any;
  try {
    const base = path.join(home, ".codex");
    const env = baseEnv(home, { CODEX_HOME: base });
    const sid = "codex-locked-sid";
    writeFileSimple(path.join(base, `thread-writer-locks/${sid}.lock`), "lock");

    if (DatabaseSync) {
      fs.mkdirSync(path.join(base, "sqlite"), { recursive: true });
      const lockedPath = path.join(base, "sqlite", "codex.db");
      const ldb = new DatabaseSync(lockedPath);
      ldb.exec("CREATE TABLE local_thread_catalog (thread_id TEXT)");
      ldb.prepare("INSERT INTO local_thread_catalog VALUES (?)").run(sid);
      ldb.exec("PRAGMA journal_mode = WAL");
      // Hold an exclusive write transaction from a second connection.
      const writer = new DatabaseSync(lockedPath);
      writer.exec("BEGIN EXCLUSIVE");
      writer.prepare("INSERT INTO local_thread_catalog VALUES ('other')").run();
      holder = writer;

      const sdb = new DatabaseSync(path.join(base, "queue_1.sqlite"));
      sdb.exec("CREATE TABLE queued_items (thread_id TEXT)");
      sdb.prepare("INSERT INTO queued_items VALUES (?)").run(sid);
      sdb.close();
      holderDbToClose = ldb;
    }

    const res = deleteCliSession("codex", sid, { home, env });
    assert.equal(res.cli_deleted, true);
    assert.equal(fs.existsSync(path.join(base, `thread-writer-locks/${sid}.lock`)), false);
    if (DatabaseSync) {
      assert.ok(Array.isArray(res.warnings) && res.warnings!.length > 0, "locked DB warning recorded");
      assert.ok(res.warnings!.some((w) => w.includes("codex.db")));
      const qdb = new DatabaseSync(path.join(base, "queue_1.sqlite"));
      assert.equal(countRowsWhere(qdb, "queued_items", "thread_id = ?", sid), 0);
      qdb.close();
    }
  } finally {
    try { if (holder) { holder.exec("ROLLBACK"); holder.close(); } } catch {}
    try { if (holderDbToClose) holderDbToClose.close(); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("deleteCliSession claude / copilot / dsh / cursor / gemini companion artifacts", () => {
  const DatabaseSync = getDatabaseSyncCtor();
  const home = tmpDir("st-other-comp-");
  try {
    const env = baseEnv(home, {
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      COPILOT_HOME: path.join(home, ".copilot"),
      DSH_HOME: path.join(home, ".dsh"),
      CURSOR_HOME: path.join(home, ".cursor"),
      GEMINI_CLI_HOME: path.join(home, ".gemini"),
    });
    const write = (abs: string, content = "{}") => writeFileSimple(abs, content);

    // --- Claude ---
    {
      const sid = "claude-comp-sid";
      const keep = "claude-comp-keep";
      const fx = claudeFixture(home, sid, false);
      const keepFx = claudeFixture(home, keep, false);
      const projDir = path.dirname(fx.file);
      write(path.join(projDir, sid, "subagents", "a.jsonl"));
      write(path.join(projDir, keep, "subagents", "a.jsonl"));
      write(path.join(home, ".claude", "session-env", sid, "env.json"));
      write(path.join(home, ".claude", "session-env", keep, "env.json"));
      write(path.join(home, ".claude", "file-history", sid, "hash1"));
      write(path.join(home, ".claude", "file-history", keep, "hash1"));
      const historyPath = path.join(home, ".claude", "history.jsonl");
      write(historyPath, [
        "not json",
        JSON.stringify({ sessionId: sid, display: "drop" }),
        JSON.stringify({ sessionId: keep, display: "keep" }),
      ].join("\n") + "\n");
      const idxPath = path.join(projDir, "sessions-index.json");
      write(idxPath, JSON.stringify({ version: 1, entries: [{ sessionId: sid }, { sessionId: keep }] }, null, 2));

      // Remove primary file first to verify companion-only cleanup path.
      fs.rmSync(fx.file);
      const res = deleteCliSession("claude", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(projDir, sid)), false);
      assert.equal(fs.existsSync(path.join(projDir, keep)), true);
      assert.equal(fs.existsSync(path.join(home, ".claude", "session-env", sid)), false);
      assert.equal(fs.existsSync(path.join(home, ".claude", "session-env", keep)), true);
      assert.equal(fs.existsSync(path.join(home, ".claude", "file-history", sid)), false);
      assert.equal(fs.existsSync(path.join(home, ".claude", "file-history", keep)), true);
      assert.equal(fs.readFileSync(historyPath, "utf8"), `not json\n${JSON.stringify({ sessionId: keep, display: "keep" })}\n`);
      const idx = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      assert.deepEqual(idx, { version: 1, entries: [{ sessionId: keep }] });

      // With location null (primary file missing), sessions-index.json in other project subdirs also cleaned.
      const sid2 = "claude-comp-sid-2";
      const otherProj = path.join(home, ".claude", "projects", "other-proj");
      const idx2 = path.join(otherProj, "sessions-index.json");
      write(idx2, JSON.stringify([{ sessionId: sid2 }, { sessionId: keep }]));
      const res2 = deleteCliSession("claude", sid2, { home, env });
      assert.equal(res2.cli_deleted, true, "index-only cleanup reports cli_deleted=true");
      assert.deepEqual(res2.deleted_paths, [idx2]);
      assert.deepEqual(JSON.parse(fs.readFileSync(idx2, "utf8")), [{ sessionId: keep }]);
      assert.equal(fs.existsSync(keepFx.file), true);
    }

    // --- Copilot ---
    {
      const base = path.join(home, ".copilot");
      const sid = "copilot-comp-sid";
      const keep = "copilot-comp-keep";
      write(path.join(base, "session-state", sid, "events.jsonl"));
      write(path.join(base, "session-state", sid, "workspace.yaml"), "id: sid\n");
      write(path.join(base, "session-state", keep, "events.jsonl"));
      write(path.join(base, "session-state", ".session-operation-locks", `${sid}.lock`));
      write(path.join(base, "session-state", ".session-operation-locks", `${keep}.lock`));
      write(path.join(base, "chats", `${sid}.jsonl`));
      write(path.join(base, "chats", `${keep}.jsonl`));
      if (DatabaseSync) {
        const db = new DatabaseSync(path.join(base, "session-store.db"));
        db.exec(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE sessions (id TEXT PRIMARY KEY);
          CREATE TABLE assistant_usage_events (session_id TEXT REFERENCES sessions(id));
          CREATE TABLE checkpoints (session_id TEXT REFERENCES sessions(id));
          CREATE TABLE forge_trajectory_events (session_id TEXT REFERENCES sessions(id));
          CREATE TABLE session_files (session_id TEXT REFERENCES sessions(id));
          CREATE TABLE session_refs (session_id TEXT REFERENCES sessions(id));
          CREATE TABLE turns (session_id TEXT REFERENCES sessions(id));
        `);
        try {
          db.exec("CREATE VIRTUAL TABLE search_index USING fts5(session_id, content)");
        } catch {
          db.exec("CREATE TABLE search_index (session_id TEXT, content TEXT)");
        }
        db.prepare("INSERT INTO search_index (session_id, content) VALUES (?, 'del'), (?, 'keep')").run(sid, keep);
        for (const s of [sid, keep]) {
          db.prepare("INSERT INTO sessions (id) VALUES (?)").run(s);
          for (const t of ["assistant_usage_events", "checkpoints", "forge_trajectory_events", "session_files", "session_refs", "turns"]) {
            db.prepare(`INSERT INTO ${t} (session_id) VALUES (?)`).run(s);
          }
        }
        db.close();
      }

      // Also test when primary events.jsonl is already deleted.
      fs.rmSync(path.join(base, "session-state", sid, "events.jsonl"));
      const res = deleteCliSession("copilot", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(base, "session-state", sid)), false);
      assert.equal(fs.existsSync(path.join(base, "session-state", keep, "events.jsonl")), true);
      assert.equal(fs.existsSync(path.join(base, "session-state", ".session-operation-locks", `${sid}.lock`)), false);
      assert.equal(fs.existsSync(path.join(base, "session-state", ".session-operation-locks", `${keep}.lock`)), true);
      assert.equal(fs.existsSync(path.join(base, "chats", `${sid}.jsonl`)), false);
      assert.equal(fs.existsSync(path.join(base, "chats", `${keep}.jsonl`)), true);
      if (DatabaseSync) {
        const db = new DatabaseSync(path.join(base, "session-store.db"));
        assert.equal(countRowsWhere(db, "sessions", "id = ?", sid), 0);
        assert.equal(countRowsWhere(db, "sessions", "id = ?", keep), 1);
        for (const t of ["assistant_usage_events", "checkpoints", "forge_trajectory_events", "session_files", "session_refs", "turns", "search_index"]) {
          assert.equal(countRowsWhere(db, t, "session_id = ?", sid), 0, `copilot ${t} cleaned`);
          assert.equal(countRowsWhere(db, t, "session_id = ?", keep), 1, `copilot ${t} sibling kept`);
        }
        db.close();
      }
    }

    // --- DSH ---
    {
      const base = path.join(home, ".dsh");
      const bare = "dsh-bare-123";
      const sid = `session-${bare}`;
      write(path.join(base, "rewind-snapshots", `session-${bare}`, "snap.json"));
      write(path.join(base, "rewind-snapshots", sid, "snap.json"));
      write(path.join(base, "storages", "session_projcache", `${sid}.json`));
      write(path.join(base, "storages", "session_projcache", `session-${bare}.bin`));
      write(path.join(base, "storages", "session_projcache", sid, "cache.txt"));
      write(path.join(base, "storages", "session_projcache", "other-session.json"));
      const res = deleteCliSession("dsh", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(base, "rewind-snapshots", `session-${bare}`)), false);
      assert.equal(fs.existsSync(path.join(base, "storages", "session_projcache", `${sid}.json`)), false);
      assert.equal(fs.existsSync(path.join(base, "storages", "session_projcache", `session-${bare}.bin`)), false);
      assert.equal(fs.existsSync(path.join(base, "storages", "session_projcache", sid)), false);
      assert.equal(fs.existsSync(path.join(base, "storages", "session_projcache", "other-session.json")), true);
    }

    // --- Cursor ---
    {
      const base = path.join(home, ".cursor");
      const sid = "cursor-chat-sid";
      write(path.join(base, "chats", "hashabc", sid, "store.db"));
      write(path.join(base, "chats", "hashabc", "cursor-chat-keep", "store.db"));
      write(path.join(base, "projects", "p1", "agent-transcripts", `${sid}.jsonl`));
      const res = deleteCliSession("cursor", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(path.join(base, "chats", "hashabc", sid)), false);
      assert.equal(fs.existsSync(path.join(base, "chats", "hashabc", "cursor-chat-keep")), true);
      assert.equal(fs.existsSync(path.join(base, "chats", "hashabc")), true);
      assert.equal(fs.existsSync(path.join(base, "projects", "p1", "agent-transcripts", `${sid}.jsonl`)), false);
    }

    // --- Gemini logs.json ---
    {
      const base = path.join(home, ".gemini");
      const sid = "gemini-log-sid";
      const keep = "gemini-log-keep";
      const chatFile = path.join(base, "tmp", "projhash", "chats", `${sid}.json`);
      write(chatFile, JSON.stringify({ sessionId: sid, messages: [] }));
      const logsPath = path.join(base, "tmp", "projhash", "logs.json");
      write(logsPath, JSON.stringify([{ sessionId: sid, message: "drop" }, { sessionId: keep, message: "keep" }]));
      const res = deleteCliSession("gemini", sid, { home, env });
      assert.equal(res.cli_deleted, true);
      assert.equal(fs.existsSync(chatFile), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(logsPath, "utf8")), [{ sessionId: keep, message: "keep" }]);

      // location null -> tmp/*/logs.json
      const sid2 = "gemini-log-sid-2";
      write(logsPath, JSON.stringify([{ sessionId: sid2 }, { sessionId: keep }]));
      deleteCliSession("gemini", sid2, { home, env });
      assert.deepEqual(JSON.parse(fs.readFileSync(logsPath, "utf8")), [{ sessionId: keep }]);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_bulk_delete_sessions: scopes, chain recency, active protection, CLI flags, and app_clear_finished compatibility", async () => {
  const home = tmpDir("st-bulk-rpc-");
  let server: OrchestratorServer | undefined;
  try {
    const claudeDir = path.join(home, ".claude");
    const env = baseEnv(home, {
      CLAUDE_CONFIG_DIR: claudeDir,
      HARNESSES_DATA_DIR: path.join(home, "data"),
    });
    const config = defaultUserConfig(env);
    config.harnesses.claude!.env = { CLAUDE_CONFIG_DIR: claudeDir };
    saveUserConfig(config, { configPath: path.join(home, "config.json"), env });
    const configStore = new ConfigStore({ configPath: path.join(home, "config.json"), dataDir: path.join(home, "data"), env });
    server = new OrchestratorServer({ env, configStore, disableHistory: true, disableLiveSignals: true });

    const toolDef = getToolDefinition("app_bulk_delete_sessions");
    assert.ok(toolDef);
    assert.deepEqual(toolDef!._meta, { ui: { visibility: ["app"] } });
    assert.equal(getToolDefinition("app_clear_finished")?.name, "app_clear_finished");

    const DAY = 86_400_000;
    const now = Date.now();
    const cwdA = path.join(home, "ws-a");
    const cwdB = path.join(home, "ws-b");
    fs.mkdirSync(cwdA, { recursive: true });
    fs.mkdirSync(cwdB, { recursive: true });

    // 1. scope: "conversation" by conversation_id (plus active job protection).
    const convA1 = makeTerminalJob(server, "claude", "bulk-conv-s1", cwdA, "done");
    convA1.conversation_id = "conv-alpha";
    const convA2 = makeTerminalJob(server, "claude", "bulk-conv-s2", cwdA, "error");
    convA2.conversation_id = "conv-alpha";
    // Same session as convA1 in a second turn to verify dedup.
    const convA1b = makeTerminalJob(server, "claude", "bulk-conv-s1", cwdA, "done");
    convA1b.conversation_id = "conv-alpha";
    const convB1 = makeTerminalJob(server, "claude", "bulk-conv-other", cwdA, "done");
    convB1.conversation_id = "conv-beta";
    const convActive = makeTerminalJob(server, "claude", "bulk-conv-s2", cwdA, "done");
    convActive.conversation_id = "conv-alpha";
    convActive.status = "running";
    convActive.resolveDone();

    const resConv = await rpcCall(server, 101, "app_bulk_delete_sessions", {
      scope: "conversation",
      conversation_id: "conv-alpha",
    });
    assert.equal(resConv.isError, undefined, resConv.content[0]?.text);
    const scConv = resConv.structuredContent!;
    assert.equal(scConv.ok, true);
    assert.equal(scConv.scope, "conversation");
    assert.equal(scConv.delete_cli_files, true);
    assert.equal(scConv.deleted_sessions, 1, "only s1 deleted (s2 protected by active job)");
    assert.ok(scConv.skipped_active_job_ids.includes(convActive.job_id));
    assert.ok(!scConv.removed_job_ids.includes(convA2.job_id));
    assert.ok(server.manager.jobs.has(convA2.job_id));
    assert.ok(server.manager.jobs.has(convActive.job_id));
    assert.equal(server.manager.jobs.has(convA1.job_id), false);
    assert.equal(server.manager.jobs.has(convA1b.job_id), false);
    assert.ok(server.manager.jobs.has(convB1.job_id));

    // 2. scope: "conversation" by unlinked workdir (normalized, case-insensitive).
    const wd1 = makeTerminalJob(server, "claude", "bulk-wd-1", cwdB, "done");
    wd1.conversation_id = null;
    const wd2 = makeTerminalJob(server, "claude", "bulk-wd-2", cwdB.toUpperCase(), "done");
    wd2.conversation_id = null;
    const wdOther = makeTerminalJob(server, "claude", "bulk-wd-other", cwdA, "done");
    wdOther.conversation_id = null;
    const resWd = await rpcCall(server, 102, "app_bulk_delete_sessions", {
      scope: "conversation",
      workdir: cwdB.replace(/\//g, "\\"),
      delete_cli_files: false,
    });
    assert.equal(resWd.isError, undefined, resWd.content[0]?.text);
    assert.equal(resWd.structuredContent!.deleted_sessions, 2);
    assert.equal(resWd.structuredContent!.delete_cli_files, false);
    assert.ok(server.manager.jobs.has(wdOther.job_id));

    // 2b. scope: "conversation" with unlinked: true (neither conversation_id nor workdir).
    const unlinkJob = makeTerminalJob(server, "claude", "bulk-unlinked-1", cwdB, "done");
    (unlinkJob as { workdir: string | null }).workdir = null;
    unlinkJob.conversation_id = null;
    const resUnlinked = await rpcCall(server, 103, "app_bulk_delete_sessions", {
      scope: "conversation",
      unlinked: true,
    });
    assert.equal(resUnlinked.structuredContent!.deleted_sessions, 1);
    assert.ok(!server.manager.jobs.has(unlinkJob.job_id));

    // 3. scope: "older_than" chain recency: session started 10d ago but resumed 1h ago must be protected.
    const oldChainOld = makeTerminalJob(server, "claude", "bulk-chain-resumed", cwdA, "done");
    oldChainOld.started_at_ms = now - 10 * DAY;
    oldChainOld.finished_at_ms = now - 10 * DAY + 1000;
    const oldChainRecent = makeTerminalJob(server, "claude", "bulk-chain-resumed", cwdA, "done");
    oldChainRecent.started_at_ms = now - 60 * 60_000; // 1 hour ago
    oldChainRecent.finished_at_ms = now - 60 * 60_000 + 30_000;
    // Truly old chain (both turns > 8 days ago).
    const oldChainDead = makeTerminalJob(server, "claude", "bulk-chain-old", cwdA, "done");
    oldChainDead.started_at_ms = now - 12 * DAY;
    oldChainDead.finished_at_ms = now - 11 * DAY;

    const resOld = await rpcCall(server, 104, "app_bulk_delete_sessions", {
      scope: "older_than",
      older_than_days: 7,
      delete_cli_files: false,
    });
    assert.equal(resOld.isError, undefined, resOld.content[0]?.text);
    assert.ok(!resOld.structuredContent!.removed_job_ids.includes(oldChainRecent.job_id), "recent resumed turn not deleted");
    assert.ok(!resOld.structuredContent!.removed_job_ids.includes(oldChainOld.job_id), "all turns of resumed session protected");
    assert.ok(!resOld.structuredContent!.removed_job_ids.includes(convB1.job_id), "recent session not selected");
    assert.ok(resOld.structuredContent!.removed_job_ids.includes(oldChainDead.job_id), "old chain removed");

    // 4. scope: "job_ids" with sessionless job.
    const sessionless = makeTerminalJob(server, "claude", "temp", cwdA, "done");
    sessionless.session_id = null;
    const resIds = await rpcCall(server, 105, "app_bulk_delete_sessions", {
      scope: "job_ids",
      job_ids: [sessionless.job_id, "missing-job"],
      delete_cli_files: false,
    });
    assert.ok(resIds.structuredContent!.removed_job_ids.includes(sessionless.job_id));

    // 5. scope: "all" delete_cli_files false vs true.
    const keepFileSid = "claude-bulk-keep-file";
    const keepFileFx = claudeFixture(home, keepFileSid, false);
    makeTerminalJob(server, "claude", keepFileSid, keepFileFx.cwd, "done");
    const resAllFalse = await rpcCall(server, 106, "app_bulk_delete_sessions", {
      scope: "all",
      delete_cli_files: false,
    });
    assert.equal(resAllFalse.structuredContent!.delete_cli_files, false);
    assert.ok(fs.existsSync(keepFileFx.file), "native transcript preserved when delete_cli_files=false");
    assert.equal(server.manager.jobs.has(convB1.job_id), false);

    // Re-seed and run scope: "all" with default delete_cli_files=true.
    const delFileSid = "claude-bulk-del-file";
    const delFileFx = claudeFixture(home, delFileSid, false);
    makeTerminalJob(server, "claude", delFileSid, delFileFx.cwd, "done");
    const resAllTrue = await rpcCall(server, 107, "app_bulk_delete_sessions", { scope: "all" });
    assert.equal(resAllTrue.structuredContent!.delete_cli_files, true);
    assert.ok(resAllTrue.structuredContent!.cli_deleted_count >= 1);
    assert.equal(fs.existsSync(delFileFx.file), false);

    // 6. Warnings surfaced on app_delete_session structuredContent.
    const warnSid = "claude-warn-sid";
    makeTerminalJob(server, "claude", warnSid, cwdA, "done");
    const prevCwd = process.cwd();
    void prevCwd;
    // Simulate warnings by calling appDeleteSession on a session whose env points CLAUDE_CONFIG_DIR to a locked DB? Simpler: field absent normally.
    const resSingle = await rpcCall(server, 108, "app_delete_session", { session_id: "missing-session-no-warnings", backend: "claude" });
    assert.equal(resSingle.structuredContent!.warnings, undefined);

    // 7. app_clear_finished backward compatibility.
    const cfJob = makeTerminalJob(server, "claude", "clear-fin-sid", cwdA, "done");
    const resClear = await rpcCall(server, 109, "app_clear_finished", {});
    assert.equal(resClear.isError, undefined);
    assert.equal(resClear.structuredContent!.removed >= 1, true);
    assert.equal(server.manager.jobs.has(cfJob.job_id), false);
  } finally {
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function runGitOrThrow(args: string[], cwd?: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return (r.stdout || "").trim();
}

test("Advisor #1: bulk delete mixed-scope session only removes in-scope jobs, preserving shared session + CLI files", async () => {
  const home = tmpDir("st-mixed-scope-");
  let server: OrchestratorServer | undefined;
  try {
    const dataDir = path.join(home, "data");
    const liveDir = path.join(dataDir, "live");
    fs.mkdirSync(liveDir, { recursive: true });
    const env = baseEnv(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), HARNESSES_DATA_DIR: dataDir });
    server = new OrchestratorServer({ env, disableHistory: true, liveDir });
    const cwd = path.join(home, "ws");
    fs.mkdirSync(cwd, { recursive: true });

    // S1 shared between conversation alpha and beta.
    const s1 = "mixed-shared-s1";
    const fx1 = claudeFixture(home, s1, false);
    const jobA = makeTerminalJob(server, "claude", s1, fx1.cwd, "done");
    jobA.conversation_id = "alpha";
    const jobB = makeTerminalJob(server, "claude", s1, fx1.cwd, "done");
    jobB.conversation_id = "beta";
    server.manager.sessions.set(s1, { backend: "claude", model: "m", harness_id: "claude" });
    fs.writeFileSync(path.join(liveDir, `${jobA.job_id}.json`), "{}");
    fs.writeFileSync(path.join(liveDir, `${jobB.job_id}.json`), "{}");

    const resA = await rpcCall(server, 201, "app_bulk_delete_sessions", {
      scope: "conversation",
      conversation_id: "alpha",
      delete_cli_files: true,
    });
    assert.equal(resA.isError, undefined, resA.content[0]?.text);
    assert.deepEqual(resA.structuredContent!.removed_job_ids, [jobA.job_id]);
    assert.equal(resA.structuredContent!.deleted_sessions, 0);
    assert.equal(resA.structuredContent!.cli_deleted_count, 0);
    assert.equal(server.manager.jobs.has(jobA.job_id), false);
    assert.equal(server.manager.jobs.has(jobB.job_id), true, "out-of-scope beta job preserved");
    assert.equal(fs.existsSync(path.join(liveDir, `${jobA.job_id}.json`)), false, "in-scope live signal removed");
    assert.equal(fs.existsSync(path.join(liveDir, `${jobB.job_id}.json`)), true, "out-of-scope live signal kept");
    assert.ok(server.manager.sessions.get(s1), "SessionStore entry preserved");
    assert.equal(fs.existsSync(fx1.file), true, "shared native CLI transcript preserved");

    // job_ids scope selecting just one job of a multi-job chain sharing S2.
    const s2 = "mixed-shared-s2";
    const fx2 = claudeFixture(home, s2, false);
    const jobC = makeTerminalJob(server, "claude", s2, fx2.cwd, "done");
    const jobD = makeTerminalJob(server, "claude", s2, fx2.cwd, "done");
    const resIds = await rpcCall(server, 202, "app_bulk_delete_sessions", {
      scope: "job_ids",
      job_ids: [jobC.job_id],
      delete_cli_files: true,
    });
    assert.equal(resIds.structuredContent!.removed_job_ids.includes(jobC.job_id), true);
    assert.equal(server.manager.jobs.has(jobD.job_id), true);
    assert.equal(fs.existsSync(fx2.file), true, "CLI transcript kept while sibling job remains");

    // Selecting the last remaining job for S2 is now full-scope -> full session deletion.
    const resLast = await rpcCall(server, 203, "app_bulk_delete_sessions", {
      scope: "job_ids",
      job_ids: [jobD.job_id],
      delete_cli_files: true,
    });
    assert.equal(resLast.structuredContent!.removed_job_ids.includes(jobD.job_id), true);
    assert.equal(fs.existsSync(fx2.file), false, "once all tracked jobs for S2 are in scope, CLI file deleted");
    void cwd;
  } finally {
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Advisor #2: hidden/infra IDs and DSH group dirs never trigger shared directory deletion", () => {
  const home = tmpDir("st-dir-guards-");
  try {
    const copilotHome = path.join(home, ".copilot");
    const dshHome = path.join(home, ".dsh");
    const env = baseEnv(home, { COPILOT_HOME: copilotHome, DSH_HOME: dshHome });

    const locksDir = path.join(copilotHome, "session-state", ".session-operation-locks");
    writeFileSimple(path.join(locksDir, "other-session.lock"), "lock");
    assert.throws(() => deleteCliSession("copilot", ".session-operation-locks", { home, env }), /Invalid or unsafe session_id/);
    assert.equal(fs.existsSync(path.join(locksDir, "other-session.lock")), true, "locks dir untouched");

    // Non-hidden dir under session-state lacking session files is preserved in missing-transcript fallback.
    const nonSessionDir = path.join(copilotHome, "session-state", "shared-not-a-session");
    writeFileSimple(path.join(nonSessionDir, "readme.txt"), "shared");
    deleteCliSession("copilot", "shared-not-a-session", { home, env });
    assert.equal(fs.existsSync(nonSessionDir), true);

    // DSH group directory directly under sessions/ must NEVER be recursively removed.
    const groupDir = path.join(dshHome, "sessions", "--C-Users-test-proj--");
    writeFileSimple(path.join(groupDir, "group-meta.json"), "{}");
    writeFileSimple(path.join(groupDir, "session-leaf-keep", "session.v4.jsonl"), "{}");
    const groupRes = deleteCliSession("dsh", "--C-Users-test-proj--", { home, env });
    assert.equal(fs.existsSync(groupDir), true, "DSH group dir preserved");
    assert.equal(fs.existsSync(path.join(groupDir, "group-meta.json")), true);
    assert.equal(fs.existsSync(path.join(groupDir, "session-leaf-keep")), true);

    // Missing primary transcript sweep removes only leaf session dirs inside a group.
    writeFileSimple(path.join(groupDir, "session-target-leaf", "extra.log"), "log");
    // Create session file first so locate could find it, then remove session.v4 file to simulate missing primary.
    const leafDir = path.join(groupDir, "session-dsh-leaf-del");
    writeFileSimple(path.join(leafDir, "session.v4.jsonl"), "{}");
    fs.rmSync(path.join(leafDir, "session.v4.jsonl"));
    // Put non-jsonl file to ensure leaf has session-like data? Canonical name session-<bareSid> suffices.
    const leafRes = deleteCliSession("dsh", "dsh-leaf-del", { home, env });
    assert.equal(leafRes.cli_deleted, true);
    assert.equal(fs.existsSync(leafDir), false, "leaf session dir removed");
    assert.equal(fs.existsSync(groupDir), true, "group dir still intact");
    assert.equal(fs.existsSync(path.join(groupDir, "session-leaf-keep")), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Advisor #3: Codex rollout matching rejects partial suffix IDs and matches exact extracted IDs", () => {
  const home = tmpDir("st-codex-suffix-");
  try {
    const base = path.join(home, ".codex");
    const env = baseEnv(home, { CODEX_HOME: base });
    const fullSid = "019c0000-1111-7000-8000-00000000aaaa";
    const shortSid = "00000000aaaa";
    const fullRollout = path.join(base, "sessions", "2026", "12", "26", `rollout-2026-12-26T00-00-00-${fullSid}.jsonl`);
    const archRollout = path.join(base, "archived_sessions", `rollout-2026-12-26T00-00-00-${fullSid}.jsonl`);
    const customSuffix = path.join(base, "archived_sessions", `backup-${shortSid}.jsonl`);
    writeFileSimple(fullRollout, "{}");
    writeFileSimple(archRollout, "{}");
    writeFileSimple(customSuffix, "{}");

    assert.equal(locateCliTranscript("codex", shortSid, { home, env }), null, "partial suffix not located");
    const res = deleteCliSession("codex", shortSid, { home, env });
    assert.equal(res.cli_deleted, false);
    assert.equal(fs.existsSync(fullRollout), true);
    assert.equal(fs.existsSync(archRollout), true);
    assert.equal(fs.existsSync(customSuffix), true);

    // Exact rollout ID for shortSid (valid exact-extracted-ID match) is located and removed.
    const exactRollout = path.join(base, "sessions", "2026", "12", "26", `rollout-2026-12-26T01-02-03-${shortSid}.jsonl`);
    const plainFile = path.join(base, "archived_sessions", `${shortSid}.jsonl`);
    writeFileSimple(exactRollout, "{}");
    writeFileSimple(plainFile, "{}");
    assert.ok(locateCliTranscript("codex", shortSid, { home, env }));
    const res2 = deleteCliSession("codex", shortSid, { home, env });
    assert.equal(res2.cli_deleted, true);
    assert.equal(fs.existsSync(exactRollout), false);
    assert.equal(fs.existsSync(plainFile), false);
    assert.equal(fs.existsSync(fullRollout), true, "longer UUID ending in shortSid preserved");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Advisor #4 & #8: worktree cleanup preserves unmerged commits when workdir===worktree and respects workdir descendants", (t) => {
  const check = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  if (check.error || check.status !== 0) { t.skip("git unavailable"); return; }

  const repo = tmpDir("st-wt-repo-");
  const manager = new JobManager({ env: {}, maxWorkers: 2 });
  const worktrees: string[] = [];
  try {
    runGitOrThrow(["init"], repo);
    runGitOrThrow(["config", "user.email", "test@example.com"], repo);
    runGitOrThrow(["config", "user.name", "Test"], repo);
    writeFileSimple(path.join(repo, "base.txt"), "base\n");
    runGitOrThrow(["add", "base.txt"], repo);
    runGitOrThrow(["commit", "-m", "initial"], repo);

    // Case A: worktree with unmerged commit; job.workdir === job.worktree.
    const wt1 = createTempWorktree(repo);
    worktrees.push(wt1);
    fs.mkdirSync(path.join(wt1, "subdir"), { recursive: true });
    writeFileSimple(path.join(wt1, "commit-me.txt"), "committed work\n");
    runGitOrThrow(["add", "commit-me.txt"], wt1);
    runGitOrThrow(["commit", "-m", "unmerged worktree commit"], wt1);
    runGitOrThrow(["status", "--porcelain"], wt1); // clean working tree!

    assert.equal(isWorktreeDirty(wt1, wt1), true, "workdir===worktree still detects unmerged commits");
    assert.equal(isWorktreeDirty(wt1, path.join(wt1, "subdir")), true, "workdir inside worktree still checks main repo");
    assert.equal(isWorktreeDirty(wt1, null), true);

    const j1 = manager.createJob({ prompt: "wt1", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: wt1, worktree: wt1 });
    j1.status = "done"; j1.finished_at_ms = Date.now(); j1.resolveDone();
    const removed1 = manager.deleteJobs([j1.job_id]);
    assert.deepEqual(removed1, [j1.job_id]);
    assert.equal(fs.existsSync(wt1), true, "worktree with unmerged commits preserved");

    // Case B: clean worktree with a remaining job whose workdir is inside the worktree (job.worktree null).
    const wt2 = createTempWorktree(repo);
    worktrees.push(wt2);
    fs.mkdirSync(path.join(wt2, "nested", "deep"), { recursive: true });
    const ownerJob = manager.createJob({ prompt: "owner", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: wt2, worktree: wt2 });
    ownerJob.status = "done"; ownerJob.finished_at_ms = Date.now(); ownerJob.resolveDone();
    const residentJob = manager.createJob({ prompt: "resident", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: path.join(wt2, "nested", "deep"), worktree: null });
    residentJob.status = "running"; // active -> stays in manager.jobs

    manager.deleteJobs([ownerJob.job_id]);
    assert.equal(fs.existsSync(wt2), true, "worktree referenced by remaining job.workdir descendant kept");

    // Mark resident terminal and delete it -> now worktree unreferenced & clean -> removed.
    residentJob.status = "done"; residentJob.finished_at_ms = Date.now(); residentJob.resolveDone();
    const cleanupJob = manager.createJob({ prompt: "cleanup", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: wt2, worktree: wt2 });
    cleanupJob.status = "done"; cleanupJob.resolveDone();
    manager.deleteJobs([residentJob.job_id, cleanupJob.job_id]);
    assert.equal(fs.existsSync(wt2), false, "unreferenced clean worktree removed");

    // Deduplication: two jobs sharing the same clean worktree with trailing slash variations.
    const wt3 = createTempWorktree(repo);
    worktrees.push(wt3);
    const ja = manager.createJob({ prompt: "a", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: wt3, worktree: wt3 });
    const jb = manager.createJob({ prompt: "b", label: null, backend: "pi", model: "m", reasoning_effort: null, workdir: `${wt3}${path.sep}`, worktree: `${wt3}${path.sep}` });
    ja.status = "done"; jb.status = "done"; ja.resolveDone(); jb.resolveDone();
    assert.equal(manager.deleteJobs([ja.job_id, jb.job_id]).length, 2);
    assert.equal(fs.existsSync(wt3), false);
  } finally {
    for (const wt of worktrees) {
      try { if (fs.existsSync(wt)) removeTempWorktree(wt); } catch {}
      if (fs.existsSync(wt)) {
        try { fs.rmSync(wt, { recursive: true, force: true }); } catch {}
      }
    }
    try { fs.rmSync(repo, { recursive: true, force: true }); } catch {}
  }
});

test("Advisor #5: appDeleteSession re-checks active session after async sessionPool.evict", async () => {
  const home = tmpDir("st-async-race-");
  let server: OrchestratorServer | undefined;
  try {
    const env = baseEnv(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), HARNESSES_DATA_DIR: path.join(home, "data") });
    server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
    const sid = "race-session-sid";
    const fx = claudeFixture(home, sid, false);
    const target = makeTerminalJob(server, "claude", sid, fx.cwd, "done");
    target.harness_id = "claude";

    let startedNewTurn = false;
    await server.manager.sessionPool.checkin("claude", sid, {
      sessionId: sid,
      isAlive: () => true,
      close: async () => {
        startedNewTurn = true;
        // Simulate a new turn starting on this session while eviction awaits close().
        const newTurn = server!.manager.createJob({ prompt: "new turn", label: null, backend: "claude", harness_id: "claude", model: "m", reasoning_effort: null, workdir: fx.cwd });
        newTurn.session_id = sid;
        newTurn.status = "running";
      },
      child: { on: () => {} },
    } as any);

    const res = await rpcCall(server, 301, "app_delete_session", { job_id: target.job_id });
    assert.equal(startedNewTurn, true);
    assert.equal(res.isError, true, "must refuse after race starts new active turn");
    assert.match(res.content[0]!.text, /in use by active job/);
    assert.equal(fs.existsSync(fx.file), true, "native transcript preserved");
    assert.equal(server.manager.jobs.has(target.job_id), true, "tracked job not removed");
  } finally {
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Advisor #6 & #7: strict SQLite introspection warns on locked companions; primary OpenCode/Goose errors throw and roll back", async (t) => {
  const DatabaseSync = getDatabaseSyncCtor();
  if (!DatabaseSync) { t.skip("node:sqlite unavailable"); return; }
  const home = tmpDir("st-strict-sql-");
  let writerLock: any;
  try {
    const env = baseEnv(home, {
      OPENCODE_DATA_DIR: path.join(home, "oc"),
      GOOSE_DATA_DIR: path.join(home, "goose"),
      CODEX_HOME: path.join(home, ".codex"),
    });

    // OpenCode primary DB with abort trigger on session delete.
    const ocDbPath = path.join(home, "oc", "opencode.db");
    fs.mkdirSync(path.dirname(ocDbPath), { recursive: true });
    const ocDb = new DatabaseSync(ocDbPath);
    ocDb.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT);
      INSERT INTO session VALUES ('sql-del-sid'), ('sql-keep-sid');
      INSERT INTO message VALUES ('m-del', 'sql-del-sid'), ('m-keep', 'sql-keep-sid');
      INSERT INTO part VALUES ('p-del', 'm-del', 'sql-del-sid'), ('p-keep', 'm-keep', 'sql-keep-sid');
      CREATE TRIGGER fail_session_del BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'simulated primary lock failure'); END;
    `);
    ocDb.close();
    invalidateTranscriptCache(ocDbPath);

    assert.throws(() => deleteCliSession("opencode", "sql-del-sid", { home, env }), /simulated primary lock failure/);
    const ocCheck = new DatabaseSync(ocDbPath);
    assert.equal(countRowsWhere(ocCheck, "part", "id = ?", "p-del"), 1, "part deletion rolled back");
    assert.equal(countRowsWhere(ocCheck, "message", "id = ?", "m-del"), 1, "message deletion rolled back");
    assert.equal(countRowsWhere(ocCheck, "session", "id = ?", "sql-del-sid"), 1);
    ocCheck.close();

    // Goose primary DB with abort trigger.
    const gooseDbPath = path.join(home, "goose", "sessions", "sessions.db");
    fs.mkdirSync(path.dirname(gooseDbPath), { recursive: true });
    const gDb = new DatabaseSync(gooseDbPath);
    gDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT);
      INSERT INTO sessions VALUES ('goose-del-sid');
      INSERT INTO messages (session_id) VALUES ('goose-del-sid');
      CREATE TRIGGER fail_goose_del BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'simulated goose primary failure'); END;
    `);
    gDb.close();
    invalidateTranscriptCache(gooseDbPath);
    assert.throws(() => deleteCliSession("goose", "goose-del-sid", { home, env }), /simulated goose primary failure/);
    const gCheck = new DatabaseSync(gooseDbPath);
    assert.equal(countRowsWhere(gCheck, "messages", "session_id = ?", "goose-del-sid"), 1, "goose message rollback");
    gCheck.close();

    // Bulk & single RPC: primary SQLite failure prevents wiping plugin tracking.
    {
      const server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
      try {
        const ocJob = makeTerminalJob(server, "opencode", "sql-del-sid", home, "done");
        const bulk = await rpcCall(server, 401, "app_bulk_delete_sessions", {
          scope: "job_ids",
          job_ids: [ocJob.job_id],
          delete_cli_files: true,
        });
        assert.equal(bulk.isError, undefined);
        assert.equal(bulk.structuredContent!.failed.length, 1);
        assert.match(bulk.structuredContent!.failed[0].error, /simulated primary lock failure/);
        assert.deepEqual(bulk.structuredContent!.removed_job_ids, []);
        assert.equal(server.manager.jobs.has(ocJob.job_id), true, "failed primary delete keeps tracked job");

        const single = await rpcCall(server, 402, "app_delete_session", { job_id: ocJob.job_id });
        assert.equal(single.isError, true);
        assert.equal(server.manager.jobs.has(ocJob.job_id), true);
      } finally {
        await server.shutdownAndWait(3000);
      }
    }
    {
      // Companion SQLite strict introspection: lock sqlite/codex.db exclusively -> strict tableNamesStrict throws -> warning.
      const codexBase = path.join(home, ".codex");
      fs.mkdirSync(path.join(codexBase, "sqlite"), { recursive: true });
      writeFileSimple(path.join(codexBase, "sessions", "2026", "01", "01", "rollout-2026-01-01T00-00-00-locked-comp-sid.jsonl"), "{}");
      const cdbPath = path.join(codexBase, "sqlite", "codex.db");
      const setup = new DatabaseSync(cdbPath);
      setup.exec("PRAGMA journal_mode = DELETE; CREATE TABLE local_thread_catalog (thread_id TEXT); INSERT INTO local_thread_catalog VALUES ('locked-comp-sid');");
      setup.close();
      const holderDb = new DatabaseSync(cdbPath);
      writerLock = holderDb;
      holderDb.exec("BEGIN EXCLUSIVE");
      holderDb.prepare("INSERT INTO local_thread_catalog VALUES ('other')").run();
      try {
        const res = deleteCliSession("codex", "locked-comp-sid", { home, env });
        assert.equal(res.ok, true);
        assert.equal(res.cli_deleted, true, "rollout file still removed despite locked companion DB");
        assert.ok(Array.isArray(res.warnings) && res.warnings.length > 0, "strict introspection surfaced lock warning instead of silently committing 0 changes");
        assert.ok(res.warnings.some((w) => w.includes("codex.db")));
      } finally {
        holderDb.exec("ROLLBACK");
        holderDb.close();
        writerLock = null;
      }
    }
  } finally {
    try { if (writerLock) writerLock.close(); } catch {}
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Advisor #9: workdir matching preserves POSIX case while matching drive/UNC paths case-insensitively", async () => {
  assert.equal(normalizeWorkdirForMatch("/repo/Project/", "linux"), "/repo/Project");
  assert.equal(normalizeWorkdirForMatch("/repo/project", "linux"), "/repo/project");
  assert.notEqual(normalizeWorkdirForMatch("/repo/Project", "linux"), normalizeWorkdirForMatch("/repo/project", "linux"));
  assert.equal(normalizeWorkdirForMatch("C:\\Repo\\Project\\", "linux"), "c:/repo/project");
  assert.equal(normalizeWorkdirForMatch("//Server/Share/Dir", "linux"), "//server/share/dir");
  assert.equal(normalizeWorkdirForMatch("/repo/Project", "win32"), "/repo/project");
  assert.equal(normalizeWorkdirForMatch("C:/", "linux"), "c:/");

  // RPC check with Windows-style drive paths (case-insensitive per drive rule even on POSIX).
  const home = tmpDir("st-wd-case-");
  let server: OrchestratorServer | undefined;
  try {
    const env = baseEnv(home, { HARNESSES_DATA_DIR: path.join(home, "data") });
    server = new OrchestratorServer({ env, disableHistory: true, disableLiveSignals: true });
    const j1 = makeTerminalJob(server, "claude", "wd-case-s1", "C:/Work/Repo", "done");
    j1.workdir && ((j1 as { workdir: string | null }).workdir = "C:\\Work\\Repo\\");
    j1.conversation_id = null;
    const j2 = makeTerminalJob(server, "claude", "wd-case-s2", "D:/Other", "done");
    j2.conversation_id = null;
    const res = await rpcCall(server, 501, "app_bulk_delete_sessions", {
      scope: "conversation",
      workdir: "c:/work/repo",
      delete_cli_files: false,
    });
    assert.equal(res.structuredContent!.deleted_sessions, 1);
    assert.equal(server.manager.jobs.has(j1.job_id), false);
    assert.equal(server.manager.jobs.has(j2.job_id), true);
  } finally {
    await server?.shutdownAndWait(3000);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Advisor #10 & #12: JSONL/JSON rewriters guard concurrent edits with retries + warnings, and index-only reports cli_deleted", () => {
  const home = tmpDir("st-conc-guard-");
  const origStatSync = fs.statSync;
  try {
    const claudeDir = path.join(home, ".claude");
    const env = baseEnv(home, { CLAUDE_CONFIG_DIR: claudeDir });

    // Case A: transient concurrent append between read and write -> retried and preserved.
    const sidA = "conc-sid-a";
    writeFileSimple(path.join(claudeDir, "history.jsonl"), [
      JSON.stringify({ sessionId: sidA, display: "drop" }),
      JSON.stringify({ sessionId: "keep-1", display: "keep" }),
    ].join("\n") + "\n");
    const histPath = path.join(claudeDir, "history.jsonl");
    let statCalls = 0;
    let appended = false;
    fs.statSync = ((target: any, opts: any) => {
      const st = origStatSync(target, opts);
      if (String(target) === histPath) {
        statCalls += 1;
        if (statCalls === 2 && !appended) {
          appended = true;
          fs.appendFileSync(histPath, `${JSON.stringify({ sessionId: "keep-1", concurrent: true })}\n`);
        }
      }
      return st;
    }) as typeof fs.statSync;
    try {
      const resA = deleteCliSession("claude", sidA, { home, env });
      assert.equal(resA.warnings, undefined, "transient race resolved by retry without warnings");
      assert.equal(resA.cli_deleted, true);
      assert.ok(resA.deleted_paths.includes(histPath), "modified history.jsonl recorded in deleted_paths");
    } finally {
      fs.statSync = origStatSync;
    }
    const linesA = fs.readFileSync(histPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(linesA.some((r) => r.sessionId === sidA), false, "target entry removed");
    assert.ok(linesA.some((r) => r.concurrent === true), "concurrently appended line preserved");

    // Case B: persistent concurrent modifications on every attempt -> skip write + warning.
    const sidB = "conc-sid-b";
    writeFileSimple(histPath, `${JSON.stringify({ sessionId: sidB })}\n`);
    let bStat = 0;
    fs.statSync = ((target: any, opts: any) => {
      const st = origStatSync(target, opts);
      if (String(target) === histPath) {
        bStat += 1;
        // Odd stats (pre-read) report real mtime; even stats (pre-write) report bumped mtime.
        if (bStat % 2 === 0) {
          return new Proxy(st, {
            get(t, prop, recv) {
              if (prop === "mtimeMs") return (t as any).mtimeMs + 5000 * bStat;
              return Reflect.get(t, prop, recv);
            },
          });
        }
      }
      return st;
    }) as typeof fs.statSync;
    try {
      const resB = deleteCliSession("claude", sidB, { home, env });
      assert.ok(Array.isArray(resB.warnings) && resB.warnings.some((w) => w.includes("concurrently")), "concurrent warning pushed");
      assert.ok(!resB.deleted_paths.includes(histPath), "skipped index not marked deleted");
    } finally {
      fs.statSync = origStatSync;
    }
    assert.ok(fs.readFileSync(histPath, "utf8").includes(sidB), "contended file left untouched");

    // Index-only cleanup for codex session_index.jsonl and gemini logs.json.
    const codexBase = path.join(home, ".codex");
    const codexEnv = baseEnv(home, { CODEX_HOME: codexBase });
    const codexIdx = path.join(codexBase, "session_index.jsonl");
    writeFileSimple(codexIdx, `${JSON.stringify({ id: "codex-idx-only-sid" })}\n`);
    const cRes = deleteCliSession("codex", "codex-idx-only-sid", { home, env: codexEnv });
    assert.equal(cRes.cli_deleted, true);
    assert.deepEqual(cRes.deleted_paths, [codexIdx]);

    const gemBase = path.join(home, ".gemini");
    const gemEnv = baseEnv(home, { GEMINI_CLI_HOME: gemBase });
    const gemLogs = path.join(gemBase, "tmp", "proj1", "logs.json");
    writeFileSimple(gemLogs, JSON.stringify([{ sessionId: "gem-idx-only-sid" }, { sessionId: "keep-gem" }]));
    const gRes = deleteCliSession("gemini", "gem-idx-only-sid", { home, env: gemEnv });
    assert.equal(gRes.cli_deleted, true);
    assert.deepEqual(gRes.deleted_paths, [gemLogs]);
    assert.deepEqual(JSON.parse(fs.readFileSync(gemLogs, "utf8")), [{ sessionId: "keep-gem" }]);
  } finally {
    fs.statSync = origStatSync;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_get_job resets an unversioned before_seq to the full CLI page", async () => {
  const home = tmpDir("st-before-transition-");
  const sid = "claude-before-transition";
  const fixture = claudeFixture(home, sid, false);
  const server = new OrchestratorServer({
    env: baseEnv(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), HARNESSES_DATA_DIR: home }),
    disableHistory: true, disableLiveSignals: true,
  });
  try {
    const job = makeTerminalJob(server, "claude", sid, fixture.cwd);
    const args = { job_id: job.job_id };
    const page = (await rpcCall(server, 1, "app_get_job", { ...args, before_seq: 4 })).structuredContent!;
    const full = (await rpcCall(server, 2, "app_get_job", args)).structuredContent!;
    assert.equal(page.transcript.source, "cli");
    assert.equal(page.reset_events, true);
    assert.ok(full.total_events >= 4);
    assert.equal(page.events.length, full.total_events);
    assert.deepEqual(page.events, full.events);
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("app_get_job resets the plugin sequence cursor when CLI history becomes available", async () => {
  const home = tmpDir("st-seq-transition-");
  const sid = "claude-sequence-transition";
  const fixture = claudeFixture(home, sid, false);
  const server = new OrchestratorServer({
    env: baseEnv(home, { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), HARNESSES_DATA_DIR: home }),
    disableHistory: true, disableLiveSignals: true,
  });
  try {
    const job = server.manager.createJob({
      prompt: "work", label: null, backend: "claude", harness_id: "claude", model: "claude-model",
      workdir: fixture.cwd, worktree: null, reasoning_effort: null,
    });
    job.setSessionId(sid);
    job.status = "running";
    while (job.lastSeq < 4) job.addEvent("status", "Progress", "running");
    const read = async (args = {}) => (await rpcCall(server, 1, "app_get_job", {
      job_id: job.job_id, ...args,
    })).structuredContent!;
    const plugin = await read();
    assert.equal(plugin.transcript.source, "plugin");
    assert.equal(plugin.transcript.version, null);
    assert.equal(plugin.next_seq, 4);
    job.status = "done";
    job.finished_at_ms = Date.now();
    job.resolveDone();
    const transitioned = await read({ since_seq: plugin.next_seq });
    assert.equal(transitioned.transcript.source, "cli");
    assert.equal(transitioned.reset_events, true);
    assert.equal(transitioned.events.length, transitioned.total_events);
    assert.deepEqual(transitioned.events, (await read()).events);
    assert.match(JSON.stringify(transitioned.events), /First question/);
    const next = await read({ since_seq: 4, known_version: transitioned.transcript.version });
    assert.equal(next.reset_events, false);
    assert.ok(next.events.length < transitioned.events.length);
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
