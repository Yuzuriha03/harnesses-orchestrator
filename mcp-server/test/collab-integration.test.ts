import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { connectCollab } from "../src/collab-mcp.ts";
import { handlePreToolUse } from "../src/hook-cli.ts";
import { OrchestratorServer } from "../src/server.ts";
import { locateCliTranscript } from "../src/session-transcripts.ts";
import type { PreparedRun } from "../src/types.ts";
import { defaultUserConfig } from "../src/user-config.ts";
import { removeTempWorktree } from "../src/worktree.ts";
import { JobManager } from "../src/jobs.ts";

function fixture(t: TestContext, persistHistory = true, extraEnv: NodeJS.ProcessEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-server-"));
  const workdir = path.join(root, "repo");
  fs.mkdirSync(workdir);
  const env = { ...extraEnv, HARNESSES_DATA_DIR: root, PLUGIN_DATA: root, CODEX_CLI_PATH: process.execPath,
    PI_CODING_AGENT_DIR: path.join(root, "pi"),
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, ".claude") };
  const config = defaultUserConfig(env);
  config.persistHistory = persistHistory;
  for (const type of ["acp", "custom"] as const) {
    config.harnesses[type] = { id: type, type, displayName: type, enabled: true, userAdded: true,
      command: process.execPath, argsTemplate: ["{prompt}"] };
  }
  for (const harness of Object.values(config.harnesses)) {
    harness.command = process.execPath;
    harness.enabled = true;
  }
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
  const server = new OrchestratorServer({ env, maxWorkers: 4 });
  const { manager } = server;
  const broker = server["collabBroker"];
  const starts: PreparedRun[] = [];
  const rosters: string[][] = [];
  const hooks = manager["lifecycleHooks"]!;
  manager.startJob = async (job, prep) => {
    starts.push(prep);
    if (prep.collab) rosters.push([...broker.getGroup(prep.collab.groupId)!.peers.keys()]);
    if (prep.prepareWorkspace) {
      const workspace = prep.prepareWorkspace();
      job.worktree = prep.worktree = workspace.worktree;
      prep.cwd = workspace.cwd;
      hooks.onWorkspacePrepared!(job, prep);
    }
    job.status = "running";
    hooks.onJobStarted!(job);
  };
  t.after(async () => {
    await server.shutdownAndWait();
    for (const prep of starts) {
      if (prep.worktree && fs.existsSync(prep.worktree)) removeTempWorktree(prep.worktree);
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  let id = 0;
  async function request(name: string, args: object, conversationId = "owner") {
    const reply = await server.handleMessage({ jsonrpc: "2.0", id: ++id, method: "tools/call",
      params: { name, arguments: args, _meta: { conversationId } } });
    assert.ok(reply && !Array.isArray(reply));
    return reply.result as Record<string, any>;
  }
  async function call(name: string, args: object, conversationId?: string) {
    const result = await request(name, args, conversationId);
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  function finish(jobId: string, sessionId?: string) {
    const job = manager.get(jobId)!;
    if (sessionId) job.setSessionId(sessionId);
    job.status = "done";
    job.finished_at_ms = Date.now();
    manager["settleJob"](job);
    job.resolveDone();
    return job;
  }
  const worker = { prompt: "implement", workdir, collab: true, peer_handle: "a" };
  return { server, manager, broker, request, call, finish, starts, rosters, worker, workdir, root, env };
}

for (const size of [2, 3]) {
  test(`StartBatch reserves ${size} peers before dispatch and pins isolated writers including advisors`, async t => {
    const { manager, broker, call, starts, rosters, finish, workdir } = fixture(t);
    const git = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args]);
    git("init", "-q");
    fs.writeFileSync(path.join(workdir, "file.txt"), "original\n");
    git("add", ".");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
    git("config", "core.autocrlf", "false");
    const tasks = [
      { prompt: "one", peer_handle: "a", sandbox: "workspace-write" },
      { prompt: "two", peer_handle: "b", role: "advisor", sandbox: "workspace-write", owned_paths: ["file.txt"] },
      { prompt: "three", peer_handle: "c", sandbox: "read-only" },
    ].slice(0, size);
    const { group_id, peers, job_ids, auto_worktree_applied_ids } = await call("StartBatch", { workdir, collab: true, tasks });
    assert.equal(peers.length, size);
    assert.deepEqual(rosters[0], tasks.map(task => task.peer_handle));
    for (const task of tasks) assert.ok(starts[0]!.prompt.includes("@" + task.peer_handle));
    assert.equal(manager.get(job_ids[0])!.prompt, "one");
    assert.deepEqual(auto_worktree_applied_ids, job_ids.slice(0, 2));
    const bus = (action: string, fields = {}) => call("CollabBus", { group_id, action, ...fields });
    assert.equal((await bus("status")).peers.length, size);
    await bus("post", { to: "all", body: "review" });
    assert.equal((await bus("list_messages")).messages[0].body, "review");
    assert.deepEqual((await bus("list_messages", { after_seq: 1 })).messages, []);
    const a = starts[0]!.worktree!;
    const b = starts[1]!.worktree!;
    assert.ok(a && b && a !== b);
    fs.writeFileSync(path.join(b, "file.txt"), "changed\n");
    finish(job_ids[1]);
    const binding = await broker.createBinding(group_id, "a", job_ids[0], "codex");
    const client = connectCollab("mcp", binding.bootstrapPath);
    t.after(client.close);
    let seq = 0;
    const inspect = async () => await client.call(++seq, "collab_inspect_peer",
      { peer: "b", mode: "read", path: "file.txt" }) as Record<string, unknown>;
    assert.match(JSON.stringify(await inspect()), /changed/);
    const action = (action: string) => call("app_worktree_action", { job_id: job_ids[1], action });
    assert.equal((await action("apply")).applied, true);
    assert.equal((await inspect()).worktree_status, "applied_retained");
    assert.equal((await action("remove")).removed, true);
    assert.equal((await inspect()).error_code, "peer_worktree_unavailable");
    assert.equal(fs.readFileSync(path.join(workdir, "file.txt"), "utf8").replace(/\r\n/g, "\n"), "changed\n");
    finish(job_ids[0]);
    manager.clearFinished();
    assert.ok(fs.existsSync(a));
    assert.equal((await bus("close")).status, "closed");
    assert.equal(broker.hasWorktreePin(a), false);
  });
}

test("roster admits native and protocol collaboration workers", async t => {
  const { call, starts, workdir } = fixture(t);
  const targets = ["acp", "gemini", "qwen", "amp"];
  await call("StartBatch", { collab: true, tasks: targets.map(harness => ({
    harness, prompt: "coordinate", workdir, sandbox: "danger-full-access", peer_handle: harness,
  })) });
  assert.deepEqual(starts.map(prep => prep.backend), targets);
  assert.ok(starts.every(prep => prep.collab && prep.collabPreambleApplied));
});

test("roster validation is atomic and rejects unsupported collaboration targets", async t => {
  const { request, worker, broker, starts } = fixture(t);
  for (const patch of [{ peer_handle: "a" }, { peer_handle: "all" }, { owned_paths: ["../escape"] },
    ...["cursor", "droid", "custom"].map(harness => ({ harness }))]) {
    const result = await request("StartBatch", { collab: true, tasks: [worker, { prompt: "two", ...patch }] });
    assert.equal(result.isError, true, JSON.stringify(patch));
    if ("harness" in patch) assert.match(result.content[0].text, /requires ACP|does not support 'custom'/, patch.harness);
    assert.equal(broker["groups"].size, 0);
    assert.equal(starts.length, 0);
  }
  for (const name of ["StartTask", "RunTask", "ResumeTask"]) {
    assert.equal((await request(name, { ...worker, collab: false })).isError, true);
  }
});

test("authorization follows resolved jobs, sessions and native last across independent turns", async t => {
  const { server, call, request, manager, finish, worker, starts, broker } = fixture(t);
  const { job_id, job } = await call("StartTask", worker);
  const group_id = job.collab_group_id;
  const session_id = "session-123";
  finish(job_id, session_id);
  const resume = { session_id, prompt: "again", async: true };
  for (const [name, args] of [
    ["CollabBus", { action: "status", group_id }], ["StartTask", { ...worker, group_id, peer_handle: "b" }],
    ["ResumeTask", { ...resume, collab: false }], ["ResumeTask", { prompt: "last", workdir: worker.workdir, async: true }],
    ["SteerTask", { job_id, prompt: "stop" }], ["CancelTask", { job_ids: [job_id] }],
    ["WaitTasks", { job_ids: [job_id] }], ["CheckTasks", { job_ids: [job_id] }],
    ["RewindSession", { session_id }], ["ForkSession", { job_id }], ["DeleteSession", { session_id }],
  ] as const) {
    const denied = await request(name, args, "other");
    assert.equal(denied.isError, true, name);
    assert.match(denied.content[0].text, /Unauthorized/, name);
    const spoofed = await server.callTool(name, { ...args, conversation_id: "owner" });
    assert.equal(spoofed.isError, true, name);
  }
  assert.deepEqual((await call("CheckTasks", {}, "other")).jobs, []);
  assert.equal((await call("app_get_job", { job_id }, "other")).job.job_id, job_id);
  assert.equal((await request("CheckTasks", { conversation_id: "owner" }, "other")).isError, true);
  for (const options of [{ collab: false }, {}]) {
    const independent = await call("ResumeTask", { ...resume, ...options });
    assert.equal(independent.job.collab_group_id, undefined);
    assert.equal(starts.at(-1)!.collab, undefined);
    assert.equal(starts.at(-1)!.prompt, "again");
    finish(independent.job_id, session_id);
    assert.equal((await request("CheckTasks", { job_ids: independent.job_ids }, "other")).isError, true);
  }
  const next = await call("ResumeTask", { ...resume, collab: true, owned_paths: ["new"] });
  assert.equal(next.job.collab_group_id, group_id);
  assert.equal(manager.get(next.job_id)!.collab_peer_handle, "a");
  const peer = broker.getGroup(group_id)!.peers.get("a")!;
  assert.deepEqual(peer.ownedPaths, ["new"]);
  assert.deepEqual(peer.jobHistory, [job_id, next.job_id]);
});

test("hook grants are one-shot, stripped before history, and active credentials are redacted", async t => {
  const { server, env, worker, starts, root, manager, finish } = fixture(t);
  const patch = handlePreToolUse({ conversationId: "owner", cwd: worker.workdir, toolCall: { name: "StartTask", args: worker } }, env);
  const args = { ...worker, ...patch.overwrite };
  const nonce = String(patch.overwrite!._collab_grant);
  assert.match(nonce, /^[a-f0-9]{32}$/);
  assert.equal((await server.callTool("StartTask", { ...args, prompt: "changed" })).isError, true);
  const first = await server.callTool("StartTask", args);
  assert.ok(!first.isError, first.content[0]!.text);
  assert.equal((await server.callTool("StartTask", args)).isError, true);
  const id = String(first.structuredContent!.job_id);
  const attempt = await starts[0]!.collab!.acquireAttemptBinding("claude", id);
  const config = JSON.parse(fs.readFileSync(attempt.mcpConfigPath!, "utf8")).mcpServers.harnesses_collab;
  assert.equal(config.command, process.execPath);
  assert.equal(config.args[1], attempt.bootstrapPath);
  assert.equal(config.timeout, 300000);
  assert.equal(attempt.allowedCollabTools!.size, 5);
  const token = JSON.parse(fs.readFileSync(attempt.bootstrapPath, "utf8")).token;
  manager.get(id)!.addEvent("status", "test", token);
  const check = await server.callTool("app_get_job", { job_id: id });
  assert.match(JSON.stringify(check), /REDACTED/);
  finish(id, "session-secret");
  assert.equal(fs.existsSync(attempt.mcpConfigPath!), false);
  manager.persistHistorySoon();
  manager.flushHistory();
  for (const value of [first, starts, check, fs.readFileSync(path.join(root, "history.json"), "utf8")]) {
    assert.ok(!JSON.stringify(value).includes(nonce));
    assert.ok(!JSON.stringify(value).includes(token));
  }
});

test("sync resume releases the session lock for steering while the host waits", { timeout: 5000 }, async t => {
  const { manager, worker, call, finish } = fixture(t);
  const { job_id } = await call("StartTask", worker);
  const session_id = "sync-session";
  finish(job_id, session_id);
  const start = manager.startJob.bind(manager);
  manager.startJob = async (job, prep) => {
    await start(job, prep);
    job.setSessionId(session_id);
    await job.done;
  };
  const pending = call("ResumeTask", { prompt: "continue", session_id, collab: true });
  await new Promise(resolve => setImmediate(resolve));
  const resumed = [...manager.jobs.values()].at(-1)!;
  assert.notEqual(resumed.job_id, job_id);
  await call("SteerTask", { job_id: resumed.job_id, prompt: "queued", mode: "followup" });
  assert.equal(resumed.pendingFollowups.length, 1);
  finish(resumed.job_id);
  assert.equal((await pending).status, "done");
});

test("failed Pi readiness cancels just the misconfigured job", async t => {
  const { broker, worker, manager, call } = fixture(t);
  const { job_id, job } = await call("StartTask", { ...worker, harness: "pi", sandbox: "read-only" });
  const binding = await broker.createBinding(job.collab_group_id, "a", job_id, "pi");
  const client = connectCollab("pi-ext", binding.bootstrapPath);
  t.after(client.close);
  await assert.rejects(client.call(1, "ready", { tools_verified: false, shadowed: ["collab_list_peers"] }));
  assert.ok(binding.revoked);
  assert.equal(manager.get(job_id)!.status, "cancelled");
  assert.match(manager.get(job_id)!.error!, /Collaboration setup failed.*shadowed/);
  assert.equal(broker.getGroup(job.collab_group_id)!.status, "active");
});

test("injected manager runs two local processes with bound attempts and tracks their returned sessions", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-process-"));
  const env = { HARNESSES_DATA_DIR: root, CODEX_CLI_PATH: process.execPath };
  const manager = new JobManager({ env, maxWorkers: 2 });
  const server = new OrchestratorServer({ env, manager, trustedConversationId: "owner" });
  t.after(async () => {
    await server.shutdownAndWait();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const start = manager.startJob.bind(manager);
  const paths: string[] = [];
  manager.startJob = (job, prep) => {
    prep.bidirectional = undefined;
    prep.createCommand = (_, binding) => {
      assert.ok(binding);
      paths.push(binding.bootstrapPath);
      assert.ok(fs.existsSync(binding.bootstrapPath));
      const events = [
        { type: "thread.started", thread_id: "session-" + binding.peerHandle },
        { type: "item.completed", item: { type: "agent_message", text: "complete" } },
        { type: "turn.completed" },
      ];
      return [process.execPath, "-e", "for (const event of " + JSON.stringify(events) + ") console.log(JSON.stringify(event))"];
    };
    return start(job, prep);
  };
  const batch = await server.callTool("StartBatch", { collab: true, workdir: root, auto_worktree: false,
    tasks: [{ prompt: "one", peer_handle: "a" }, { prompt: "two", peer_handle: "b" }] });
  assert.ok(!batch.isError, batch.content[0]!.text);
  const groupId = String(batch.structuredContent!.group_id);
  await Promise.all([...manager.jobs.values()].map(job => job.done));
  const broker = server["collabBroker"];
  for (const handle of ["a", "b"]) {
    assert.equal(broker.getGroup(groupId)!.peers.get(handle)!.logicalStatus, "done");
    assert.deepEqual(broker.getSessionProvenance("session-" + handle),
      { scope: "codex", sessionId: "session-" + handle, groupId, peerHandle: handle, conversationId: "owner" });
  }
  assert.equal(paths.length, 2);
  assert.ok(paths.every(file => !fs.existsSync(file)));
});

test("queued replacement, failed followup and a new group after closure preserve peer ownership", async t => {
  const { call, manager, worker, broker, finish, starts, request } = fixture(t);
  const { job_id, job } = await call("StartTask", worker);
  const group_id = job.collab_group_id;
  const peer = broker.getGroup(group_id)!.peers.get("a")!;
  manager.get(job_id)!.status = "queued";
  const next = await call("SteerTask", { job_id, mode: "interrupt", prompt: "updated" });
  assert.equal(next.job.collab_group_id, group_id);
  assert.equal(peer.currentJobId, next.job_id);
  assert.equal(starts.at(-1)!.prompt.split("You are @a").length, 2);
  await call("SteerTask", { job_id: next.job_id, mode: "followup", prompt: "needs a session" });
  finish(next.job_id);
  assert.equal(peer.logicalStatus, "done");
  assert.equal(peer.transitionLeaseTimer, null);
  const session_id = "moved-session";
  manager.get(next.job_id)!.setSessionId(session_id);
  const resume = { session_id, async: true, prompt: "resume", collab: true };
  assert.equal((await request("ResumeTask", { ...resume, peer_handle: "different" })).isError, true);
  await call("CollabBus", { action: "close", group_id });
  const moved = await call("ResumeTask", resume);
  assert.notEqual(moved.job.collab_group_id, group_id);
  assert.equal(broker.getSessionProvenance(session_id)!.groupId, moved.job.collab_group_id);
});

test("steering and queued followups transition the same peer without terminating sibling waits", async t => {
  const { manager, broker, call, finish, worker } = fixture(t);
  const { job_ids, group_id } = await call("StartBatch", { collab: true, auto_worktree: false,
    tasks: [worker, { ...worker, peer_handle: "b" }] });
  const peer = broker.getGroup(group_id)!.peers.get("a")!;
  const transitions = t.mock.method(broker, "markPeerTransitioning");
  const wait = broker.waitMessage(group_id, "b", { from: "a", timeout_seconds: 5 });
  manager.get(job_ids[0])!.setSessionId("steer-session");
  const next = await call("SteerTask", { job_id: job_ids[0], mode: "interrupt", prompt: "replace" });
  assert.equal(peer.currentJobId, next.job_id);
  manager.get(next.job_id)!.setSessionId("steer-session");
  await call("SteerTask", { job_id: next.job_id, mode: "followup", prompt: "follow up" });
  finish(next.job_id);
  assert.equal(transitions.mock.callCount(), 2);
  assert.equal(peer.jobHistory.length, 3);
  assert.equal(peer.logicalStatus, "running");
  broker.sendMessage(group_id, "a", { to: "b", body: "ready" });
  assert.equal((await wait).reason, "message");
});

test("rewind clears observation, forks are independent and closed journals survive until last deletion", async t => {
  const { manager, broker, call, worker, env, finish, root } = fixture(t);
  const session_id = "rewind-session";
  const { job_ids, group_id } = await call("StartBatch", { collab: true, auto_worktree: false,
    tasks: [{ ...worker, harness: "claude" }, { ...worker, peer_handle: "b" }] });
  const dir = path.join(env.CLAUDE_CONFIG_DIR, "projects", worker.workdir.replace(/[^A-Za-z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, session_id + ".jsonl"), ["user", "assistant", "user"].map(type =>
    JSON.stringify({ type, sessionId: session_id, message: { role: type, content: "test" } })).join("\n") + "\n");
  const msg = broker.coordinatorPost(group_id, { to: "a", body: "check" });
  broker.readMailbox(group_id, "a");
  broker.readMailbox(group_id, "a", { ack_seqs: [msg.seq] });
  assert.equal(msg.recipients.a!.observation, "acknowledged");
  finish(job_ids[0], session_id);
  finish(job_ids[1], "second-session");
  await call("RewindSession", { session_id, mode: "to_line", to_line: 2 });
  assert.equal(msg.recipients.a!.observation, "unread");
  for (const fields of [{}, { prompt: "fork", async: true }]) {
    const fork = await call("ForkSession", { session_id, ...fields });
    assert.ok(!manager.sessions.get(fork.new_session_id)!.collab_group_id);
    assert.equal(manager.get(fork.job_id)!.collab_group_id, null);
  }
  const journal = path.join(root, "collab", group_id + ".jsonl");
  await call("CollabBus", { group_id, action: "close" });
  await call("DeleteSession", { session_id, delete_cli_files: false });
  assert.equal(fs.existsSync(journal), true);
  await call("DeleteSession", { session_id: "second-session", delete_cli_files: false });
  assert.equal(fs.existsSync(journal), false);
});

test("host cancellation targets the synchronous job alone and disabled history leaves no journal", async t => {
  const { manager, broker, server, call, worker, root } = fixture(t, false);
  const { job_id, job } = await call("StartTask", worker);
  const group_id = job.collab_group_id;
  broker.coordinatorPost(group_id, { to: "all", body: "hello" });
  manager.startJob = job => job.done.then(() => {});
  const result = server.handleMessage({ jsonrpc: "2.0", id: 42, method: "tools/call",
    params: { name: "RunTask", arguments: { ...worker, group_id, peer_handle: "b" }, _meta: { conversationId: "owner" } } });
  const group = broker.getGroup(group_id)!;
  const target = group.peers.get("b")!.currentJobId!;
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } });
  await result;
  assert.equal(manager.get(target)!.status, "cancelled");
  assert.equal(manager.get(job_id)!.status, "running");
  assert.equal(group.status, "active");
  assert.equal(fs.existsSync(path.join(root, "collab")), false);
});

