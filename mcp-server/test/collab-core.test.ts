import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  canonicalizeArgs, COLLAB_GRANT_TTL_MS, consumeCollabGrant, hashCanonicalArgs,
  issueCollabGrant, resolveCollabGrantsDir,
} from "../src/collab-grants.ts";
import { connectCollab } from "../src/collab-mcp.ts";
import { JobManager } from "../src/jobs.ts";
import { normalizeSessionKey, SessionStore } from "../src/sessions.ts";
import { Semaphore } from "../src/semaphore.ts";
import {
  CollabBroker, COLLAB_TOOL_NAMES, derivePeerHandle, isValidGroupId, isValidPeerHandle,
  validateOwnedPaths, validateWaitTimeoutSeconds, type CollabBrokerOptions, type CollabProcessBinding,
} from "../src/collab.ts";
import collabPiExtension, { type PiExtensionApi } from "../src/collab-pi-ext.ts";

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ho-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t: TestContext, options: Partial<CollabBrokerOptions> = {}) {
  const dataDir = temp(t);
  const broker = new CollabBroker({ dataDir, ...options });
  t.after(() => broker.close());
  const group = broker.createGroup("conversation");
  const id = group.groupId;
  const peers = ["a", "b", "c", "d"].map(handle => {
    const peer = broker.registerPeer(id, { handle, jobId: handle, pinnedRoot: dataDir });
    broker.markPeerRunning(id, handle);
    return peer;
  });
  const journal = path.join(dataDir, "collab", id + ".jsonl");
  return { broker, dataDir, group, id, journal, a: peers[0]!, b: peers[1]!, c: peers[2]! };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for condition");
}

test("canonical JSON orders nested keys including numeric strings and strips only the root nonce", () => {
  const args = { z: undefined, _collab_grant: "old", b: [undefined, { _collab_grant: 1 }], a: { 2: 2, 10: 10 } };
  assert.equal(canonicalizeArgs(args), '{"a":{"10":10,"2":2},"b":[null,{"_collab_grant":1}]}');
  assert.equal(hashCanonicalArgs(args), hashCanonicalArgs({ a: args.a, b: args.b }));
});