test("transcript stems and filenames cannot delete another conversation's Codex or Pi session", async t => {
  const { env, worker, call, request, manager } = fixture(t);
  for (const backend of ["codex", "pi"] as const) {
    const id = backend + "-protected-id";
    const stem = backend === "codex" ? "rollout-2026-01-02T03-04-05.123Z-" + id : "2026-01-02T03-04-05Z_" + id;
    const dir = path.join(backend === "codex" ? env.CODEX_HOME : env.PI_CODING_AGENT_DIR, "sessions", "project");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, stem + ".jsonl");
    fs.writeFileSync(file, "{}\n");
    const { job_id } = await call("StartTask", { ...worker, harness: backend, sandbox: "read-only" });
    manager.get(job_id)!.setSessionId(id);
    assert.equal(locateCliTranscript(backend, id, { env })?.path, file);
    assert.equal(locateCliTranscript(backend, stem, { env }), null);
    for (const session_id of [stem, stem + ".jsonl", id + ".jsonl.zst", id + ".jsonl.zstd"]) {
      const denied = await request("DeleteSession", { backend, session_id }, "other");
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /canonical session_id/);
      assert.equal(fs.readFileSync(file, "utf8"), "{}\n");
    }
    assert.equal(manager.get(job_id)!.status, "running");
  }
  const numericUuid = "01990000-1234-7234-a234-123456789abc";
  const shortened = "1234-7234-a234-123456789abc";
  const codexDir = path.join(env.CODEX_HOME, "sessions", "2025", "08", "31");
  fs.mkdirSync(codexDir, { recursive: true });
  const numericFile = path.join(codexDir, `rollout-2025-08-31T12-00-28-${numericUuid}.jsonl`);
  fs.writeFileSync(numericFile, "{}\n");
  const { job_id: numericJobId } = await call("StartTask", { ...worker, harness: "codex", sandbox: "read-only" });
  manager.get(numericJobId)!.setSessionId(numericUuid);
  assert.equal(locateCliTranscript("codex", numericUuid, { env })?.path, numericFile);
  assert.equal(locateCliTranscript("codex", shortened, { env }), null);
  await request("DeleteSession", { backend: "codex", session_id: shortened }, "other");
  assert.equal(fs.readFileSync(numericFile, "utf8"), "{}\n");
  const zStampFile = path.join(codexDir, `rollout-2025-08-31T12-00-28-123Z-${numericUuid}.jsonl`);
  fs.writeFileSync(zStampFile, "{}\n");
  assert.equal(locateCliTranscript("codex", numericUuid, { env })?.path !== undefined, true);
  assert.equal(locateCliTranscript("codex", shortened, { env }), null);
});