test("grants bind tool, conversation and arguments, consume once and prune corrupt or expired files", t => {
  const env = { PLUGIN_DATA: temp(t) };
  const request = { env, conversationId: "abc", tool: "StartTask", args: { x: true }, now: 100 } as const;
  assert.equal(issueCollabGrant({ ...request, conversationId: ".." }), null);
  const nonce = issueCollabGrant(request);
  assert.match(nonce!, /^[a-f0-9]{32}$/);
  assert.equal(consumeCollabGrant({ ...request, nonce, args: { x: false } }), false);
  assert.equal(consumeCollabGrant({ ...request, nonce, tool: "CollabBus" }), false);
  assert.equal(consumeCollabGrant({ ...request, nonce, conversationId: "other" }), false);
  assert.equal(consumeCollabGrant({ ...request, nonce, args: { ...request.args, _collab_grant: nonce } }), true);
  assert.equal(consumeCollabGrant({ ...request, nonce }), false);
  const expired = issueCollabGrant(request);
  const dir = resolveCollabGrantsDir(env);
  fs.writeFileSync(path.join(dir, "grant-broken.json"), "{");
  fs.writeFileSync(path.join(dir, "grant-corrupt.json"), "{}");
  assert.equal(consumeCollabGrant({ ...request, nonce: expired, now: 100 + COLLAB_GRANT_TTL_MS }), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("snapshot preserves anonymous slots, FIFO, cancellation, resizing and idempotent release", async () => {
  const semaphore = new Semaphore(1);
  const release = await semaphore.acquire();
  const b = semaphore.acquire(undefined, "b");
  const controller = new AbortController();
  const c = semaphore.acquire(controller.signal, "c");
  assert.deepEqual(semaphore.snapshot(), { max: 1, active: 1, pending: 2, activeOwners: [], queuedOwners: ["b", "c"] });
  controller.abort();
  await assert.rejects(c, { name: "AbortError" });
  semaphore.setMax(2);
  const releaseB = await b;
  release();
  release();
  assert.deepEqual(semaphore.snapshot(), { max: 2, active: 1, pending: 0, activeOwners: ["b"], queuedOwners: [] });
  releaseB();
  assert.equal(semaphore.active, 0);
});

test("validators enforce reserved names, traversal, limits and suffixes", () => {
  assert.ok(isValidGroupId("cg_0123456789abcdef"));
  assert.equal(isValidPeerHandle("coordinator"), false);
  assert.ok(isValidPeerHandle(derivePeerHandle("ALL", new Set())));
  assert.equal(derivePeerHandle("_A B-", new Set(["a-b", "a-b-2"])), "a-b-3");
  assert.equal(derivePeerHandle("a".repeat(40), new Set(["a".repeat(32)])), "a".repeat(30) + "-2");
  assert.deepEqual(validateOwnedPaths(["a\\b"]), ["a/b"]);
  for (const file of ["../x", "src\\..\\x", "/x", "C:\\x", "\0", "a".repeat(261)]) {
    assert.throws(() => validateOwnedPaths([file]));
  }
  assert.equal(validateWaitTimeoutSeconds(undefined), 60);
  for (const n of [0, 241, 1.5, "1"]) assert.throws(() => validateWaitTimeoutSeconds(n));
});

test("journal fsync failure rolls back sequence, deduplication, delivery and partial bytes", async t => {
  const { broker, id, group, journal, b } = setup(t);
  const waiting = broker.waitMessage(id, "b", { from: "a" });
  const params = { to: "b", body: "hello", client_msg_id: "one" };
  const sync = t.mock.method(fs, "fsyncSync", () => { throw new Error("disk error"); });
  assert.throws(() => broker.sendMessage(id, "a", params), /disk error/);
  sync.mock.restore();
  assert.equal(group.seq, 0);
  assert.equal(group.messages.length, 0);
  assert.equal(group.clientMsgIds.size, 0);
  assert.ok(b.activeWaiter);
  assert.equal(fs.statSync(journal).size, 0);
  fs.writeFileSync(journal + ".lock", "");
  assert.throws(() => broker.sendMessage(id, "a", params), /EEXIST/);
  fs.utimesSync(journal + ".lock", 1, 1);
  const msg = broker.sendMessage(id, "a", params);
  assert.equal((await waiting).reason, "message");
  assert.equal(msg.recipients.b?.routing, "waiter");
  assert.equal(JSON.parse(fs.readFileSync(journal, "utf8")).seq, 1);
  assert.equal(broker.sendMessage(id, "a", params).deduped, true);
  assert.throws(() => broker.sendMessage(id, "a", { ...params, body: "other" }), /Conflicting/);
  assert.equal(broker.sendMessage(id, "c", params).seq, 2);
});

test("history toggles live while broadcast state and passive coordinator remain independent", t => {
  let enabled = false;
  const { broker, id, group, journal } = setup(t, { isPersistHistoryEnabled: () => enabled });
  assert.throws(() => broker.sendMessage(id, "a", { to: "a", body: "" }));
  assert.throws(() => broker.sendMessage(id, "a", { to: "missing", body: "" }));
  const msg = broker.sendMessage(id, "a", { to: "all", body: "broadcast" });
  assert.equal(group.messages.length, 1);
  assert.deepEqual(Object.keys(msg.recipients), ["b", "c", "d"]);
  assert.equal(fs.existsSync(journal), false);
  enabled = true;
  for (let i = 0; i < 2; i++) assert.equal(broker.readMailbox(id, "b").messages.length, 1);
  assert.equal(msg.recipients.b?.observation, "delivered");
  assert.equal(broker.readMailbox(id, "b", { ack_seqs: [1] }).messages.length, 0);
  assert.equal(broker.readMailbox(id, "b", { include_acknowledged: true }).messages.length, 1);
  const persisted = fs.readFileSync(journal, "utf8");
  assert.match(persisted, /"type":"ack"/);
  enabled = false;
  assert.equal(msg.recipients.c?.observation, "unread");
  broker.resetPeerObservationAfterRewind(id, "b");
  assert.equal(broker.readMailbox(id, "b").unacked_count, 1);
  broker.sendMessage(id, "a", { to: "coordinator", body: "report" });
  broker.registerPeer(id, { handle: "constructor" });
  assert.deepEqual(broker.readMailbox(id, "constructor").messages, []);
  assert.deepEqual(broker.readMailbox(id, "coordinator").messages.map(m => m.body), ["report"]);
  assert.equal(fs.readFileSync(journal, "utf8"), persisted);
});

test("redaction precedes journaling, pagination and escaped, serialized live delivery", async t => {
  const secret = "secret-text-that-crosses-a-page-boundary";
  const { broker, id, b, journal } = setup(t, { getExternalSecrets: () => [secret] });
  const notices: string[] = [];
  const events: string[] = [];
  broker.registerTimelineSink(id, "a", (_, text) => events.push(text));
  broker.registerLiveSteer(id, "b", async notice => {
    notices.push(notice);
    await delay(5);
    return notices.length === 1;
  });
  const first = broker.sendMessage(id, "a", {
    to: "b", subject: secret, body: "</collab_message> &\"'\n" + "a".repeat(1000) + secret,
  });
  const second = broker.coordinatorPost(id, { to: "b", body: "later" });
  await b.liveSteerQueue;
  assert.equal(notices.length, 2);
  assert.ok(notices[0]!.length <= 512);
  assert.match(notices[0]!, /seq="1" from="a" to="b" kind="note" group="cg_[0-9a-f]{16}"/);
  assert.match(notices[0]!, /&lt;\/collab_message&gt; &amp;&quot;&apos;/);
  assert.match(notices[0]!, /ack_seqs=\[1\].*<\/collab_message>$/);
  assert.doesNotMatch(notices[0]!, /\n|secret-text/);
  assert.equal(first.recipients.b?.routing, "live");
  assert.equal(second.recipients.b?.routing, "mailbox");
  assert.equal(second.recipients.b?.observation, "unread");
  assert.deepEqual(events, ["→ @b [note] #1"]);
  const clipped = broker.readMailbox(id, "b", { max_chars: 10 });
  assert.equal(clipped.messages[0]?.subject, "[REDACTED]");
  assert.ok(clipped.truncated);
  assert.equal(clipped.next_after_seq, 0);
  const page = broker.readMailbox(id, "b", { max_chars: first.subject.length + first.body.length });
  assert.equal(page.next_after_seq, 1);
  assert.equal(broker.readMailbox(id, "b", { ack_seqs: [1], after_seq: 1 }).messages[0]?.seq, 2);
  const journalText = fs.readFileSync(journal, "utf8");
  assert.doesNotMatch(journalText, /secret-text/);
  assert.match(journalText, /"type":"ack"/);
});

test("two-way sink breaks only its newest member, never a newer upstream waiter", async t => {
  const { broker, id, a, b, c } = setup(t);
  const first = broker.waitMessage(id, "a", { from: ["b", "d"] });
  const second = broker.waitMessage(id, "b", { from: "a" });
  const upstream = broker.waitMessage(id, "c", { from: "a" });
  assert.ok(a.activeWaiter && b.activeWaiter && c.activeWaiter);
  broker.markPeerTerminal(id, "d", "done");
  const result = await second;
  assert.equal(result.reason, "deadlock_detected");
  assert.deepEqual(result.cycle.sort(), ["a", "b"]);
  assert.ok(c.activeWaiter);
  broker.sendMessage(id, "b", { to: "a", body: "go" });
  assert.equal((await first).reason, "message");
  broker.markPeerTerminal(id, "a", "done", "finished");
  assert.equal((await upstream).reason, "peer_terminated");
});

test("three-way cycle, self-wait, duplicate wait, abort and mailbox fast path", async t => {
  const { broker, id } = setup(t);
  await assert.rejects(broker.waitMessage(id, "a", { from: "a" }), /self-wait/);
  const controller = new AbortController();
  const a = broker.waitMessage(id, "a", { from: "b" }, controller.signal);
  await assert.rejects(broker.waitMessage(id, "a"), /already waiting/);
  const b = broker.waitMessage(id, "b", { from: "c" });
  const cycle = await broker.waitMessage(id, "c", { from: "a" });
  assert.equal(cycle.reason, "deadlock_detected");
  assert.deepEqual(cycle.cycle.sort(), ["a", "b", "c"]);
  controller.abort();
  assert.equal((await a).reason, "cancelled");
  broker.sendMessage(id, "c", { to: "b", body: "hello" });
  assert.equal((await b).reason, "message");
  assert.equal((await broker.waitMessage(id, "b")).reason, "message");
});

for (const max of [1, 2]) {
  test(`semaphore starvation with ${max} active slots`, async t => {
    const slots = new Semaphore(max);
    const { broker, id, a } = setup(t, {
      getSemaphoreSnapshot: () => slots.snapshot(), isParallelEnabled: () => true,
    });
    const release = await slots.acquire(undefined, "a");
    const releaseB = max === 2 ? await slots.acquire(undefined, "b") : undefined;
    broker.attachJobToPeer(id, "c", "queued", undefined, { allowReplacementForJobId: "c" });
    const pending = slots.acquire(undefined, "queued");
    const waiting = broker.waitMessage(id, "a", { from: "c" });
    if (max === 2) {
      assert.ok(a.activeWaiter);
      const other = broker.waitMessage(id, "b", { from: "a" });
      broker.cancelPeerInFlight(id, "b");
      assert.equal((await other).reason, "cancelled");
    }
    assert.equal((await waiting).reason, "slot_starvation");
    release();
    releaseB?.();
    (await pending)();
  });
}

test("transition expiry wakes waiters, replacement cancels lease, session provenance survives closure", async t => {
  const { broker, id, b, dataDir } = setup(t, { transitionLeaseMs: 25 });
  broker.recordSessionProvenance("session", id, "b");
  broker.updatePeerWorkspace(id, "b", { worktreePath: dataDir, worktreeStatus: "available" });
  assert.ok(broker.hasWorktreePin(dataDir));
  broker.markPeerTransitioning(id, "b");
  broker.attachJobToPeer(id, "b", "b2");
  await delay(40);
  assert.equal(b.logicalStatus, "queued");
  broker.markPeerTransitioning(id, "b", "done", "summary");
  const result = await broker.waitMessage(id, "a", { from: "b" });
  assert.equal(result.reason, "peer_terminated");
  assert.equal(result.peers[0]?.summary, "summary");
  broker.closeGroup(id);
  assert.equal(broker.hasWorktreePin(dataDir), false);
  assert.equal(broker.getSessionProvenance("session")?.peerHandle, "b");
});

test("steer notice retrieves the complete message before acknowledgement", async t => {
  const { broker, id, b } = setup(t);
  let notice = "";
  broker.registerLiveSteer(id, "b", async text => {
    notice = text;
    return true;
  });
  broker.coordinatorPost(id, { to: "a", body: "earlier" });
  const body = "<&>".repeat(333) + "!";
  const { seq } = broker.sendMessage(id, "a", { to: "b", body });
  await b.liveSteerQueue;
  assert.ok(notice.length <= 512);
  assert.match(notice, /&lt;&amp;&gt;/);
  const call = notice.match(/collab_read_mailbox\(after_seq=(\d+)\)/);
  assert.ok(call);
  const after_seq = Number(call[1]);
  assert.equal(after_seq, seq - 1);
  assert.ok(notice.includes("ack_seqs=[" + seq + "] after handling"));
  assert.equal(broker.readMailbox(id, "b", { after_seq }).messages[0]?.body, body);
  assert.equal(broker.readMailbox(id, "b", { after_seq }).unacked_count, 1);
  assert.deepEqual(broker.readMailbox(id, "b", { ack_seqs: [seq] }).messages, []);

  assert.ok(!notice.includes("max_chars"));
  for (const [subject, size] of [["", 20000], ["subject", 16000]] as const) {
    const large = "x".repeat(size);
    const sent = broker.sendMessage(id, "a", { to: "b", subject, body: large });
    await b.liveSteerQueue;
    assert.ok(notice.length <= 512);
    assert.ok(notice.includes(`collab_read_mailbox(after_seq=${sent.seq - 1}, max_chars=48000)`));
    assert.ok(notice.includes(`ack_seqs=[${sent.seq}]`));
    const mail = broker.readMailbox(id, "b", { after_seq: sent.seq - 1, max_chars: 48000 });
    assert.equal(mail.messages[0]?.body, large);
  }
});

test("mailbox clipping leaves a retryable cursor and rejects oversized messages", t => {
  const { broker, id } = setup(t);
  const body = "b".repeat(32000);
  const subject = "s".repeat(512);
  assert.throws(() => broker.coordinatorPost(id, { to: "a", body: body + "!" }), /body/);
  assert.throws(() => broker.sendMessage(id, "b", { to: "a", body, subject: subject + "!" }), /subject/);
  broker.coordinatorPost(id, { to: "a", body: "first" });
  broker.sendMessage(id, "b", { to: "a", body, subject });
  const first = broker.readMailbox(id, "a", { max_chars: 10 });
  assert.equal(first.next_after_seq, 1);
  const clipped = broker.readMailbox(id, "a", { after_seq: 1, max_chars: 600 });
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.messages[0]?.body.length, 88);
  assert.equal(clipped.next_after_seq, 1);
  const complete = broker.readMailbox(id, "a", { after_seq: clipped.next_after_seq, max_chars: 48000 });
  assert.equal(complete.truncated, false);
  assert.equal(complete.messages[0]?.body, body);
});

test("Pi operations require readiness and verified connections survive the watchdog", async t => {
  const failures: string[] = [];
  const { broker, id } = setup(t, {
    piReadyTimeoutMs: 300, onReadyFailed: (_, detail) => failures.push(detail),
  });
  const binding = await broker.createBinding(id, "a", "a", "pi");
  const client = connectCollab("pi-ext", binding.bootstrapPath);
  t.after(() => client.close());
  assert.equal(broker.isBindingReadyVerified(binding.bindingId), false);
  for (const op of COLLAB_TOOL_NAMES) {
    await assert.rejects(client.call(op, op, {}), /has not verified tools yet/);
  }
  await client.call(1, "ready", { tools_verified: true });
  await client.call(2, "collab_list_peers", {});
  await delay(350);
  assert.deepEqual(failures, []);
  assert.equal(broker.isBindingReadyVerified(binding.bindingId), true);
  client.close();
  await until(() => binding.revoked);
  assert.equal(broker.isBindingReadyVerified(binding.bindingId), true);
  broker.revokeBinding(binding.bindingId);
  assert.equal(broker.isBindingReadyVerified(binding.bindingId), false);
  const codex = await broker.createBinding(id, "a", "a", "codex");
  assert.equal(broker.isBindingReadyVerified(codex.bindingId), true);
});

test("Pi timeout revokes the active attempt only and close clears timers", async t => {
  const failures: string[] = [];
  const { broker, id } = setup(t, {
    piReadyTimeoutMs: 50,
    onReadyFailed: (binding, detail) => failures.push(binding.bindingId + ":" + detail),
  });
  const first = await broker.createBinding(id, "a", "a", "pi");
  broker.revokeBinding(first.bindingId);
  assert.equal(broker.wasBindingReadyFailed(first.bindingId), false);
  const timed = await broker.createBinding(id, "a", "a", "pi");
  assert.equal(timed.readyTimer?.hasRef(), false);
  await until(() => timed.revoked);
  assert.equal(broker.wasBindingReadyFailed(timed.bindingId), true);
  assert.equal(fs.existsSync(timed.bootstrapPath), false);
  await broker.createBinding(id, "a", "a", "pi");
  broker.close();
  await delay(100);
  assert.deepEqual(failures, [timed.bindingId + ":Pi collaboration extension did not report tool readiness within timeout."]);
});

test("an alternate retry session cannot displace a running or queued peer", async t => {
  const { broker, id, a } = setup(t);
  broker.recordSessionProvenance("retry-1", id, "a");
  broker.recordSessionProvenance("retry-2", id, "a");
  const binding = await broker.createBinding(id, "a", "a", "codex");
  assert.throws(() => broker.attachJobToPeer(id, "a", "new", "retry-1"), /Peer @a already has an active job \(a\)/);
  assert.throws(() => broker.attachJobToPeer(id, "a", "new", "third", { allowReplacementForJobId: "stale" }));
  assert.equal(broker.getSessionProvenance("third"), undefined);
  assert.equal(a.sessionId, "retry-2");
  assert.equal(a.activeBinding, binding);
  assert.equal(binding.revoked, false);
  broker.attachJobToPeer(id, "a", "new", "retry-1", { allowReplacementForJobId: "a" });
  assert.equal(binding.revoked, true);
  assert.equal(a.logicalStatus, "queued");
  assert.throws(() => broker.attachJobToPeer(id, "a", "another", "retry-2"), /active job/);
});

test("normalized session keys preserve spelling, protected history survives original job eviction", t => {
  assert.equal(normalizeSessionKey("AbC", "win32"), "abc");
  assert.equal(normalizeSessionKey("AbC", "linux"), "AbC");
  const { broker, id } = setup(t);
  const original = "AbC-Session";
  const lookup = process.platform === "win32" ? original.toLowerCase() : original;
  broker.recordSessionProvenance(original, id, "a");
  assert.equal(broker.getSessionProvenance(lookup)?.groupId, id);
  assert.deepEqual(broker.listSessionProvenances(), [
    { scope: "", sessionId: original, groupId: id, conversationId: "conversation", peerHandle: "a" },
  ]);
  const sessions = new SessionStore();
  const manager = new JobManager({ sessions, maxStoredJobs: 1, redactSecrets: () => [id] });
  const params = {
    prompt: "test", label: null, model: "m", backend: "codex" as const, workdir: null,
    reasoning_effort: null, conversation_id: "conversation",
  };
  const first = manager.createJob({ ...params, collab_group_id: id, collab_peer_handle: "a" });
  first.setSessionId(original);
  first.status = "done";
  assert.equal(first.summary().protected_collab_group_id, id);
  const plain = manager.createJob(params);
  assert.equal(manager.get(first.job_id), undefined);
  plain.setSessionId(lookup);
  plain.status = "done";
  assert.equal(plain.collab_group_id, null);
  assert.equal(plain.protected_collab_group_id, id);
  assert.equal(sessions.list()[0]?.[0], original);
  assert.equal(sessions.latestMatchingId(() => true), original);
  assert.equal(sessions.get(lookup)?.collab_group_id, id);
  const snapshots = manager.exportHistorySnapshots();
  assert.equal(snapshots[0]?.protected_collab_group_id, id);
  assert.equal(snapshots[0]?.collab_group_id, undefined);
  const restored = new JobManager();
  restored.loadHistory(snapshots);
  assert.equal(restored.get(plain.job_id)?.protected_collab_group_id, id);
  assert.equal(restored.get(plain.job_id)?.collab_group_id, null);
  assert.equal(restored.sessions.get(lookup)?.collab_group_id, id);
  assert.equal(sessions.delete(lookup), true);
  assert.equal(sessions.size, 0);
  const explicit = restored.createJob({ ...params, protected_collab_group_id: id });
  assert.equal(explicit.historySnapshot().protected_collab_group_id, id);
});

test("resize and release notify the broker when a live waiter would starve", { timeout: 2000 }, async t => {
  const slots = new Semaphore(2);
  const { broker, id, a } = setup(t, {
    getSemaphoreSnapshot: () => slots.snapshot(), isParallelEnabled: () => true,
  });
  slots.onChange(() => { throw new Error("bad observer"); });
  const changes: number[] = [];
  const unsubscribe = slots.onChange(() => {
    changes.push(slots.active);
    broker.reevaluateWaiters();
  });
  const releaseA = await slots.acquire(undefined, "a");
  const ordinary = await slots.acquire(undefined, "ordinary");
  broker.attachJobToPeer(id, "c", "queued", undefined, { allowReplacementForJobId: "c" });
  const queued = slots.acquire(undefined, "queued");
  const waiting = broker.waitMessage(id, "a", { from: "c" });
  assert.ok(a.activeWaiter);
  slots.setMax(1);
  ordinary();
  assert.equal((await waiting).reason, "slot_starvation");
  unsubscribe();
  releaseA();
  (await queued)();
  assert.deepEqual(changes, [2, 1]);
});

function bootstrap(binding: CollabProcessBinding) {
  return JSON.parse(fs.readFileSync(binding.bootstrapPath, "utf8")) as {
    token: string; binding_id: string; endpoint: string;
  };
}

function open(endpoint: string) {
  const socket = net.createConnection(endpoint);
  socket.on("error", () => socket.destroy());
  const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
  return { socket, closed };
}

test("IPC caps unauthenticated connections, bytes and idle time", { timeout: 5000 }, async t => {
  const { broker, id } = setup(t, { authTimeoutMs: 300, maxConnections: 1 });
  const { endpoint } = bootstrap(await broker.createBinding(id, "a", "a", "codex"));
  const idle = open(endpoint);
  await once(idle.socket, "connect");
  const excess = open(endpoint);
  await excess.closed;
  assert.equal(idle.socket.destroyed, false);
  await idle.closed;
  const large = open(endpoint);
  large.socket.write(Buffer.alloc(65537, 65));
  await large.closed;
});

test("IPC authenticates once, rejects invalid or revoked tokens and retains secrets", { timeout: 5000 }, async t => {
  const { broker, id, journal } = setup(t);
  const binding = await broker.createBinding(id, "a", "a", "codex");
  await broker.createBinding(id, "b", "b", "claude");
  const bs = bootstrap(binding);
  const auth = { type: "auth", binding_id: bs.binding_id, token: bs.token, client: "mcp" };
  for (const token of ["bad", "0".repeat(64)]) {
    const wrong = open(bs.endpoint);
    wrong.socket.write(JSON.stringify({ ...auth, token }) + "\n");
    await wrong.closed;
    assert.equal(binding.bootstrapConsumed, false);
  }
  const valid = open(bs.endpoint);
  const frame = JSON.stringify(auth) + "\n";
  valid.socket.write(frame.slice(0, 4));
  valid.socket.write(frame.slice(4));
  const [line] = await once(valid.socket, "data");
  assert.equal(JSON.parse(line.toString()).type, "auth_ok");
  assert.ok(binding.bootstrapConsumed);
  assert.ok(!fs.existsSync(binding.bootstrapPath));
  const duplicate = open(bs.endpoint);
  duplicate.socket.write(frame);
  await duplicate.closed;
  valid.socket.write('{"id":2,"op":"collab_wait_message","params":{"from":"b"}}\n');
  await until(() => binding.requests.has(2));
  broker.revokeBinding(binding.bindingId);
  await valid.closed;
  assert.equal(broker.getGroup(id)?.peers.get("a")?.activeWaiter, null);
  const revoked = open(bs.endpoint);
  revoked.socket.write(frame);
  await revoked.closed;
  assert.ok(broker.getActiveSecrets().includes(bs.token));
  broker.coordinatorPost(id, { to: "b", body: bs.token });
  assert.ok(!fs.readFileSync(journal, "utf8").includes(bs.token));
});

test("oversized operational frames revoke the socket and a fresh generation can reconnect", { timeout: 5000 }, async t => {
  const { broker, id, dataDir } = setup(t);
  const binding = await broker.createBinding(id, "a", "a", "codex");
  const cleanup = path.join(dataDir, "binding.tmp");
  fs.writeFileSync(cleanup, "");
  binding.cleanupFiles.push(cleanup);
  const bs = bootstrap(binding);
  const { socket, closed } = open(bs.endpoint);
  socket.write(JSON.stringify({ type: "auth", ...bs }) + "\n");
  await once(socket, "data");
  socket.write(Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  await closed;
  await until(() => binding.revoked);
  assert.equal(fs.existsSync(cleanup), false);
  const replacement = await broker.createBinding(id, "a", "a", "codex");
  assert.equal(replacement.processGeneration, binding.processGeneration + 1);
  const next = bootstrap(replacement);
  assert.notEqual(next.token, bs.token);
  const connection = open(next.endpoint);
  connection.socket.write(JSON.stringify({ type: "auth", ...next }) + "\n");
  const [response] = await once(connection.socket, "data");
  assert.equal(JSON.parse(response.toString()).binding_id, replacement.bindingId);
  broker.closeGroup(id);
  await connection.closed;
});

test("inspection receives pinned metadata, cancellation and revocation suppress stale responses", { timeout: 5000 }, async t => {
  const signals: AbortSignal[] = [];
  const { broker, id, dataDir } = setup(t, {
    inspectPeer: async (target, req) => {
      assert.equal(target.pinnedRoot, dataDir);
      signals.push(req.signal!);
      await once(req.signal!, "abort");
      return { ok: true, mode: req.mode, worktree_status: "shared", is_git_repo: false, truncated: false };
    },
  });
  const binding = await broker.createBinding(id, "a", "a", "codex");
  const bs = bootstrap(binding);
  const { socket, closed } = open(bs.endpoint);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const send = (frame: object) => socket.write(JSON.stringify(frame) + "\n");
  send({ type: "auth", ...bs });
  await lines.next();
  const inspect = { op: "collab_inspect_peer", params: { peer: "b", mode: "status" } };
  send({ ...inspect, id: 1 });
  await until(() => signals.length === 1);
  send({ type: "cancel", id: 1 });
  const cancelled = await lines.next();
  assert.equal(cancelled.done, false);
  assert.equal(JSON.parse(cancelled.value).error, "Cancelled");
  send({ ...inspect, id: 2 });
  await until(() => signals.length === 2);
  broker.revokeBinding(binding.bindingId);
  await closed;
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal((await lines.next()).done, true);
});

test("spawned stdio MCP initializes, lists five schemas, calls tools and cancels a wait", { timeout: 10000 }, async t => {
  const { broker, id, a } = setup(t);
  const binding = await broker.createBinding(id, "a", "a", "claude");
  const script = fileURLToPath(new URL("../src/collab-mcp.ts", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", script, binding.bootstrapPath], {
    windowsHide: true, stdio: "pipe",
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (method: string, id?: number, params?: object) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
  const read = async (id: number) => {
    const line = await lines.next();
    assert.equal(line.done, false);
    const response = JSON.parse(line.value);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, id);
    return response;
  };
  send("initialize", 1, { protocolVersion: "2025-06-18" });
  assert.ok((await read(1)).result.capabilities.tools);
  assert.equal(fs.existsSync(binding.bootstrapPath), false);
  send("notifications/initialized");
  send("tools/list", 2);
  const tools = (await read(2)).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name), COLLAB_TOOL_NAMES);
  assert.ok(tools[4].inputSchema.properties.timeout_seconds);
  send("tools/call", 3, { name: "collab_list_peers" });
  assert.equal((await read(3)).result.structuredContent.peer_handle, "a");
  send("tools/call", 4, { name: "collab_wait_message", arguments: { from: "b" } });
  await until(() => !!a.activeWaiter);
  send("notifications/cancelled", undefined, { requestId: 4 });
  assert.equal((await read(4)).error.code, -32800);
  assert.equal(a.activeWaiter, null);
  send("ping", 5);
  assert.deepEqual((await read(5)).result, {});
  child.stdin.end();
  assert.equal((await once(child, "exit"))[0], 0);
});

test("Pi verifies active tools and canonical sources, propagates abort, consumes bootstrap silently", { timeout: 5000 }, async t => {
  const { broker, id, a } = setup(t);
  const binding = await broker.createBinding(id, "a", "a", "pi");
  const registered: Parameters<PiExtensionApi["registerTool"]>[0][] = [];
  const source = new URL("../src/collab-pi-ext.ts", import.meta.url).href;
  const metadata = COLLAB_TOOL_NAMES.map(name => ({ name, sourceInfo: { path: source } }));
  const active = [...COLLAB_TOOL_NAMES];
  let start!: () => Promise<void>;
  let shutdown!: () => Promise<void>;
  const pi: PiExtensionApi = {
    registerTool: tool => registered.push(tool),
    getAllTools: () => metadata,
    getActiveTools: () => active,
    on: (event, handler) => {
      if (event === "session_shutdown") shutdown = handler;
      else start = handler;
    },
  };
  const original = process.env.HARNESS_COLLAB_BOOTSTRAP;
  t.after(() => {
    if (original === undefined) delete process.env.HARNESS_COLLAB_BOOTSTRAP;
    else process.env.HARNESS_COLLAB_BOOTSTRAP = original;
  });
  process.env.HARNESS_COLLAB_BOOTSTRAP = binding.bootstrapPath;
  const output: unknown[] = [];
  const write = process.stdout.write;
  t.mock.method(process.stdout, "write", (...args: Parameters<typeof write>) => {
    // The Node test runner also writes its own binary reporting frames here.
    if (!Buffer.isBuffer(args[0]) || !new Error().stack?.includes("node:internal/test_runner")) {
      output.push(args[0]);
    }
    return write.apply(process.stdout, args);
  });
  collabPiExtension(pi);
  assert.equal(process.env.HARNESS_COLLAB_BOOTSTRAP, undefined);
  assert.equal(fs.existsSync(binding.bootstrapPath), false);
  assert.deepEqual(registered.map(tool => tool.name), COLLAB_TOOL_NAMES);
  registered.forEach((tool, index) => {
    assert.equal(tool.executionMode, index < 2 ? "parallel" : "sequential");
    assert.deepEqual(tool.annotations, { readOnlyHint: index < 2, idempotentHint: index < 2, openWorldHint: false });
  });
  await start();
  assert.ok(binding.toolsVerified);
  const controller = new AbortController();
  const waiting = registered[4]!.execute("wait", { from: "b" }, controller.signal);
  await until(() => !!a.activeWaiter);
  controller.abort();
  await assert.rejects(waiting, /Cancelled/);
  assert.equal(a.activeWaiter, null);
  await shutdown();
  await until(() => binding.revoked);
  for (const failure of ["shadowed", "missing"]) {
    const fresh = await broker.createBinding(id, "a", "a", "pi");
    process.env.HARNESS_COLLAB_BOOTSTRAP = fresh.bootstrapPath;
    metadata[0]!.sourceInfo.path = failure === "shadowed" ? fileURLToPath(import.meta.url) : source;
    if (failure === "missing") active.pop();
    collabPiExtension(pi);
    await assert.rejects(start());
    assert.equal(fresh.toolsVerified, false);
    assert.equal(fresh.revoked, true);
    assert.equal(broker.wasBindingReadyFailed(fresh.bindingId), true);
  }
  const invalid = path.join(path.dirname(binding.bootstrapPath), "invalid.json");
  fs.writeFileSync(invalid, "{");
  process.env.HARNESS_COLLAB_BOOTSTRAP = invalid;
  assert.throws(() => collabPiExtension(pi));
  assert.equal(process.env.HARNESS_COLLAB_BOOTSTRAP, undefined);
  assert.equal(fs.existsSync(invalid), false);
  assert.deepEqual(output, []);
});

test("scoped session records retain independent LRU entries", () => {
  const store = new SessionStore(2);
  store.set("1", { backend: "acp", harness_id: "A", model: "a", conversation_id: "owner" });
  store.set("1", { backend: "acp", harness_id: "B", model: "b", conversation_id: "other" });
  assert.equal(store.delete("1"), false);
  assert.equal(store.get("1", " a ")?.model, "a");
  store.set("2", { backend: "acp", model: "c" });
  assert.equal(store.has("1", "B"), false);
  assert.deepEqual([...store.entries()].map(([id, record]) => [id, record.model]), [["1", "a"], ["2", "c"]]);
});