test("Pi prefixes are authorized before dispatch and resolved against tracked and native IDs", async t => {
  const { worker, call, request, starts, finish, env } = fixture(t);
  const pi = { ...worker, harness: "pi", sandbox: "read-only" };
  const sessionId = "PiSession-12345";
  finish((await call("StartTask", pi)).job_id, sessionId);
  const resume = { harness: "pi", prompt: "continue", async: true, sandbox: "read-only" };
  const dir = path.join(env.PI_CODING_AGENT_DIR, "sessions", "--repo--");
  fs.mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, "2026-01-02T00-00-00_" + sessionId + ".jsonl");
  fs.writeFileSync(transcript, "{}\n");
  for (const session_id of [transcript, path.basename(transcript), "session.jsonl.zstd", "../session", "a\\b", "a\0b"]) {
    const denied = await request("ResumeTask", { ...resume, session_id }, "other");
    assert.match(denied.content[0].text, /unsafe/);
  }
  const short = { ...resume, session_id: "PiSession" };
  assert.match((await request("ResumeTask", short, "other")).content[0].text, /Unauthorized/);
  assert.match((await request("DeleteSession", { session_id: "PiSession", backend: "pi" }, "other")).content[0].text, /Unauthorized/);
  const result = await call("ResumeTask", short);
  const prep = starts.at(-1)!;
  assert.equal(prep.resumeSessionId, sessionId);
  const command = prep.createCommand(null);
  assert.equal(command[command.indexOf("--session") + 1], sessionId);
  finish(result.job_id, sessionId);
  fs.writeFileSync(path.join(dir, "PiSession-99999.jsonl"), "{}\n");
  assert.match((await request("ResumeTask", short)).content[0].text, /Ambiguous Pi session_id prefix/);
  assert.match((await request("ResumeTask", short, "other")).content[0].text, /Unauthorized/);
  assert.equal(starts.length, 2);
  await call("ResumeTask", { ...resume, session_id: "PiSession-9" });
  assert.equal(starts.at(-1)!.resumeSessionId, "PiSession-99999");
});

test("Windows names share ownership and resolve to the original spelling", { skip: process.platform !== "win32" }, async t => {
  const { worker, call, request, finish, starts } = fixture(t);
  const id = "Case-Sensitive";
  finish((await call("StartTask", worker)).job_id, id);
  const args = { session_id: id.toLowerCase(), prompt: "go", async: true };
  for (const name of ["ResumeTask", "RewindSession", "ForkSession", "DeleteSession"]) {
    const result = await request(name, args, "other");
    assert.match(result.content[0].text, /Unauthorized/, name);
  }
  await call("ResumeTask", args);
  assert.equal(starts.at(-1)!.resumeSessionId, id);
});

test("Windows transcript discovery matches case variants in native stores", { skip: process.platform !== "win32" }, t => {
  const { root } = fixture(t);
  const files = {
    codex: ".codex/sessions/rollout-2026-01-01T00-00-00-MixedId.jsonl",
    pi: ".pi/agent/sessions/project/20260101_MixedId.jsonl",
    claude: ".claude/projects/project/MixedId.jsonl",
    dsh: ".dsh/sessions/project/session-MixedId.jsonl",
    gemini: ".gemini/tmp/project/chats/session-MixedId.json",
    qwen: ".qwen/projects/project/MixedId.jsonl",
    copilot: ".copilot/session-state/MixedId/events.jsonl",
    kimi: ".kimi/sessions/MixedId/wire.jsonl",
    droid: ".factory/sessions/MixedId.jsonl",
    cursor: ".cursor/projects/project/agent-transcripts/MixedId.jsonl",
    goose: ".local/share/goose/sessions/MixedId.jsonl",
  };
  for (const [backend, relative] of Object.entries(files)) {
    const expected = path.join(root, relative);
    fs.mkdirSync(path.dirname(expected), { recursive: true });
    fs.writeFileSync(expected, "{}\n");
    const located = locateCliTranscript(backend, "mixedid", { home: root, env: {} });
    assert.ok(located, backend);
    assert.equal(fs.realpathSync.native(located.path), fs.realpathSync.native(expected), backend);
  }
});

test("native Pi continuation checks aliases and pins the latest ordinary session", async t => {
  const { worker, call, request, finish, starts, server } = fixture(t);
  const config = server.configStore.getConfig();
  config.harnesses.pi2 = { ...config.harnesses.pi!, id: "pi2", displayName: "Pi alias", userAdded: true };
  server.configStore.save(config);
  const pi = { harness: "pi", sandbox: "read-only", workdir: worker.workdir };
  const first = await call("StartTask", { ...worker, ...pi });
  finish(first.job_id, "pi-protected");
  const resume = { ...pi, harness: "pi2", prompt: "continue", async: true };
  assert.match((await request("ResumeTask", resume, "other")).content[0].text, /Unauthorized/);
  const ordinary = await call("StartTask", { ...pi, prompt: "second" }, "other");
  finish(ordinary.job_id, "pi-independent");
  await call("ResumeTask", resume, "other");
  const prep = starts.at(-1)!;
  assert.equal(prep.resumeSessionId, "pi-independent");
  assert.equal(prep.createCommand(null).includes("--continue"), false);
});

test("a protected Codex namespace fails closed when the target directory has no known session", async t => {
  const { worker, call, request, finish, root } = fixture(t);
  finish((await call("StartTask", worker)).job_id, "codex-protected");
  const denied = await request("ResumeTask", { prompt: "continue", async: true, workdir: root }, "other");
  assert.match(denied.content[0].text, /explicit session_id/);
});

test("independent resume remains protected after its parent is evicted from persisted history", async t => {
  const { worker, manager, call, finish, env } = fixture(t);
  const parent = await call("StartTask", worker);
  const session_id = "private-session";
  const base = Date.now();
  finish(parent.job_id, session_id).finished_at_ms = base;
  const resumed = await call("ResumeTask", { prompt: "next", session_id, collab: false, async: true });
  const job = manager.get(resumed.job_id)!;
  assert.equal(job.collab_group_id, null);
  assert.equal(job.protected_collab_group_id, parent.job.collab_group_id);
  for (let i = 0; i < 50; i++) {
    const unrelated = manager.createJob({ backend: "codex", model: "other", prompt: "other", label: null,
      reasoning_effort: null, workdir: worker.workdir });
    finish(unrelated.job_id).finished_at_ms = base + i + 1;
  }
  finish(resumed.job_id, session_id).finished_at_ms = base + 51;
  manager.persistHistorySoon();
  manager.flushHistory();
  const restored = new OrchestratorServer({ env, trustedConversationId: "other", disableLiveSignals: true });
  try {
    assert.equal(restored.manager.jobs.size, 50);
    assert.ok(!restored.manager.get(parent.job_id));
    assert.ok(restored.manager.get(resumed.job_id));
    const check = await restored.callTool("CheckTasks", { job_ids: [resumed.job_id] });
    assert.equal(check.isError, true);
    assert.match(check.content[0]!.text, /Unauthorized/);
  } finally {
    restored.shutdown();
  }
});

test("trusted host spends the submitted grant even when the dispatched fields changed", async t => {
  const { worker, env, server, call } = fixture(t);
  for (const prompt of [worker.prompt, "edited"]) {
    const patch = handlePreToolUse({ conversationId: "owner", cwd: worker.workdir,
      toolCall: { name: "StartTask", args: worker } }, env);
    assert.ok(patch.overwrite?._collab_grant);
    const original = { ...worker, ...patch.overwrite };
    await call("StartTask", { ...original, prompt });
    const replay = await server.callTool("StartTask", original);
    assert.equal(replay.isError, true);
    assert.match(replay.content[0]!.text, /trusted conversation_id/);
  }
});

test("server propagates a single collab preamble through opted-in fallback", async t => {
  const { worker, server, call, starts } = fixture(t);
  const config = server.configStore.getConfig();
  config.policy.autoFallback = true;
  config.fallbackExecutionProfile = "claude-sonnet";
  server.configStore.save(config);
  await call("StartTask", { ...worker, harness: "codex", model: "codex-default", sandbox: "read-only" });
  const primary = starts[0]!;
  const fallback = primary.fallbackPrep?.();
  assert.ok(fallback);
  assert.equal(fallback.prompt, primary.prompt);
  assert.equal(fallback.prompt.split("You are @a").length, 2);
  assert.equal(fallback.displayPrompt, worker.prompt);
});

test("server reevaluates blocked mailbox waits on semaphore resize and release", { timeout: 5000 }, async t => {
  const { worker, manager, broker, call } = fixture(t);
  const { job_id, job } = await call("StartTask", worker);
  const group = job.collab_group_id;
  broker.registerPeer(group, { handle: "b", jobId: "queued" });
  const slots = manager.semaphore;
  slots.setMax(2);
  const release = await slots.acquire(undefined, job_id);
  const ordinary = await slots.acquire(undefined, "ordinary");
  const pending = slots.acquire(undefined, "queued");
  const wait = broker.waitMessage(group, "a", { from: "b" });
  assert.ok(broker.getGroup(group)!.peers.get("a")!.activeWaiter);
  slots.setMax(1);
  ordinary();
  assert.equal((await wait).reason, "slot_starvation");
  release();
  (await pending)();
});

test("two retry sessions cannot claim or rewrite the same live peer", async t => {
  const { manager, worker, broker, call, request, finish, root, starts } = fixture(t);
  const { job_id, job } = await call("StartTask", worker);
  manager.get(job_id)!.setSessionId("S1");
  finish(job_id, "S2");
  const resume = { prompt: "retry", collab: true, async: true };
  const [first, second] = await Promise.all([
    request("ResumeTask", { ...resume, session_id: "S1", owned_paths: ["first"] }),
    request("ResumeTask", { ...resume, session_id: "S2", owned_paths: ["second"], workdir: root }),
  ]);
  assert.ok(!first.isError, first.content[0].text);
  assert.match(second.content[0].text, /Peer @a already has an active job/);
  const peer = broker.getGroup(job.collab_group_id)!.peers.get("a")!;
  assert.deepEqual(peer.ownedPaths, ["first"]);
  assert.equal(peer.pinnedRoot, fs.realpathSync(worker.workdir));
  const stale = await request("SteerTask", { job_id, mode: "interrupt", prompt: "retry older turn" });
  assert.match(stale.content[0].text, /Peer @a already has an active job/);
  assert.equal(peer.currentJobId, first.structuredContent.job_id);
  assert.equal(starts.length, 2);
  assert.equal(manager.jobs.size, 2);
});

test("a synchronous resume cancelled behind a lock never dispatches", async t => {
  const { worker, manager, server, call, finish } = fixture(t);
  const session_id = "locked";
  finish((await call("StartTask", worker)).job_id, session_id);
  const keys = server["resolvePeerLockKeys"](session_id);
  let release!: () => void;
  const held = server["withOperationLocks"](keys, () => new Promise<void>(resolve => { release = resolve; }));
  const pending = server.handleMessage({ jsonrpc: "2.0", id: 99, method: "tools/call",
    params: { name: "ResumeTask", arguments: { session_id, collab: true, prompt: "continue" },
      _meta: { conversationId: "owner" } } });
  await server.handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } });
  release();
  await held;
  const reply = await pending;
  assert.match(JSON.stringify(reply), /cancelled/i);
  assert.equal(manager.jobs.size, 1);
  assert.equal(server["sessionOpLocks"].size, 0);
});

test("collaboration rejects Git administrative roots and a batch group without opt-in", async t => {
  const { worker, call, request, starts } = fixture(t);
  execFileSync("git", ["-C", worker.workdir, "init", "-q"]);
  const denied = await request("StartTask", { ...worker, workdir: path.join(worker.workdir, ".git") });
  assert.match(denied.content[0].text, /Git administrative/);
  const { job } = await call("StartTask", worker);
  const batch = await request("StartBatch", { group_id: job.collab_group_id, tasks: [{ prompt: "other" }] });
  assert.match(batch.content[0].text, /require collab: true/);
  assert.equal(starts.length, 1);
});

test("closing a group after the last deletion removes its journal", async t => {
  const { worker, call, broker, finish, root } = fixture(t);
  const { job_id, job } = await call("StartTask", worker);
  const group_id = job.collab_group_id;
  finish(job_id, "closed-last");
  broker.coordinatorPost(group_id, { to: "a", body: "review" });
  const journal = path.join(root, "collab", group_id + ".jsonl");
  await call("DeleteSession", { session_id: "closed-last", delete_cli_files: false });
  assert.ok(fs.existsSync(journal));
  await call("CollabBus", { action: "close", group_id });
  assert.ok(!fs.existsSync(journal));
});

test("session 1 isolates harness owners and rejects ambiguous or conflicting access", async t => {
  const { manager, broker, worker, call, request, finish } = fixture(t);
  const start = async (harness: string, owner: string) =>
    finish((await call("StartTask", { ...worker, harness }, owner)).job_id, "1");
  const first = await start("codex", "owner");
  const second = await start("claude", "other");
  assert.equal(manager.sessions.getAll("1").length, 2);
  assert.equal(manager.sessions.get("1"), undefined);
  assert.equal(broker.getSessionProvenance("1", " CODEX ")?.conversationId, "owner");
  assert.equal(broker.getSessionProvenance("1", "claude")?.conversationId, "other");
  assert.throws(() => broker.getSessionProvenance("1"), /Ambiguous/);
  for (const [job, owner, foreign] of [[first, "owner", "other"], [second, "other", "owner"]] as const) {
    const args = { job_ids: [job.job_id] };
    await call("CheckTasks", args, owner);
    assert.equal((await request("WaitTasks", args, foreign)).isError, true);
    assert.equal((await request("CancelTask", args, foreign)).isError, true);
  }
  const resume = { prompt: "again", session_id: "1", async: true };
  for (const tool of ["ResumeTask", "ForkSession", "RewindSession", "DeleteSession"]) {
    const args = tool === "ResumeTask" ? resume : { session_id: "1" };
    assert.match((await request(tool, args)).content[0].text, /Ambiguous/);
    assert.match((await request(tool, { ...args, harness: "claude" })).content[0].text, /Unauthorized/);
  }
  const conflict = await start("codex", "other");
  assert.equal(conflict.session_id, null);
  assert.notEqual(conflict.protected_collab_group_id, first.collab_group_id);
  assert.equal(manager.sessions.get("1", "codex")?.collab_group_id, first.collab_group_id);
  finish((await call("ResumeTask", { ...resume, harness: "codex" })).job_id, "1");
  await call("DeleteSession", { harness: "codex", session_id: "1", delete_cli_files: false });
  assert.equal(manager.sessions.has("1", "codex"), false);
  assert.equal(manager.sessions.get("1")?.conversation_id, "other");
  assert.ok(manager.get(second.job_id));
});

test("explicit Pi aliases protect full IDs, prefixes, locks and active work in the same native directory", async t => {
  const { server, worker, call, request, finish, manager, starts } = fixture(t);
  const config = server.configStore.getConfig();
  config.harnesses["pi-alt"] = { ...config.harnesses.pi!, id: "pi-alt", displayName: "Pi alias", userAdded: true };
  server.configStore.save(config);
  const pi = { harness: "pi", sandbox: "read-only" };
  const { job_id, job } = await call("StartTask", { ...worker, ...pi });
  const session_id = "PiShared-123456";
  manager.get(job_id)!.setSessionId(session_id);
  const alias = { session_id, harness: "pi-alt" };
  const resume = { ...alias, async: true, prompt: "resume", sandbox: "read-only" };
  for (const id of [session_id, "PiShared"]) {
    assert.match((await request("ResumeTask", { ...resume, session_id: id }, "other")).content[0].text, /Unauthorized/);
  }
  for (const name of ["ForkSession", "RewindSession", "DeleteSession"]) {
    assert.match((await request(name, alias, "other")).content[0].text, /Unauthorized/);
  }
  assert.match((await request("ResumeTask", resume)).content[0].text, /active job/);
  assert.match((await request("DeleteSession", { ...alias, delete_cli_files: false })).content[0].text, /active job/);
  assert.ok(server["resolvePeerLockKeys"](session_id, null, null, "pi-alt").includes("peer:" + job.collab_group_id + ":a"));
  finish(job_id);
  const resumed = await call("ResumeTask", { ...resume, collab: true });
  assert.equal(resumed.job.collab_group_id, job.collab_group_id);
  assert.equal(resumed.job.collab_peer_handle, "a");
  assert.equal(starts.at(-1)?.harness_id, "pi-alt");
  finish(resumed.job_id, session_id);
  assert.equal(manager.sessions.get(session_id, "pi-alt")?.collab_group_id, job.collab_group_id);
});

test("transcript routing rejects backend and harness overrides before authorization or local deletion", async t => {
  const { call, request, worker, finish, manager, server } = fixture(t);
  const first = finish((await call("StartTask", { ...worker, harness: "codex" })).job_id, "1");
  const second = finish((await call("StartTask", { ...worker, harness: "claude" }, "other")).job_id, "1");
  for (const conflict of [
    { job_id: first.job_id, backend: "claude" },
    { job_id: first.job_id, harness: "claude" },
    { session_id: "1", harness: "codex", backend: "claude" },
  ]) {
    assert.throws(() => server["resolveSessionOperationContext"](conflict), /conflicts/);
    for (const name of ["ForkSession", "RewindSession", "DeleteSession"]) {
      const args = name === "DeleteSession" ? { ...conflict, delete_cli_files: false } : conflict;
      assert.match((await request(name, args)).content[0].text, /conflicts/);
    }
  }
  const ctx = server["resolveSessionOperationContext"]({ job_id: first.job_id, harness: "CODEX", backend: "Codex" });
  assert.equal(ctx.backend, "codex");
  assert.ok(manager.get(first.job_id));
  assert.ok(manager.get(second.job_id));
});

test("transcript authorization checks the resolved backend even with a separate alias store", async t => {
  const { server, worker, root, call, finish, request } = fixture(t);
  const config = server.configStore.getConfig();
  config.harnesses.alt = { ...config.harnesses.claude!, id: "alt", displayName: "Alt", userAdded: true,
    env: { CLAUDE_CONFIG_DIR: path.join(root, "separate") } };
  server.configStore.save(config);
  finish((await call("StartTask", { ...worker, harness: "claude" }, "other")).job_id, "1");
  const alias = { session_id: "1", harness: "alt" };
  assert.equal(server["collabOwner"](undefined, "1", "alt"), null);
  assert.match((await request("DeleteSession", { ...alias, delete_cli_files: false })).content[0].text, /Unauthorized/);
});

test("same-owner protected records require a harness without live jobs or provenance", async t => {
  const { manager, request, server } = fixture(t);
  for (const backend of ["codex", "claude"] as const) {
    manager.sessions.set("1", { backend, model: "m", conversation_id: "owner", collab_group_id: "group" });
  }
  assert.equal(manager.sessions.get("1"), undefined);
  assert.equal(manager.sessions.delete("1"), false);
  assert.equal(server["collabOwner"](undefined, "1", "codex"), "owner");
  for (const name of ["ResumeTask", "RewindSession", "ForkSession", "DeleteSession"]) {
    const args = name === "ResumeTask" ? { session_id: "1", prompt: "again", async: true } : { session_id: "1" };
    assert.match((await request(name, args)).content[0].text, /Ambiguous session_id/);
  }
});

test("AGY_CONVERSATION_ID alone authorizes grant-free hook dispatch and records the same owner", async t => {
  const { env, worker, server } = fixture(t, false, { AGY_CONVERSATION_ID: " owner " });
  const hook = handlePreToolUse({ conversationId: "owner", cwd: worker.workdir,
    toolCall: { name: "StartTask", args: worker } }, env);
  assert.equal(hook.overwrite?._collab_grant, undefined);
  const reply = await server.callTool("StartTask", { ...worker, ...hook.overwrite });
  assert.ok(!reply.isError, reply.content[0]!.text);
  assert.equal(server.manager.get(String(reply.structuredContent!.job_id))?.conversation_id, "owner");
  const ordinary = await server.callTool("StartTask", { prompt: "ordinary", workdir: worker.workdir });
  assert.equal(server.manager.get(String(ordinary.structuredContent!.job_id))?.conversation_id, "owner");
});

test("tracked jobs alone retain protected scope ambiguity and detect conflicting alias owners", t => {
  const { manager, server, worker } = fixture(t);
  const config = server.configStore.getConfig();
  config.harnesses.alt = { ...config.harnesses.pi!, id: "alt", displayName: "Alias", userAdded: true };
  server.configStore.save(config);
  for (const harness_id of ["pi", "alt"]) {
    const job = manager.createJob({ ...worker, backend: "pi", harness_id, model: "m", label: null,
      reasoning_effort: null, conversation_id: "owner", protected_collab_group_id: "group" });
    job.session_id = "1";
    job.status = "done";
  }
  assert.throws(() => server["collabOwner"](undefined, "1"), /Ambiguous session_id/);
  assert.equal(server["collabOwner"](undefined, "1", "alt"), "owner");
  manager.sessions.set("1", { backend: "pi", model: "m", conversation_id: "other", collab_group_id: "other-group" });
  assert.throws(() => server["collabOwner"](undefined, "1", "alt"), /Ambiguous session_id/);
});

test("independent ACP scripts can each own session 1 while identical aliases share authorization", async t => {
  const { server, root, worker, call, request, finish } = fixture(t);
  const config = server.configStore.getConfig();
  for (const id of ["acp-a", "acp-b", "acp-alias"]) {
    const script = path.join(root, id === "acp-b" ? "agent-b.js" : "agent-a.js");
    config.harnesses[id] = {
      id, displayName: id, type: "acp", enabled: true, userAdded: true,
      command: process.execPath, extraArgs: [script], env: { XDG_DATA_HOME: root },
    };
  }
  server.configStore.save(config);
  const start = async (harness: string, owner: string) =>
    finish((await call("StartTask", { ...worker, harness, sandbox: "read-only" }, owner)).job_id, "1");
  assert.equal(server["namespaceForScope"]("ACP-A"), server["namespaceForScope"]("acp-alias"));
  const a = await start("acp-a", "conv-a");
  const b = await start("acp-b", "conv-b");
  const resume = { session_id: "1", prompt: "continue", async: true };
  for (const [job, owner, other] of [[a, "conv-a", "conv-b"], [b, "conv-b", "conv-a"]] as const) {
    const ids = { job_ids: [job.job_id] };
    for (const args of [ids, {}]) {
      const { jobs } = await call("CheckTasks", args, owner);
      assert.deepEqual(jobs.map((entry: { job_id: string }) => entry.job_id), [job.job_id]);
    }
    assert.match((await request("CheckTasks", ids, other)).content[0].text, /Unauthorized/);
    const qualified = { ...resume, harness: job.harness_id };
    assert.match((await request("ResumeTask", qualified, other)).content[0].text, /Unauthorized/);
    const resumed = await call("ResumeTask", qualified, owner);
    assert.equal(finish(resumed.job_id, "1").harness_id, job.harness_id);
  }
  assert.match((await request("ResumeTask", resume, "conv-a")).content[0].text, /Ambiguous session_id/);
  const alias = { ...resume, harness: "acp-alias" };
  assert.match((await request("ResumeTask", alias, "conv-b")).content[0].text, /Unauthorized/);
  await call("ResumeTask", alias, "conv-a");
});

test("ACP and custom namespaces include executable, arguments, storage roots and fallback IDs", t => {
  const { server, root } = fixture(t);
  const namespace = server["resolveNativeSessionNamespace"].bind(server);
  for (const type of ["acp", "custom"] as const) {
    const base = { type, command: "agent-a", args: ["worker.js"] };
    assert.notEqual(namespace(base), namespace({ ...base, command: "agent-b" }));
    assert.notEqual(namespace(base), namespace({ ...base, args: ["other.js"] }));
    assert.equal(namespace(base), namespace({ ...base, id: "alias", command: " agent-a ", args: ["./worker.js"] }));
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "APPDATA", "LOCALAPPDATA"]) {
      assert.notEqual(namespace(base), namespace({ ...base, env: { [key]: root } }), key);
    }
    assert.notEqual(server["namespaceForScope"]("missing-a", type), server["namespaceForScope"]("missing-b", type));
  }
});

test("PATH-resolved node and absolute Node ACP aliases share session ownership", async t => {
  const { server, root, worker, call, request, finish } = fixture(t);
  const config = server.configStore.getConfig();
  for (const [id, command] of [["absolute", process.execPath], ["bare", "node"]] as const) {
    config.harnesses[id] = {
      id, displayName: id, type: "acp", enabled: true, userAdded: true, command,
      extraArgs: [path.join(root, "agent.js")], env: { PATH: path.dirname(process.execPath) },
    };
  }
  server.configStore.save(config);
  const started = await call("StartTask", { ...worker, harness: "absolute", sandbox: "read-only" });
  finish(started.job_id, "1");
  const resume = { harness: "bare", session_id: "1", prompt: "continue", async: true };
  assert.match((await request("ResumeTask", resume, "other")).content[0].text, /Unauthorized/);
  assert.equal(server["namespaceForScope"]("bare"), server["namespaceForScope"]("absolute"));
  await call("ResumeTask", resume);
});

test("custom namespaces normalize launch and resume templates and distinguish resume scripts", t => {
  const { server } = fixture(t);
  const namespace = server["resolveNativeSessionNamespace"].bind(server);
  const base = { type: "custom" as const, command: process.execPath, argsTemplate: ["start.js", "{prompt}"] };
  const first = namespace({ ...base, resumeArgsTemplate: ["resume.js", "{session_id}"] });
  assert.notEqual(first, namespace({ ...base, resumeArgsTemplate: ["other.js", "{session_id}"] }));
  assert.equal(first, namespace({
    ...base, argsTemplate: ["./start.js", "{prompt}"], resumeArgsTemplate: ["./resume.js", "{session_id}"],
  }));
});
