import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { connectCollab } from "../src/collab-mcp.ts";
import { handlePreInvocation, handlePreToolUse, handleSessionStart, handleStop } from "../src/hook-cli.ts";
import { OrchestratorServer } from "../src/server.ts";
import { assertAuditOnlyAllows } from "../src/exec.ts";
import { CollabBroker } from "../src/collab.ts";
import { inspectPeerWorkspace } from "../src/collab-inspect.ts";
import { LiveSignalStore } from "../src/live-signals.ts";
import { runBidirectionalTurn } from "../src/bidirectional/pool.ts";
import { runPreparedJob } from "../src/runner.ts";
import { Job } from "../src/jobs.ts";
import { defaultUserConfig, validateUserConfig } from "../src/user-config.ts";
import type { PreparedRun } from "../src/types.ts";
import { removeTempWorktree } from "../src/worktree.ts";
import { COLLAB_GRANT_NONCE_KEY, consumeCollabGrant } from "../src/collab-grants.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const waitScript = path.join(repoRoot, "mcp-server/dist/wait.mjs");

function makeGitRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args]);
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "index.ts"), "export const v = 1;\n");
  fs.writeFileSync(path.join(dir, ".env"), "API_KEY=secret-env-token-999\n");
  git("add", "index.ts");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");
}

function fixture(t: TestContext, options: {
  collabMode?: "off" | "on-demand" | "auto-batch";
  persistHistory?: boolean;
  git?: boolean;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v12-"));
  const workdir = path.join(root, "repo");
  if (options.git) makeGitRepo(workdir);
  else fs.mkdirSync(workdir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    HARNESSES_DATA_DIR: root,
    PLUGIN_DATA: root,
    CODEX_CLI_PATH: process.execPath,
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, ".claude"),
    PI_CODING_AGENT_DIR: path.join(root, "pi"),
  };
  const config = defaultUserConfig(env);
  config.persistHistory = options.persistHistory ?? true;
  config.policy.collabMode = options.collabMode ?? "on-demand";
  config.harnesses.codex!.command = process.execPath;
  config.harnesses.codex!.enabled = true;
  config.harnesses.claude!.command = process.execPath;
  config.harnesses.claude!.enabled = true;
  config.harnesses.pi!.command = process.execPath;
  config.harnesses.pi!.enabled = true;
  // Add a gated effort on codex-default to verify auto-wake never escalates into gated efforts.
  const codexProf = config.models.find(m => m.id === "codex-default")!;
  codexProf.userGatedEfforts = ["max", "ultra", "persistent"];
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));

  const server = new OrchestratorServer({ env, maxWorkers: 4 });
  const { manager } = server;
  const broker = server["collabBroker"];
  const starts: Array<{ jobId: string; prep: PreparedRun }> = [];
  const hooks = manager["lifecycleHooks"]!;

  manager.startJob = async (job, prep) => {
    starts.push({ jobId: job.job_id, prep });
    if (prep.prepareWorkspace) {
      const ws = prep.prepareWorkspace();
      job.worktree = prep.worktree = ws.worktree;
      prep.cwd = ws.cwd;
      hooks.onWorkspacePrepared!(job, prep);
    }
    job.status = "running";
    hooks.onJobStarted!(job);
    server.liveSignals?.writeJob(job);
  };

  t.after(async () => {
    await server.shutdownAndWait();
    for (const entry of starts) {
      if (entry.prep.worktree && fs.existsSync(entry.prep.worktree)) {
        removeTempWorktree(entry.prep.worktree);
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  let rpcId = 0;
  async function request(name: string, args: object, conversationId = "conv-v12") {
    const reply = await server.handleMessage({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: args, _meta: { conversationId } },
    });
    assert.ok(reply && !Array.isArray(reply));
    return reply.result as Record<string, any>;
  }
  async function call(name: string, args: object = {}, conversationId = "conv-v12") {
    const res = await request(name, args, conversationId);
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent;
  }
  function finish(jobId: string, sessionId?: string, status: "done" | "error" = "done", error?: string) {
    const job = manager.get(jobId)!;
    if (sessionId) job.setSessionId(sessionId);
    job.status = status;
    if (error) job.error = error;
    job.finished_at_ms = Date.now();
    manager["settleJob"](job);
    server.liveSignals?.writeJob(job);
    job.resolveDone();
    return job;
  }

  return { root, workdir, env, server, manager, broker, starts, request, call, finish };
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 4000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

function runWait(args: string[], timeoutMs = 8000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [waitScript, ...args], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`wait.mjs timed out: stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.once("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test("Direction 1: standby advisor wakes on handoff, warm-resumes writer on review_finding, respects max_wake_rounds & wait.mjs --group", async t => {
  const { root, workdir, server, manager, broker, starts, call, finish } = fixture(t, { git: true });
  const batch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      {
        prompt: "Implement feature",
        peer_handle: "writer",
        harness: "codex",
        model: "codex-default",
        reasoning_effort: "max",
        allow_user_gated_effort: true,
        sandbox: "workspace-write",
        wake_on: ["review_finding"],
        max_wake_rounds: 1,
      },
      {
        prompt: "Review writer handoff",
        peer_handle: "reviewer",
        role: "advisor",
        harness: "codex",
        model: "codex-default",
        standby: true,
        wake_on: ["handoff"],
        max_wake_rounds: 1,
      },
    ],
  });

  assert.equal(batch.started_count, 1);
  assert.equal(batch.standby_count, 1);
  assert.equal(batch.relay_enabled, true);
  assert.deepEqual(batch.standby_peers, ["reviewer"]);
  assert.ok(Array.isArray(batch.wait_args));
  const groupArgIdx = batch.wait_args.indexOf("--group");
  assert.ok(groupArgIdx !== -1 && batch.wait_args[groupArgIdx + 1] === batch.group_id, JSON.stringify(batch.wait_args));
  assert.ok(batch.wait_command.includes(`--group "${batch.group_id}"`), batch.wait_command);

  const groupId = batch.group_id as string;
  const writerJobId = batch.job_ids[0] as string;
  const groupSignalPath = path.join(root, "live", "collab-groups", `${groupId}.json`);
  assert.ok(fs.existsSync(groupSignalPath));
  const initialSig = JSON.parse(fs.readFileSync(groupSignalPath, "utf8"));
  assert.equal(initialSig.settled, false);
  assert.deepEqual(initialSig.standby_peers, ["reviewer"]);

  // Write a change & sensitive file in writer's workspace to verify changed_files filtering.
  const writerWt = starts[0]!.prep.worktree ?? workdir;
  fs.writeFileSync(path.join(writerWt, "index.ts"), "export const v = 2;\n");
  fs.writeFileSync(path.join(writerWt, "secrets.env"), "SECRET=nope\n");

  // Start wait.mjs --group watching the entire relay loop in parallel.
  const waitPromise = runWait(["--dir", path.join(root, "live"), "--mode", "all", "--group", groupId, writerJobId], 10000);

  // Writer sends handoff -> wakes standby reviewer automatically!
  broker.sendMessage(groupId, "writer", {
    to: "reviewer",
    kind: "handoff",
    subject: "Ready for audit",
    body: "Updated index.ts export v=2",
  });

  const reviewerStart = await waitFor(() => starts.find(s => s.prep.collab_peer_handle === "reviewer"));
  assert.match(reviewerStart.prep.prompt, /<collab_wake /);
  assert.match(reviewerStart.prep.prompt, /index\.ts/);
  assert.doesNotMatch(reviewerStart.prep.prompt, /secrets\.env/);
  assert.doesNotMatch(reviewerStart.prep.prompt, /secret-env-token-999/);
  assert.equal(reviewerStart.prep.sandbox, "read-only");

  // Writer completes its first turn with a session_id (and note: its original turn had gated effort 'max').
  finish(writerJobId, "sess-writer-1", "done");

  // Reviewer sends review_finding -> warm-resumes writer's completed session WITHOUT escalating gated effort!
  broker.sendMessage(groupId, "reviewer", {
    to: "writer",
    kind: "review_finding",
    subject: "Need JSDoc",
    body: "Please document v",
  });

  const writerWakeStart = await waitFor(() => starts.find(s => s.jobId !== writerJobId && s.prep.collab_peer_handle === "writer"));
  assert.equal(writerWakeStart.prep.resumeSessionId, "sess-writer-1");
  assert.notEqual(writerWakeStart.prep.reasoning_effort, "max", "auto-wake must never inherit user-gated effort");
  assert.match(writerWakeStart.prep.prompt, /Need JSDoc/);

  // Reviewer sends a second review_finding -> exceeds max_wake_rounds (1), stays in mailbox without spawning.
  finish(reviewerStart.jobId, "sess-reviewer-1", "done");
  finish(writerWakeStart.jobId, "sess-writer-1", "done");
  const countBefore = starts.length;
  broker.sendMessage(groupId, "reviewer", {
    to: "writer",
    kind: "review_finding",
    subject: "Extra finding",
    body: "Should not trigger round 2",
  });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(starts.length, countBefore, "max_wake_rounds guard must stop further auto-wakes");
  assert.equal(broker.getGroupStatus(groupId).settled, true);

  // wait.mjs --group should now exit cleanly with all 3 relay jobs listed!
  const waitRes = await waitPromise;
  assert.equal(waitRes.code, 0, waitRes.stderr);
  assert.ok(waitRes.stdout.includes(writerJobId));
  assert.ok(waitRes.stdout.includes(reviewerStart.jobId));
  assert.ok(waitRes.stdout.includes(writerWakeStart.jobId));
  assert.ok(waitRes.stdout.includes(`Collab group ${groupId}`));
  assert.ok(manager.get(writerWakeStart.jobId)?.steered_from_job_id === writerJobId);
  assert.equal(server["standbyPeers"].size, 0);
});

test("Direction 1: unread wake message arriving mid-turn triggers catch-up wake at settlement, and standby is rejected on RunTask/ResumeTask", async t => {
  const { workdir, broker, starts, request, call, finish } = fixture(t);

  const runErr = await request("RunTask", { prompt: "x", workdir, collab: true, standby: true });
  assert.equal(runErr.isError, true);
  assert.match(runErr.content[0].text, /standby/);

  const resErr = await request("ResumeTask", { prompt: "x", workdir, collab: true, standby: true });
  assert.equal(resErr.isError, true);
  assert.match(resErr.content[0].text, /standby/);

  const batch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "w", peer_handle: "w", wake_on: ["review_finding"], max_wake_rounds: 2 },
      { prompt: "r", peer_handle: "r", role: "advisor" },
    ],
  });
  const groupId = batch.group_id as string;
  const wJobId = batch.job_ids[0] as string;
  const rJobId = batch.job_ids[1] as string;

  // Send review_finding while w is still running (stays unread).
  broker.sendMessage(groupId, "r", {
    to: "w",
    kind: "review_finding",
    body: "Unread while running",
  });
  assert.equal(starts.length, 2, "running peer must not spawn duplicate wake");

  // Completing w triggers a catch-up warm-resume!
  finish(wJobId, "sess-w-catchup", "done");
  const wakeStart = await waitFor(() => starts.find(s => s.jobId !== wJobId && s.prep.collab_peer_handle === "w"));
  assert.equal(wakeStart.prep.resumeSessionId, "sess-w-catchup");
  assert.match(wakeStart.prep.prompt, /Unread while running/);

  // Wait if a peer finishes cleanly without sending handoff to a standby peer -> wait.mjs must not hang.
  finish(rJobId, "sess-r", "done");
  finish(wakeStart.jobId, "sess-w-catchup", "done");
  assert.equal(broker.getGroupStatus(groupId).settled, true);
});

test("Direction 1: wait.mjs --group does not hang when writer exits without waking standby peer", async t => {
  const { root, workdir, call, finish } = fixture(t);
  const batch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "writer", peer_handle: "w" },
      { prompt: "reviewer", peer_handle: "r", role: "advisor", standby: true },
    ],
  });
  const groupId = batch.group_id as string;
  const waitPromise = runWait(["--dir", path.join(root, "live"), "--mode", "all", "--group", groupId, batch.job_ids[0]], 5000);
  finish(batch.job_ids[0], "s1", "done");
  const res = await waitPromise;
  assert.equal(res.code, 0, res.stderr);
  assert.ok(res.stdout.includes("standby=[r]"));
});

test("Direction 2: collab_list_peers exposes workspace isolation, relay metadata, and safe include_changes", async t => {
  const { workdir, broker, starts, call, finish } = fixture(t, { git: true });
  const batch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "one", harness: "codex", model: "codex-default", sandbox: "workspace-write" },
      { prompt: "two", role: "advisor", harness: "codex", model: "codex-default", sandbox: "workspace-write" },
    ],
  });
  const groupId = batch.group_id as string;
  const wt1 = starts[0]!.prep.worktree!;
  fs.writeFileSync(path.join(wt1, "index.ts"), "export const v = 42;\n");
  fs.writeFileSync(path.join(wt1, ".env.local"), "TOKEN=hidden\n");

  const handle0 = batch.peers[0].handle;
  const handle1 = batch.peers[1].handle;
  const binding = await broker.createBinding(groupId, handle1, batch.job_ids[1], "codex");
  const client = connectCollab("mcp", binding.bootstrapPath);
  t.after(client.close);
  const listRes = await client.call(1, "collab_list_peers", { include_changes: true }) as { peers: Array<Record<string, any>> };
  const p0 = listRes.peers.find(p => p.handle === handle0)!;
  assert.equal(p0.workspace_isolation, "worktree");
  assert.ok(/^[0-9a-f]{40}$/i.test(p0.base_commit));
  assert.ok(Array.isArray(p0.changed_files));
  assert.ok(p0.changed_files.some((f: any) => f.path === "index.ts"));
  assert.ok(!p0.changed_files.some((f: any) => f.path.includes(".env")));
  assert.match(starts[0]!.prep.prompt, /workspace=worktree/);
  assert.match(starts[0]!.prep.prompt, /collab_inspect_peer/);

  finish(batch.job_ids[0]);
  finish(batch.job_ids[1]);
});

test("Direction 2: collabMode off / on-demand / auto-batch and PreToolUse grant alignment", async t => {
  // Invalid collabMode rejected by schema validation.
  const bad = defaultUserConfig({});
  assert.throws(() => validateUserConfig({ ...bad, policy: { ...bad.policy, collabMode: "always" } }), /collabMode/);

  // collabMode='off' rejects explicit collab dispatches.
  {
    const { workdir, request } = fixture(t, { collabMode: "off" });
    const res = await request("StartTask", { prompt: "hi", workdir, collab: true });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /collabMode='off'/);
  }

  // collabMode='auto-batch' auto-groups 2+ qualifying tasks and respects collab: false.
  {
    const { workdir, call, finish, env, root } = fixture(t, { collabMode: "auto-batch" });
    const sessionMsg = handleSessionStart({ conversationId: "c1" }, env).injectSteps[0].systemMessage.systemMessage;
    assert.match(sessionMsg, /collabMode=auto-batch/);

    // PreToolUse issues a grant nonce for 2-task StartBatch under auto-batch, not when collab=false.
    const hookInput = { conversationId: "c1", cwd: workdir, workspacePaths: [workdir] };
    const granted = handlePreToolUse({
      ...hookInput,
      toolCall: { name: "StartBatch", args: { tasks: [{ prompt: "a" }, { prompt: "b" }] } },
    }, env);
    assert.equal(granted.decision, "allow");
    const nonce = granted.overwrite?.[COLLAB_GRANT_NONCE_KEY];
    assert.equal(typeof nonce, "string");
    const postArgs = { tasks: [{ prompt: "a" }, { prompt: "b" }], conversation_id: "c1", workdir };
    assert.equal(consumeCollabGrant({ nonce, conversationId: "c1", tool: "StartBatch", args: postArgs, env }), true);

    const optedOutHook = handlePreToolUse({
      ...hookInput,
      toolCall: { name: "StartBatch", args: { collab: false, tasks: [{ prompt: "a" }, { prompt: "b" }] } },
    }, env);
    assert.ok(!optedOutHook.overwrite?.[COLLAB_GRANT_NONCE_KEY]);

    const autoBatch = await call("StartBatch", {
      workdir,
      tasks: [
        { prompt: "task one", harness: "codex", model: "codex-default" },
        { prompt: "task two", role: "advisor", harness: "codex", model: "codex-default" },
      ],
    });
    assert.ok(autoBatch.group_id, "auto-batch must create a group automatically");
    assert.equal(autoBatch.peers.length, 2);
    assert.ok(autoBatch.peers.some((p: any) => p.handle.includes("advisor")), JSON.stringify(autoBatch.peers));

    const optOut = await call("StartBatch", {
      workdir,
      collab: false,
      tasks: [{ prompt: "a" }, { prompt: "b" }],
    });
    assert.equal(optOut.group_id, undefined);
    for (const id of [...autoBatch.job_ids, ...optOut.job_ids]) finish(id);
    assert.ok(fs.existsSync(path.join(root, "config.json")));
  }
});

test("Direction 3: app_* collab tools manage active groups, wake standby peers, and read archived journals read-only", async t => {
  const { root, workdir, broker, starts, call, finish } = fixture(t, { persistHistory: true });
  const batch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "w", peer_handle: "writer" },
      { prompt: "r", peer_handle: "reviewer", role: "advisor", standby: true },
    ],
  });
  const groupId = batch.group_id as string;

  const listed = await call("app_list_collab_groups");
  assert.equal(listed.active_count, 1);
  assert.equal(listed.groups[0].group_id, groupId);

  // Post from Monitor UI as coordinator -> wakes standby reviewer!
  const posted = await call("app_collab_post", {
    group_id: groupId,
    to: "reviewer",
    kind: "handoff",
    subject: "UI nudge",
    body: "Please review writer output",
  });
  assert.equal(posted.ok, true);
  assert.equal(posted.message.from, "coordinator");

  const woke = await waitFor(() => starts.find(s => s.prep.collab_peer_handle === "reviewer"));
  assert.match(woke.prep.prompt, /UI nudge/);

  const detail = await call("app_get_collab_group", { group_id: groupId, after_seq: 0 });
  assert.equal(detail.messages.length, 1);
  assert.equal(detail.messages[0].subject, "UI nudge");
  assert.equal((await call("app_get_collab_group", { group_id: groupId, after_seq: 1 })).messages.length, 0);

  // Closing via app tool settles group and clears standby.
  const closed = await call("app_close_collab_group", { group_id: groupId });
  assert.equal(closed.ok, true);
  assert.equal(closed.group.status, "closed");
  finish(batch.job_ids[0]);
  finish(woke.jobId);

  // Simulate server restart reading an archived journal on disk (never mutating it).
  const journalPath = path.join(root, "collab", `${groupId}.jsonl`);
  assert.ok(fs.existsSync(journalPath));
  const beforeBytes = fs.readFileSync(journalPath, "utf8");
  broker["groups"].delete(groupId);

  const archivedList = await call("app_list_collab_groups");
  const arch = archivedList.groups.find((g: any) => g.group_id === groupId);
  assert.ok(arch);
  assert.equal(arch.archived, true);
  assert.equal(arch.message_count, 1);

  const archDetail = await call("app_get_collab_group", { group_id: groupId });
  assert.equal(archDetail.group.archived, true);
  assert.equal(archDetail.messages.length, 1);
  assert.equal(fs.readFileSync(journalPath, "utf8"), beforeBytes, "archived read must never mutate journal");
});

test("Direction 3: all 30 i18n locales have 100% key and placeholder parity with en.ts", async () => {
  const { EN_MESSAGES } = await import("../../web/src/i18n/en.ts");
  const { LOCALES_GROUP_1 } = await import("../../web/src/i18n/locales/group1.ts");
  const { LOCALES_GROUP_2 } = await import("../../web/src/i18n/locales/group2.ts");
  const { LOCALES_GROUP_3 } = await import("../../web/src/i18n/locales/group3.ts");
  const { LOCALES_GROUP_4 } = await import("../../web/src/i18n/locales/group4.ts");
  const { LOCALES_GROUP_5 } = await import("../../web/src/i18n/locales/group5.ts");
  const { LOCALES_GROUP_6 } = await import("../../web/src/i18n/locales/group6.ts");
  const allLocales: Record<string, Record<string, string>> = {
    en: EN_MESSAGES,
    ...LOCALES_GROUP_1,
    ...LOCALES_GROUP_2,
    ...LOCALES_GROUP_3,
    ...LOCALES_GROUP_4,
    ...LOCALES_GROUP_5,
    ...LOCALES_GROUP_6,
  };
  const enKeys = Object.keys(EN_MESSAGES).sort();
  assert.equal(Object.keys(allLocales).length, 30);
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const [locale, messages] of Object.entries(allLocales)) {
    const keys = Object.keys(messages).sort();
    assert.deepEqual(keys, enKeys, `Key mismatch in locale ${locale}`);
    for (const key of enKeys) {
      assert.ok(messages[key]?.trim().length > 0, `Empty translation for ${locale}:${key}`);
      assert.deepEqual(
        placeholders(messages[key]!),
        placeholders((EN_MESSAGES as Record<string, string>)[key]!),
        `Placeholder mismatch for ${locale}:${key}`,
      );
    }
  }
});

test("auditOnly switch: config default/validation, hooks bypass external-executor guard, and runtime blocks execution/write workers", async t => {
  const { root, workdir, env, server, broker, starts, request, call, finish } = fixture(t);

  // Config default & validation
  const def = defaultUserConfig(env);
  assert.equal(def.policy.auditOnly, false);
  const legacy = structuredClone(def) as any;
  delete legacy.policy.auditOnly;
  assert.equal(validateUserConfig(legacy).policy.auditOnly, false);
  const bad = structuredClone(def) as any;
  bad.policy.auditOnly = "yes";
  assert.throws(() => validateUserConfig(bad), /auditOnly/);

  // Flip auditOnly=true and agyOrchestratorMode=external-executor via saved config
  const cfgPath = path.join(root, "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.policy.auditOnly = true;
  cfg.policy.agyOrchestratorMode = "external-executor";
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  server["configStore"].reload?.();
  // Ensure server picks up updated config via app_save_config (also tests save path).
  const loaded = await call("app_get_config", {});
  const nextCfg = structuredClone(loaded.config);
  nextCfg.policy.auditOnly = true;
  nextCfg.policy.agyOrchestratorMode = "external-executor";
  const saved = await call("app_save_config", { config: nextCfg, expected_revision: loaded.revision });
  assert.equal(saved.config.policy.auditOnly, true);

  // Hooks: SessionStart emits auditOnly=true & audit-only guidance; PreToolUse allows direct edits even under external-executor
  const startMsg = handleSessionStart({}, env).injectSteps[0]!.systemMessage.systemMessage;
  assert.match(startMsg, /auditOnly=true/);
  assert.match(startMsg, /Audit-only mode is ON/);
  const editDecision = handlePreToolUse({
    conversationId: "conv-v12",
    cwd: workdir,
    workspacePaths: [workdir],
    toolCall: { name: "edit_file", args: { Path: path.join(workdir, "app.ts"), Target: "a\nb\nc\nd\ne\nf", Replacement: "1\n2\n3\n4\n5\n6" } },
  }, env);
  assert.deepEqual(editDecision, {});

  // Block execution StartTask / RunTask / write-enabled advisor StartTask / execution StartBatch item
  const execErr = await request("StartTask", { prompt: "edit code", workdir, role: "execution", sandbox: "workspace-write" });
  assert.equal(execErr.isError, true);
  assert.match(execErr.content[0].text, /Audit-only mode/);

  const runErr = await request("RunTask", { prompt: "edit code", workdir, role: "execution", sandbox: "workspace-write" });
  assert.equal(runErr.isError, true);
  assert.match(runErr.content[0].text, /Audit-only mode/);

  const writeAdvErr = await request("StartTask", { prompt: "write audit", workdir, role: "advisor", sandbox: "workspace-write" });
  assert.equal(writeAdvErr.isError, true);
  assert.match(writeAdvErr.content[0].text, /Audit-only mode/);

  const mixedBatch = await call("StartBatch", {
    workdir,
    tasks: [
      { prompt: "audit ok", role: "advisor", sandbox: "read-only" },
      { prompt: "exec blocked", role: "execution", sandbox: "workspace-write" },
    ],
  });
  assert.equal(mixedBatch.started_count, 1);
  assert.equal(mixedBatch.failed.length, 1);
  assert.match(mixedBatch.failed[0].error, /Audit-only mode/);

  // Allow read-only Advisor StartTask & dual-advisor StartBatch
  const advStart = await call("StartTask", { prompt: "audit", workdir, role: "advisor", sandbox: "read-only" });
  assert.ok(advStart.job_id);
  const advBatch = await call("StartBatch", {
    workdir,
    tasks: [
      { prompt: "audit 1", role: "advisor", sandbox: "read-only" },
      { prompt: "audit 2", role: "advisor", sandbox: "read-only" },
    ],
  });
  assert.equal(advBatch.started_count, 2);

  // Advisor SteerTask followup works while running, drains cleanly on finish, and ResumeTask works after finishing
  const advFollowup = await call("SteerTask", { job_id: advStart.job_id, mode: "followup", prompt: "check edge case" });
  assert.equal(advFollowup.status, "queued_followup");
  const startsBeforeFinish = starts.length;
  finish(advStart.job_id, "sess-adv-1", "done");
  const followupStart = await waitFor(() =>
    starts.slice(startsBeforeFinish).find(s => s.prep.role === "advisor" && s.prep.sandbox === "read-only"),
  );
  finish(followupStart.jobId, "sess-adv-1", "done");
  const advResume = await call("ResumeTask", { session_id: "sess-adv-1", workdir, role: "advisor", sandbox: "read-only", prompt: "follow up" });
  assert.ok(advResume.job_id);

  // Toggle auditOnly off briefly to spawn a running execution job and standby execution peer, then turn back on
  const offCfg = structuredClone((await call("app_get_config", {})).config);
  offCfg.policy.auditOnly = false;
  await call("app_save_config", { config: offCfg });
  const execJob = await call("StartTask", { prompt: "work", workdir, role: "execution", sandbox: "workspace-write" });
  const relayBatch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "adv", peer_handle: "adv", role: "advisor", sandbox: "read-only" },
      { prompt: "writer", peer_handle: "writer", role: "execution", sandbox: "workspace-write", standby: true, wake_on: ["review_finding"] },
    ],
  });
  const onCfg = structuredClone((await call("app_get_config", {})).config);
  onCfg.policy.auditOnly = true;
  await call("app_save_config", { config: onCfg });

  // SteerTask blocks execution followup/steer/interrupt/edit/non-empty replace_queue, but allows clear_queue & empty replace_queue
  const steerErr = await request("SteerTask", { job_id: execJob.job_id, mode: "followup", prompt: "more edits" });
  assert.equal(steerErr.isError, true);
  assert.match(steerErr.content[0].text, /Audit-only mode/);
  const replaceErr = await request("SteerTask", { job_id: execJob.job_id, mode: "replace_queue", queue: [{ prompt: "x" }] });
  assert.equal(replaceErr.isError, true);
  const clearOk = await call("SteerTask", { job_id: execJob.job_id, mode: "clear_queue" });
  assert.equal(clearOk.status, "queue_cleared");
  const replaceEmptyOk = await call("SteerTask", { job_id: execJob.job_id, mode: "replace_queue", queue: [] });
  assert.equal(replaceEmptyOk.status, "queue_updated");

  // Standby execution peer wake is blocked under auditOnly=true
  const beforeCount = starts.length;
  broker.sendMessage(relayBatch.group_id, "adv", { to: "writer", kind: "review_finding", body: "please edit" });
  await waitFor(() => broker.getGroup(relayBatch.group_id)?.peers.get("writer")?.lastWakeError);
  assert.equal(starts.length, beforeCount, "standby execution peer must not launch under auditOnly");
  assert.match(broker.getGroup(relayBatch.group_id)!.peers.get("writer")!.lastWakeError!, /Audit-only mode/);
  assert.equal(broker.getGroup(relayBatch.group_id)!.peers.get("writer")!.logicalStatus, "standby");
});

test("Audit fixes: P1-01/P2-11 runtime auth & custom block, P1-02 collab live steer/waiter block, P1-05 collabMode off", async (t) => {
  const { workdir, call, broker, starts, manager, server, finish } = fixture(t);

  // P2-11: custom harness rejected under auditOnly even with role=advisor, sandbox=read-only
  const customCfg = defaultUserConfig();
  customCfg.policy.auditOnly = true;
  assert.throws(
    () => assertAuditOnlyAllows(customCfg, "advisor", "read-only", "custom"),
    /custom harnesses are blocked/i,
  );

  // P1-01: authorizeAttempt blocks execution prep after auditOnly toggled on
  const execBatch = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "exec work", peer_handle: "exec", role: "execution", sandbox: "workspace-write" },
      { prompt: "adv", peer_handle: "adv", role: "advisor", sandbox: "read-only", standby: true },
    ],
  });
  const execStart = starts.find(s => s.prep.collab_peer_handle === "exec")!;
  let steerCalls = 0;
  broker.registerLiveSteer(execBatch.group_id, "exec", async () => {
    steerCalls += 1;
    return true;
  });
  broker.markPeerRunning(execBatch.group_id, "exec");

  const onCfg = structuredClone((await call("app_get_config", {})).config);
  onCfg.policy.auditOnly = true;
  await call("app_save_config", { config: onCfg });

  // P1-01: runtime authorizeAttempt rejects previously prepared execution worker & fallback
  assert.match(server["authorizeAttempt"](execStart.prep) ?? "", /Audit-only mode/);

  // P1-02: app_collab_post does NOT invoke liveSteerFn on running execution worker under auditOnly
  await call("app_collab_post", { group_id: execBatch.group_id, to: "exec", kind: "note", body: "blocked live steer" });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(steerCalls, 0, "live steer must be blocked for execution worker under auditOnly");
  const msg = broker.listGroupMessages(execBatch.group_id, 0).at(-1)!;
  assert.equal(msg.recipients.exec?.observation, "unread");

  // P1-02: waiter delivery is also blocked for execution worker under auditOnly
  await assert.rejects(
    () => broker.waitMessage(execBatch.group_id, "exec", { timeout_seconds: 1 }),
    /audit-only/i,
  );

  // P1-05: collabMode="off" blocks wakes and strips inheritedCollab
  const offCollab = structuredClone((await call("app_get_config", {})).config);
  offCollab.policy.auditOnly = false;
  offCollab.policy.collabMode = "off";
  await call("app_save_config", { config: offCollab });
  const beforeWake = starts.length;
  broker.sendMessage(execBatch.group_id, "exec", { to: "adv", kind: "handoff", body: "should not wake" });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(starts.length, beforeWake, "standby peer must not wake when collabMode=off");
  const execJob = manager.get(execStart.jobId)!;
  assert.deepEqual(server["inheritedCollab"](execJob), {});
  finish(execStart.jobId, "sess-exec-off", "done");
});

test("Audit fixes: P1-03 standby command closures & fallback, P1-04 auto-batch rebuild, P1-06 multi-message catch-up", async (t) => {
  const { workdir, call, broker, starts, finish } = fixture(t, { collabMode: "auto-batch" });

  // P1-04: auto-batch rebuilds qualifying workers with collab fallback binding propagation
  const abCfg = structuredClone((await call("app_get_config", {})).config);
  abCfg.policy.autoFallback = true;
  abCfg.fallbackExecutionProfile = abCfg.models.find((m: { harness: string; id: string }) => m.harness === "claude")?.id;
  await call("app_save_config", { config: abCfg });
  const ab = await call("StartBatch", {
    workdir,
    tasks: [
      { prompt: "task A", role: "execution", sandbox: "workspace-write" },
      { prompt: "task B", role: "advisor", sandbox: "read-only" },
    ],
  });
  assert.ok(ab.group_id);
  const startA = starts.find(s => s.jobId === ab.job_ids[0])!;
  assert.ok(startA.prep.collab);
  assert.equal(startA.prep.collab.groupId, ab.group_id);
  assert.ok(startA.prep.fallbackPrep);
  const fbA = startA.prep.fallbackPrep!(null);
  assert.ok(fbA, "auto-batched fallback should be built");
  assert.equal(fbA!.collab_group_id, startA.prep.collab_group_id);
  assert.equal(fbA!.collab_peer_handle, startA.prep.collab_peer_handle);

  // P1-03: standby Codex activation uses single Prep object so createCommand sees updated worktree cwd & fallback keeps <collab_wake>
  const relay = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "writer", peer_handle: "writer", role: "execution", sandbox: "workspace-write" },
      {
        prompt: "standby advisor",
        peer_handle: "adv",
        role: "advisor",
        sandbox: "read-only",
        standby: true,
        wake_on: ["handoff"],
        worktree: true,
      },
    ],
  });
  const writerStart = starts.find(s => s.prep.collab_group_id === relay.group_id && s.prep.collab_peer_handle === "writer")!;
  broker.sendMessage(relay.group_id, "writer", { to: "adv", kind: "handoff", body: "check worktree" });
  const advStart = await waitFor(() => starts.find(s => s.prep.collab_group_id === relay.group_id && s.prep.collab_peer_handle === "adv"));
  assert.match(advStart.prep.prompt, /<collab_wake/);
  if (advStart.prep.worktree) {
    const outFile = path.join(os.tmpdir(), "dummy-out.txt");
    const cmdArgs = advStart.prep.createCommand(outFile, null);
    const cIdx = cmdArgs.indexOf("-C");
    if (cIdx >= 0) assert.equal(cmdArgs[cIdx + 1], advStart.prep.cwd);
  }
  if (advStart.prep.fallbackPrep) {
    const advFb = advStart.prep.fallbackPrep(advStart.prep.worktree);
    if (advFb) assert.match(advFb.prompt, /<collab_wake/);
  }
  finish(writerStart.jobId, "sess-w-p103", "done");
  finish(advStart.jobId, "sess-a-p103", "done");

  // P1-06: two unread wake-triggering messages arriving mid-turn cover BOTH seqs in catch-up wake
  const multi = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "w", peer_handle: "w", role: "execution", sandbox: "workspace-write", wake_on: ["question"], max_wake_rounds: 2 },
      { prompt: "r", peer_handle: "r", role: "advisor", sandbox: "read-only", wake_on: [] },
    ],
  });
  const wStart = starts.find(s => s.prep.collab_group_id === multi.group_id && s.prep.collab_peer_handle === "w")!;
  broker.markPeerRunning(multi.group_id, "w");
  broker.sendMessage(multi.group_id, "r", { to: "w", kind: "question", body: "first question" });
  broker.sendMessage(multi.group_id, "r", { to: "w", kind: "question", body: "second question" });
  finish(wStart.jobId, "sess-w-multi", "done");
  const wakeStart = await waitFor(() =>
    starts.find(s => s.jobId !== wStart.jobId && s.prep.collab_group_id === multi.group_id && s.prep.collab_peer_handle === "w"),
  );
  assert.match(wakeStart.prep.prompt, /after_seq=0/);
  assert.match(wakeStart.prep.prompt, /ack_seqs=\[1,2\]/);
});

test("Audit fixes: P2-01/P2-02 wait.mjs --group missing & pruned, P2-03 resume --group, P2-04/P2-05 wake token & budget rollback, P2-07 out-of-order refresh", async (t) => {
  const { root, workdir, call, broker, starts, finish } = fixture(t);

  // P2-01: wait.mjs --group fails non-zero when group signal is missing after grace window
  const missingDir = path.join(root, "live-missing");
  fs.mkdirSync(missingDir, { recursive: true });
  const missingRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [waitScript, "--dir", missingDir, "--mode", "all", "--group", "cg_deadbeef01234567"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
    child.on("close", code => resolve({ code, stderr }));
  });
  assert.equal(missingRes.code, 1);
  assert.match(missingRes.stderr, /missing or unreadable/i);

  // P2-02: wait.mjs --group succeeds when pruned historical job id is listed in terminal_job_ids
  const prunedDir = path.join(root, "live-pruned");
  fs.mkdirSync(path.join(prunedDir, "collab-groups"), { recursive: true });
  fs.writeFileSync(
    path.join(prunedDir, "collab-groups", "cg_0123456789abcdef.json"),
    JSON.stringify({
      group_id: "cg_0123456789abcdef",
      status: "closed",
      settled: true,
      all_job_ids: ["job_pruned_1"],
      terminal_job_ids: ["job_pruned_1"],
      server_pid: process.pid,
    }),
  );
  const prunedRes = await new Promise<{ code: number | null }>((resolve) => {
    const child = spawn(process.execPath, [waitScript, "--dir", prunedDir, "--mode", "all", "--group", "cg_0123456789abcdef"], { stdio: "ignore" });
    child.on("close", code => resolve({ code }));
  });
  assert.equal(prunedRes.code, 0);

  // P2-03: async ResumeTask on a relay group includes --group in wait_command
  const relay = await call("StartBatch", {
    workdir,
    collab: true,
    tasks: [
      { prompt: "w", peer_handle: "w", role: "execution", sandbox: "workspace-write" },
      { prompt: "r", peer_handle: "r", role: "advisor", sandbox: "read-only", standby: true, wake_on: ["handoff"] },
    ],
  });
  const wStart = starts.find(s => s.prep.collab_group_id === relay.group_id && s.prep.collab_peer_handle === "w")!;
  finish(wStart.jobId, "sess-resume-grp", "done");
  const resumed = await call("ResumeTask", {
    session_id: "sess-resume-grp", workdir, prompt: "continue",
    collab: true, group_id: relay.group_id, peer_handle: "w", async: true,
  });
  assert.ok(resumed.wait_command.includes(`--group "${relay.group_id}"`), resumed.wait_command);

  // P2-04 & P2-05: wake token prevents late launch after lease expiry & failed wake rolls back wakeCount/lastWakeSeq
  const g = broker.createGroup("conv-token");
  broker.registerPeer(g.groupId, { handle: "adv", role: "advisor", sandbox: "read-only", standby: true, wakeOn: ["handoff"], maxWakeRounds: 1 });
  const begun1 = broker.beginPeerWake(g.groupId, "adv", 1);
  assert.equal(begun1.ok, true);
  assert.equal(broker.isWakeTokenCurrent(g.groupId, "adv", begun1.wakeToken), true);
  broker.failPeerWake(g.groupId, "adv", "standby", "capacity full", { wakeToken: begun1.wakeToken });
  const peerAfterFail = broker.getGroup(g.groupId)!.peers.get("adv")!;
  assert.equal(peerAfterFail.wakeCount, 0, "failed wake must roll back wakeCount");
  assert.equal(peerAfterFail.lastWakeSeq, 0, "failed wake must roll back lastWakeSeq");
  const begun2 = broker.beginPeerWake(g.groupId, "adv", 1);
  assert.equal(begun2.ok, true);
  assert.equal(broker.completePeerWakeLaunch(g.groupId, "adv", begun1.wakeToken), false, "stale wake token rejected");
  assert.equal(broker.completePeerWakeLaunch(g.groupId, "adv", begun2.wakeToken), true);

  // P2-07: out-of-order refreshPeerChangedFiles across workspaceVersion cannot overwrite newer cache
  let resolveOld!: (v: any) => void;
  const oldPromise = new Promise(r => { resolveOld = r; });
  let callCount = 0;
  const raceBroker = new CollabBroker({
    dataDir: path.join(root, "race-data"),
    inspectPeer: async () => {
      callCount += 1;
      if (callCount === 1) return oldPromise;
      return { ok: true, mode: "status", entries: [{ path: "new.ts", status: "M" }], truncated: false };
    },
  });
  const rg = raceBroker.createGroup("conv-race");
  raceBroker.registerPeer(rg.groupId, { handle: "p", pinnedRoot: workdir });
  const p1 = raceBroker.refreshPeerChangedFiles(rg.groupId, "p");
  raceBroker.updatePeerWorkspace(rg.groupId, "p", { pinnedRoot: path.join(workdir, "sub") });
  await raceBroker.refreshPeerChangedFiles(rg.groupId, "p");
  resolveOld({ ok: true, mode: "status", entries: [{ path: "stale.ts", status: "M" }], truncated: false });
  await p1;
  const files = raceBroker.getGroup(rg.groupId)!.peers.get("p")!.changedFiles;
  assert.deepEqual(files, [{ path: "new.ts", status: "M" }]);
});

test("Round 2 audit fixes: oversized wake pagination, worktree invalidation & truncation, live group pruning, closeGroup accuracy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v12-r2-"));
  const workdir = path.join(root, "ws");
  fs.mkdirSync(workdir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // P1-06: Two 30K-char unread messages exceed 48K mailbox page, so wake batch covers only the first
  const broker = new CollabBroker({ dataDir: path.join(root, "data") });
  const g = broker.createGroup("conv-r2");
  broker.registerPeer(g.groupId, { handle: "writer", pinnedRoot: workdir });
  broker.registerPeer(g.groupId, { handle: "adv", pinnedRoot: workdir, standby: true, wakeOn: ["handoff"], maxWakeRounds: 5 });
  broker.sendMessage(g.groupId, "writer", { to: "adv", kind: "handoff", subject: "big1", body: "a".repeat(30_000) });
  broker.sendMessage(g.groupId, "writer", { to: "adv", kind: "handoff", subject: "big2", body: "b".repeat(30_000) });
  const page1 = broker.findPendingUnreadWakeMessages(g.groupId, "adv");
  assert.equal(page1.length, 1);
  assert.equal(page1[0].subject, "big1");
  const begun = broker.beginPeerWake(g.groupId, "adv", page1[0].seq);
  assert.equal(begun.ok, true);
  assert.equal(broker.getGroup(g.groupId)!.peers.get("adv")!.lastWakeSeq, page1[0].seq);
  broker.completePeerWakeLaunch(g.groupId, "adv", begun.wakeToken);
  broker.readMailbox(g.groupId, "adv", { ack_seqs: [page1[0].seq] });
  const page2 = broker.findPendingUnreadWakeMessages(g.groupId, "adv");
  assert.equal(page2.length, 1);
  assert.equal(page2[0].subject, "big2");
  broker.markPeerTerminal(g.groupId, "adv", "done", "reviewed big1");
  const begun2 = broker.beginPeerWake(g.groupId, "adv", page2[0].seq);
  assert.equal(begun2.ok, true);
  assert.equal(begun2.wakeRound, 2);
  assert.equal(broker.getGroup(g.groupId)!.peers.get("adv")!.lastWakeSeq, page2[0].seq);
  broker.closeGroup(g.groupId);
  const closedStatus = broker.getGroupStatus(g.groupId);
  assert.equal(closedStatus.status, "closed");
  assert.equal(closedStatus.settled, true);
  assert.equal(broker.getGroup(g.groupId)!.peers.get("writer")!.logicalStatus, "cancelled");
  assert.equal(broker.getGroup(g.groupId)!.peers.get("adv")!.logicalStatus, "cancelled");
  assert.equal(broker.getGroup(g.groupId)!.peers.get("adv")!.wakePending, false);

  // P2-07: updateWorktreeStatus invalidates cache and 24 files reports changed_files_truncated=true
  let resolveWt!: (v: any) => void;
  const wtPending = new Promise(r => { resolveWt = r; });
  const wtPath = path.join(root, "wt-1");
  const wtBroker = new CollabBroker({
    dataDir: path.join(root, "wt-data"),
    inspectPeer: async () => wtPending,
  });
  const wg = wtBroker.createGroup("conv-wt");
  wtBroker.registerPeer(wg.groupId, { handle: "p", pinnedRoot: wtPath, worktreePath: wtPath, worktreeStatus: "available" });
  const inflight = wtBroker.refreshPeerChangedFiles(wg.groupId, "p");
  wtBroker.updateWorktreeStatus(wtPath, "removed");
  resolveWt({
    ok: true,
    mode: "status",
    entries: Array.from({ length: 24 }, (_, i) => ({ path: `f${i}.ts`, status: "M" })),
    truncated: false,
  });
  await inflight;
  assert.equal(wtBroker.getGroup(wg.groupId)!.peers.get("p")!.changedFiles, null, "stale inspection must not repopulate removed worktree");

  const truncBroker = new CollabBroker({
    dataDir: path.join(root, "trunc-data"),
    inspectPeer: async () => ({
      ok: true,
      mode: "status",
      entries: Array.from({ length: 24 }, (_, i) => ({ path: `f${i}.ts`, status: "M" })),
      truncated: false,
    }),
  });
  const tg = truncBroker.createGroup("conv-trunc");
  truncBroker.registerPeer(tg.groupId, { handle: "p", pinnedRoot: workdir });
  await truncBroker.refreshPeerChangedFiles(tg.groupId, "p");
  const status = truncBroker.getGroupStatus(tg.groupId);
  assert.equal(status.peers[0].changed_files?.length, 20);
  assert.equal(status.peers[0].changed_files_count, 24);
  assert.equal(status.peers[0].changed_files_truncated, true);

  // live-signals: pruneStale() runs on collab-groups even when root has no job files and preserves live active groups
  const liveDir = path.join(root, "live-r2");
  const nowMs = Date.UTC(2026, 0, 10);
  const store = new LiveSignalStore({ dir: liveDir, now: () => nowMs });
  store.writeCollabGroup({
    group_id: "cg_1111111111111111",
    conversation_id: "conv-live",
    status: "active",
    settled: false,
    relay_enabled: true,
    message_count: 0,
    total_wake_rounds: 0,
    active_job_ids: ["j1"],
    all_job_ids: ["j1"],
    terminal_job_ids: [],
    standby_peers: [],
    server_pid: process.pid,
    updated_at_ms: nowMs,
  });
  store.writeCollabGroup({
    group_id: "cg_2222222222222222",
    conversation_id: "conv-closed",
    status: "closed",
    settled: true,
    relay_enabled: true,
    message_count: 0,
    total_wake_rounds: 0,
    active_job_ids: [],
    all_job_ids: [],
    terminal_job_ids: [],
    standby_peers: [],
    server_pid: process.pid,
    updated_at_ms: nowMs,
  });
  const oldClosedPath = path.join(liveDir, "collab-groups", "cg_2222222222222222.json");
  const oldActivePath = path.join(liveDir, "collab-groups", "cg_1111111111111111.json");
  const oldDate = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldClosedPath, oldDate, oldDate);
  fs.utimesSync(oldActivePath, oldDate, oldDate);
  store.pruneStale();
  assert.equal(fs.existsSync(oldClosedPath), false, "expired closed group signal should be pruned even with 0 job files");
  assert.equal(fs.existsSync(oldActivePath), true, "live active unsettled group signal must be preserved");
});

test("Round 3 audit fixes: async auth guards, interleaved wake pagination, quick-toggle merge, total_count, resume rollback, closed group signal, multi-sender wake", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v12-r3-"));
  const workdir = path.join(root, "ws");
  fs.mkdirSync(workdir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. P1-01: re-check authorizeAttempt after async collab binding & async pool eviction
  {
    let auditOnly = false;
    let createCmdCalls = 0;
    let cleanupCalls = 0;
    const job = new Job({
      job_id: "r3-bi-auth",
      prompt: "test",
      label: "r3",
      backend: "codex",
      harness_id: "codex",
      profile_id: null,
      model: "test-model",
      reasoning_effort: null,
      workdir,
      worktree: null,
      role: "execution",
      originSandbox: "workspace-write",
      effectiveSandbox: "workspace-write",
      order: 1,
      now: () => Date.now(),
    });
    const prep: PreparedRun = {
      backend: "codex",
      harness_id: "codex",
      profile_id: null,
      model: "test-model",
      reasoning_effort: null,
      label: "r3",
      resumeSessionId: null,
      createCommand: () => [process.execPath, "-e", "process.exit(0)"],
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: workdir,
      workdir,
      worktree: null,
      useWorktree: false,
      prompt: "test",
      sandbox: "workspace-write",
      role: "execution",
      collab: {
        groupId: "cg_0000000000000001",
        peerHandle: "w1",
        acquireAttemptBinding: async () => {
          auditOnly = true;
          return {
            bindingId: "b1",
            groupId: "cg_0000000000000001",
            peerHandle: "w1",
            harness: "codex",
            transport: "codex-app-server",
            bootstrapPath: path.join(root, "boot.json"),
            allowedCollabTools: new Set(),
            cleanup: () => { cleanupCalls += 1; },
          };
        },
      },
      bidirectional: {
        protocol: "codex-app-server",
        resolvedPath: process.execPath,
        allowOneShotFallback: false,
        createCommand: () => {
          createCmdCalls += 1;
          return [process.execPath, "-e", "process.exit(0)"];
        },
      },
    };
    const biOutcome = await runPreparedJob(job, prep, process.env, {
      authorizeAttempt: () => (auditOnly ? "blocked by auditOnly" : null),
    });
    assert.equal(biOutcome.isError, true);
    assert.equal(biOutcome.noRetryOrFallback, true);
    assert.match(biOutcome.error ?? "", /auditOnly/);
    assert.equal(createCmdCalls, 0, "must not construct bidirectional command when blocked post-binding");
    assert.equal(cleanupCalls, 1, "must clean up acquired binding when blocked post-binding");

    // Also test async sessionPool.evict path inside runBidirectionalTurn
    auditOnly = false;
    let evictCalls = 0;
    const poolResult = await runBidirectionalTurn({
      job,
      prep: { ...prep, collab: undefined, disableSessionPool: true, resumeSessionId: "sess-1" },
      spec: prep.bidirectional!,
      env: process.env,
      sessionPool: {
        size: 1,
        evict: async () => { evictCalls += 1; auditOnly = true; },
        evictBySessionId: async () => {},
        closeAll: async () => {},
      },
      authorizeAttempt: () => (auditOnly ? "blocked after evict" : null),
    });
    assert.equal(poolResult.kind, "completed");
    assert.equal(poolResult.outcome.isError, true);
    assert.equal(poolResult.outcome.noRetryOrFallback, true);
    assert.equal(evictCalls, 1);
    assert.equal(createCmdCalls, 0, "must not construct command when blocked after async pool evict");
  }

  // 2. P1-06: interleaved non-trigger messages count toward wake pagination budget
  {
    const broker = new CollabBroker({ dataDir: path.join(root, "p1-06") });
    const g = broker.createGroup("conv-r3-p106");
    broker.registerPeer(g.groupId, { handle: "writer", pinnedRoot: workdir });
    broker.registerPeer(g.groupId, { handle: "adv", pinnedRoot: workdir, standby: true, wakeOn: ["question"], maxWakeRounds: 5 });
    const m1 = broker.sendMessage(g.groupId, "writer", { to: "adv", kind: "question", subject: "q1", body: "a".repeat(10_000) });
    const m2 = broker.sendMessage(g.groupId, "writer", { to: "adv", kind: "note", subject: "n2", body: "b".repeat(32_000) });
    const m3 = broker.sendMessage(g.groupId, "writer", { to: "adv", kind: "question", subject: "q3", body: "c".repeat(10_000) });

    const wave1 = broker.findPendingUnreadWakeMessages(g.groupId, "adv");
    assert.deepEqual(wave1.map(m => m.seq), [m1.seq], "seq 2 note (32K) consumes page budget so wave 1 stops before seq 3");
    const begun1 = broker.beginPeerWake(g.groupId, "adv", wave1[0]!.seq, { coveredSeqs: wave1.map(m => m.seq) });
    assert.equal(begun1.ok, true);
    broker.completePeerWakeLaunch(g.groupId, "adv", begun1.wakeToken);
    const page1 = broker.readMailbox(g.groupId, "adv", { after_seq: 0, max_chars: 48_000 });
    assert.deepEqual(page1.messages.map(m => m.seq), [m1.seq, m2.seq]);
    assert.equal(page1.truncated, true);
    assert.equal(page1.next_after_seq, m2.seq);
    broker.markPeerTerminal(g.groupId, "adv", "done", "handled page 1");
    const wave2 = broker.findPendingUnreadWakeMessages(g.groupId, "adv");
    assert.deepEqual(wave2.map(m => m.seq), [m3.seq], "seq 3 must still wake on the next turn");
  }

  // 3. P1 (UI): toggleAuditOnlyQuick updates textarea when clean, merges when dirty, and defers merge while raw JSON is invalid
  {
    const appSource = fs.readFileSync(path.join(repoRoot, "web/src/app.ts"), "utf8");
    const fnStart = appSource.indexOf("async function toggleAuditOnlyQuick()");
    const fnEnd = appSource.indexOf("\nfunction refreshSettingsDetectionViews", fnStart);
    assert.ok(fnStart >= 0 && fnEnd > fnStart);
    const fnBody = appSource.slice(fnStart, fnEnd);
    assert.match(fnBody, /const rawDirty = el\.rawJsonTextarea\.value\.trim\(\) !== lastSyncedRawJson\.trim\(\)/);
    assert.match(fnBody, /if \(!rawDirty\) \{\s*el\.rawJsonTextarea\.value = lastSyncedRawJson;\s*pendingRawAuditOnlyMerge = null;/);
    assert.match(fnBody, /pendingRawAuditOnlyMerge = confirmedAuditOnly;/);
    assert.match(appSource, /function reconcilePendingAuditOnlyIntoRawJson\(\): void/);
    assert.match(appSource, /const merged = applyPendingRawAuditOnlyMerge\(parsed\);/);
  }

  // 4. P2-07: total_count preserves full filtered manifest count (250 files) despite 8K status page cap
  {
    const bigRepo = path.join(root, "big-repo");
    makeGitRepo(bigRepo);
    for (let i = 0; i < 250; i++) {
      fs.writeFileSync(path.join(bigRepo, `very-long-manifest-filename-padding-to-exceed-page-budget-${String(i).padStart(3, "0")}.ts`), `export const n = ${i};\n`);
    }
    const inspected = await inspectPeerWorkspace({
      pinnedRoot: bigRepo,
      canonicalRepoRoot: bigRepo,
      repoSubdirPrefix: "",
      baseCommit: null,
      worktreeStatus: "shared",
      ownedPaths: [],
    }, {
      mode: "status",
      maxChars: 8000,
      redact: s => s,
    });
    assert.equal(inspected.ok, true);
    assert.equal(inspected.truncated, true);
    assert.ok((inspected.entries?.length ?? 0) < 250);
    assert.equal(inspected.total_count, 250);

    const broker = new CollabBroker({ dataDir: path.join(root, "p2-07"), inspectPeer: inspectPeerWorkspace });
    const g = broker.createGroup("conv-r3-p207");
    broker.registerPeer(g.groupId, { handle: "w", pinnedRoot: bigRepo, canonicalRepoRoot: bigRepo });
    await broker.refreshPeerChangedFiles(g.groupId, "w");
    const status = broker.getGroupStatus(g.groupId);
    assert.equal(status.peers[0]!.changed_files?.length, 20);
    assert.equal(status.peers[0]!.changed_files_count, 250);
    assert.equal(status.peers[0]!.changed_files_truncated, true);
  }

  // 5. NEW P2: failed resume while capacity exhausted restores existing 'done' peer cleanly
  {
    const fx = fixture(t);
    const { broker, call, finish, manager, request } = fx;
    const batch = await call("StartBatch", {
      workdir: fx.workdir,
      collab: true,
      tasks: [
        {
          prompt: "initial work",
          peer_handle: "w",
          harness: "codex",
          model: "codex-default",
          sandbox: "workspace-write",
          owned_paths: ["src/a.ts"],
          wake_on: ["handoff"],
          max_wake_rounds: 3,
        },
        {
          prompt: "standby peer",
          peer_handle: "adv",
          role: "advisor",
          harness: "codex",
          model: "codex-default",
          standby: true,
          wake_on: ["handoff"],
          max_wake_rounds: 3,
        },
      ],
    });
    const groupId = batch.group_id as string;
    const jobId = batch.job_ids[0] as string;
    const prevJob = manager.get(jobId)!;
    prevJob.final_output = "finished cleanly";
    finish(jobId, "sess-resume-r3");

    const origCreateJob = manager.createJob.bind(manager);
    manager.createJob = () => { throw new Error("Maximum job capacity reached"); };
    let res: Record<string, any>;
    try {
      res = await request("ResumeTask", {
        session_id: "sess-resume-r3",
        prompt: "continue",
        collab: true,
        collab_group_id: groupId,
        peer_handle: "w",
        owned_paths: ["src/changed.ts"],
      });
    } finally {
      manager.createJob = origCreateJob;
    }
    assert.equal(res.isError, true);
    assert.match(res.content?.[0]?.text ?? "", /capacity/i);

    const restored = broker.getGroup(groupId)!.peers.get("w")!;
    assert.equal(restored.logicalStatus, "done", "failed resume must not corrupt established done peer to error");
    assert.equal(restored.lastSummary, "finished cleanly");
    assert.deepEqual(restored.ownedPaths, ["src/a.ts"], "failed resume must restore prior ownedPaths");
    const wake = broker.beginPeerWake(groupId, "w", 1);
    assert.equal(wake.ok, true, "subsequent automatic wake must still succeed after failed resume");
    broker.failPeerWake(groupId, "w", "done", "cleanup test", { wakeToken: wake.wakeToken });
  }

  // 5b. Round 4 P2-01: failed resume registering a brand-new peer removes it instead of leaving dangling 'queued'
  {
    const fx = fixture(t);
    const { broker, call, finish, manager, request } = fx;
    const batch = await call("StartBatch", {
      workdir: fx.workdir,
      collab: true,
      tasks: [
        {
          prompt: "work",
          peer_handle: "w1",
          harness: "codex",
          model: "codex-default",
          sandbox: "workspace-write",
        },
        {
          prompt: "standby",
          peer_handle: "adv",
          role: "advisor",
          harness: "codex",
          model: "codex-default",
          standby: true,
          wake_on: ["handoff"],
        },
      ],
    });
    const groupId = batch.group_id as string;
    finish(batch.job_ids[0] as string, "sess-base-r4");

    const origCreateJob = manager.createJob.bind(manager);
    manager.createJob = () => { throw new Error("Maximum job capacity reached"); };
    let res: Record<string, any>;
    try {
      res = await request("ResumeTask", {
        session_id: "sess-untracked-new-peer-r4",
        prompt: "continue as brand-new peer",
        harness: "codex",
        model: "codex-default",
        workdir: fx.workdir,
        collab: true,
        group_id: groupId,
        peer_handle: "newpeer",
      });
    } finally {
      manager.createJob = origCreateJob;
    }
    assert.equal(res.isError, true);
    assert.match(res.content?.[0]?.text ?? "", /capacity/i);
    assert.equal(broker.getGroup(groupId)!.peers.has("newpeer"), false, "failed resume of newly registered peer must remove dangling queued peer");
    assert.equal(broker.getGroupStatus(groupId).settled, true, "group must still settle with no dangling queued peer");
  }

  // 6. NEW P2: closed group signal refreshes terminal_job_ids when associated job finishes
  {
    const fx = fixture(t);
    const { broker, call, finish, root: fxRoot } = fx;
    const batch = await call("StartBatch", {
      workdir: fx.workdir,
      collab: true,
      tasks: [
        {
          prompt: "work",
          peer_handle: "w",
          harness: "codex",
          model: "codex-default",
          sandbox: "workspace-write",
        },
        {
          prompt: "standby",
          peer_handle: "adv",
          role: "advisor",
          harness: "codex",
          model: "codex-default",
          standby: true,
          wake_on: ["handoff"],
        },
      ],
    });
    const groupId = batch.group_id as string;
    const jobId = batch.job_ids[0] as string;

    broker.closeGroup(groupId);
    const sigPath = path.join(fxRoot, "live", "collab-groups", `${groupId}.json`);
    const midSig = JSON.parse(fs.readFileSync(sigPath, "utf8"));
    assert.equal(midSig.status, "closed");
    assert.deepEqual(midSig.active_job_ids, [jobId]);
    assert.deepEqual(midSig.terminal_job_ids, []);

    finish(jobId, "sess-close-r3");
    const endSig = JSON.parse(fs.readFileSync(sigPath, "utf8"));
    assert.equal(endSig.status, "closed");
    assert.deepEqual(endSig.active_job_ids, []);
    assert.deepEqual(endSig.terminal_job_ids, [jobId]);
  }

  // 7. NEW P2: multi-sender wake refreshes & labels each actual handoff sender's changed files
  {
    const fx = fixture(t);
    const server = fx.server as any;
    const broker: CollabBroker = fx.broker;
    const g = broker.createGroup("conv-v12");
    broker.registerPeer(g.groupId, { handle: "alice", pinnedRoot: fx.workdir });
    broker.registerPeer(g.groupId, { handle: "bob", pinnedRoot: fx.workdir });
    broker.registerPeer(g.groupId, { handle: "adv", pinnedRoot: fx.workdir, standby: true, wakeOn: ["question", "handoff"], maxWakeRounds: 3 });
    const alicePeer = broker.getGroup(g.groupId)!.peers.get("alice")!;
    const bobPeer = broker.getGroup(g.groupId)!.peers.get("bob")!;
    alicePeer.changedFiles = [{ path: "alice.ts", status: "M" }];
    bobPeer.changedFiles = [{ path: "bob.ts", status: "M" }];

    const qMsg = broker.sendMessage(g.groupId, "alice", { to: "adv", kind: "question", subject: "q", body: "question?" });
    const hMsg = broker.sendMessage(g.groupId, "bob", { to: "adv", kind: "handoff", subject: "h", body: "ready" });
    const notice = server.buildWakeNotice(g.groupId, [qMsg, hMsg], 1, 3) as string;
    assert.match(notice, /from @bob/);
    assert.match(notice, /bob\.ts/);
    assert.doesNotMatch(notice, /alice\.ts/);
  }
});

test("app_collab_join_session: creates/joins active groups, validates policy & isolation, and Settings config round-trips persistThinking/displayName/env/defaultSandbox", async t => {
  const fx = fixture(t);
  const { call, request, finish, broker, manager, workdir, server } = fx;

  // 1. Settings UI fields round-trip (persistThinking, displayName, masked env, model defaultSandbox)
  const initial = await call("app_get_config", {});
  const edited = structuredClone(initial.config);
  edited.persistThinking = true;
  edited.harnesses.codex.displayName = "Codex Custom Name";
  edited.harnesses.codex.env = { FOO_API_KEY: "super-secret-value-1234", PLAIN_FLAG: "1" };
  const targetModel = edited.models.find((m: any) => m.id === "codex-default");
  assert.ok(targetModel);
  targetModel.defaultSandbox = "read-only";

  const saved = await call("app_save_config", { config: edited, expected_revision: initial.revision });
  assert.equal(saved.ok, true);
  assert.equal(saved.config.persistThinking, true);
  assert.equal(saved.config.harnesses.codex.displayName, "Codex Custom Name");
  assert.equal(saved.config.harnesses.codex.env.FOO_API_KEY, "••••••••");
  assert.equal(saved.config.harnesses.codex.env.PLAIN_FLAG, "••••••••");
  assert.equal(saved.config.models.find((m: any) => m.id === "codex-default").defaultSandbox, "read-only");

  // Saving masked values back preserves the real secret on disk.
  const reSaved = await call("app_save_config", { config: saved.config, expected_revision: saved.revision });
  assert.equal(reSaved.ok, true);
  const rawOnDisk = (server as any).configStore.getConfig();
  assert.equal(rawOnDisk.harnesses.codex.env.FOO_API_KEY, "super-secret-value-1234");
  assert.equal(rawOnDisk.harnesses.codex.env.PLAIN_FLAG, "1");

  // 2. Start a standalone idle worker with a resumable session, plus a session-less worker
  const soloStart = await call("StartTask", {
    prompt: "Initial standalone task",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-alpha");
  const soloJobId = soloStart.job_id as string;
  finish(soloJobId, "sess-solo-join-1");

  const noSessStart = await call("StartTask", {
    prompt: "Sessionless task",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-alpha");
  const noSessJobId = noSessStart.job_id as string;
  finish(noSessJobId);

  // Reject missing session_id
  const noSessRes = await request("app_collab_join_session", {
    job_id: noSessJobId,
    prompt: "join",
  });
  assert.equal(noSessRes.isError, true);
  assert.match(noSessRes.content?.[0]?.text ?? "", /session_id/i);

  // Join without group_id -> creates a new group with handle, owned_paths, wake_on, max_wake_rounds
  const createdJoin = await call("app_collab_join_session", {
    job_id: soloJobId,
    prompt: "Join and wait",
    peer_handle: "solo-peer",
    owned_paths: ["src/"],
    wake_on: ["handoff", "question"],
    max_wake_rounds: 2,
  });
  assert.equal(createdJoin.ok, true);
  const createdGroupId = createdJoin.group_id as string;
  assert.match(createdGroupId, /^cg_[0-9a-f]{16}$/);
  assert.equal(createdJoin.peer_handle, "solo-peer");
  const createdPeer = broker.getGroup(createdGroupId)!.peers.get("solo-peer")!;
  assert.deepEqual(createdPeer.ownedPaths, ["src/"]);
  assert.deepEqual(createdPeer.wakeOn, ["handoff", "question"]);
  assert.equal(createdPeer.maxWakeRounds, 2);
  finish(createdJoin.job_id as string, "sess-solo-join-1");

  // Join another idle session from the same conversation into the existing active group
  const secondStart = await call("StartTask", {
    prompt: "Second worker task",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-alpha");
  finish(secondStart.job_id as string, "sess-second-join-2");

  const joinedExisting = await call("app_collab_join_session", {
    job_id: secondStart.job_id,
    group_id: createdGroupId,
    prompt: "Coordinate with solo-peer",
    peer_handle: "helper",
  });
  assert.equal(joinedExisting.ok, true);
  assert.equal(joinedExisting.group_id, createdGroupId);
  assert.equal(joinedExisting.peer_handle, "helper");
  assert.equal(broker.getGroup(createdGroupId)!.peers.size, 2);
  finish(joinedExisting.job_id as string, "sess-second-join-2");

  // Reject cross-conversation join
  const otherConvStart = await call("StartTask", {
    prompt: "Other conversation worker",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-beta");
  finish(otherConvStart.job_id as string, "sess-other-conv-3");
  const crossConvRes = await request("app_collab_join_session", {
    job_id: otherConvStart.job_id,
    group_id: createdGroupId,
    prompt: "Try cross conv",
  });
  assert.equal(crossConvRes.isError, true);
  assert.match(crossConvRes.content?.[0]?.text ?? "", /different main conversation/i);

  // Reject invalid & closed group_id
  const invalidGroupRes = await request("app_collab_join_session", {
    job_id: otherConvStart.job_id,
    group_id: "not-a-group",
    prompt: "Try invalid",
  });
  assert.equal(invalidGroupRes.isError, true);

  await call("app_close_collab_group", { group_id: createdGroupId });
  const closedGroupRes = await request("app_collab_join_session", {
    job_id: otherConvStart.job_id,
    group_id: createdGroupId,
    prompt: "Try closed",
  });
  assert.equal(closedGroupRes.isError, true);
  assert.match(closedGroupRes.content?.[0]?.text ?? "", /closed/i);

  // Multi-session create with custom group_name (same conversation)
  const multiA = await call("StartTask", {
    prompt: "Multi A",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-gamma");
  finish(multiA.job_id as string, "sess-multi-a");
  const multiB = await call("StartTask", {
    prompt: "Multi B",
    harness: "codex",
    model: "codex-default",
    workdir,
    sandbox: "workspace-write",
  }, "conv-gamma");
  finish(multiB.job_id as string, "sess-multi-b");

  // Reject cross-conversation multi-session create
  const crossMultiRes = await request("app_collab_join_session", {
    job_ids: [multiA.job_id, otherConvStart.job_id],
    group_name: "Should Fail",
    prompt: "Try cross-conv multi",
  });
  assert.equal(crossMultiRes.isError, true);
  assert.match(crossMultiRes.content?.[0]?.text ?? "", /different Antigravity conversations/i);

  const multiJoined = await call("app_collab_join_session", {
    job_ids: [multiA.job_id, multiB.job_id],
    group_name: "API & UI sync",
    prompt: "Coordinate API and UI changes",
  });
  assert.equal(multiJoined.ok, true);
  assert.equal(multiJoined.joined_count, 2);
  assert.equal(multiJoined.group_name, "API & UI sync");
  const multiGroupId = multiJoined.group_id as string;
  assert.equal(broker.getGroup(multiGroupId)!.peers.size, 2);
  assert.equal(broker.getGroup(multiGroupId)!.conversationId, "conv-gamma");
  const listed = await call("app_list_collab_groups", {});
  const listedMulti = (listed.groups as Array<{ group_id: string; title?: string | null }>).find(
    (g) => g.group_id === multiGroupId,
  );
  assert.equal(listedMulti?.title, "API & UI sync");
  const detailMulti = await call("app_get_collab_group", { group_id: multiGroupId });
  assert.equal((detailMulti.group as { title?: string | null }).title, "API & UI sync");
  for (const item of multiJoined.joined as Array<{ job_id: string; session_id: string }>) {
    finish(item.job_id, item.session_id);
  }
  await call("app_close_collab_group", { group_id: multiGroupId });

  // Reject non-advisor session under auditOnly === true
  const auditCfg = structuredClone(reSaved.config);
  auditCfg.policy.auditOnly = true;
  const auditSaved = await call("app_save_config", { config: auditCfg, expected_revision: reSaved.revision });
  const auditBlocked = await request("app_collab_join_session", {
    job_ids: [otherConvStart.job_id],
    prompt: "Try write session in auditOnly",
  });
  assert.equal(auditBlocked.isError, true);
  assert.match(auditBlocked.content?.[0]?.text ?? "", /Audit-only mode/i);

  // Reject when collabMode === 'off'
  const offCfg = structuredClone(auditSaved.config);
  offCfg.policy.auditOnly = false;
  offCfg.policy.collabMode = "off";
  await call("app_save_config", { config: offCfg, expected_revision: auditSaved.revision });
  const offRes = await request("app_collab_join_session", {
    job_id: otherConvStart.job_id,
    prompt: "Try when off",
  });
  assert.equal(offRes.isError, true);
  assert.match(offRes.content?.[0]?.text ?? "", /collabMode='off'/i);
  assert.ok(manager.get(otherConvStart.job_id as string));
});

test("requireAudit switch: config default/validation, SessionStart guidance, Stop enforcement, and anti-loop cap", async (t) => {
  const def = defaultUserConfig({});
  assert.equal(def.policy.requireAudit, false);
  const legacy: Record<string, any> = structuredClone(def);
  delete legacy.policy.requireAudit;
  assert.equal(validateUserConfig(legacy).policy.requireAudit, false);
  const bad: Record<string, any> = structuredClone(def);
  bad.policy.requireAudit = "yes";
  assert.throws(() => validateUserConfig(bad), /requireAudit/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ho-req-audit-"));
  const workspace = path.join(root, "repo");
  const artifactDir = path.join(root, "artifact");
  const dataDir = path.join(root, "data");
  const liveDir = path.join(dataDir, "live");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(artifactDir, "scratch"), { recursive: true });
  fs.mkdirSync(liveDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const cfg = defaultUserConfig({});
  cfg.policy.requireAudit = true;
  cfg.harnesses.codex.enabled = true;
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify(cfg, null, 2));

  const env = { ...process.env, HARNESSES_DATA_DIR: dataDir };
  const conversationId = "11111111-2222-4333-8444-555555555555";
  const baseInput = { conversationId, cwd: workspace, workspacePaths: [workspace], artifactDirectoryPath: artifactDir };

  // SessionStart emits requireAudit=true and mandatory guidance
  const startMsg = handleSessionStart(baseInput, env).injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.match(startMsg, /requireAudit=true/);
  assert.match(startMsg, /Mandatory audit mode is ON/);

  // Exempt pure-text edit does not trigger Stop enforcement
  handlePreToolUse({ ...baseInput, toolCall: { name: "write_file", args: { Path: path.join(workspace, "README.md") } } }, env);
  const stopInput = { ...baseInput, terminationReason: "NO_TOOL_CALL", fullyIdle: true, continuationActive: false };
  assert.deepEqual(handleStop(stopInput, env), {});

  // Non-exempt workspace edit marks audit pending
  handlePreToolUse({ ...baseInput, toolCall: { name: "write_file", args: { Path: path.join(workspace, "src", "app.ts") } } }, env);

  // PreInvocation rewrite preserves audit pending state
  fs.writeFileSync(path.join(liveDir, "job-notice-0.json"), JSON.stringify({
    job_id: "job-notice-0",
    conversation_id: conversationId,
    status: "done",
    role: "execution",
    sandbox: "workspace-write",
    finished_at_ms: Date.now() - 10_000,
    updated_at_ms: Date.now() - 10_000,
  }));
  const noticeRes = handlePreInvocation(baseInput, env);
  assert.match(noticeRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /job-notice-0: done/);

  // First two Stop checks return decision: "continue"
  const block1 = handleStop(stopInput, env) as { decision?: string; reason?: string };
  assert.equal(block1.decision, "continue");
  assert.match(block1.reason ?? "", /requireAudit=true/);
  const block2 = handleStop(stopInput, env) as { decision?: string };
  assert.equal(block2.decision, "continue");

  // Third Stop check yields to anti-loop cap
  assert.deepEqual(handleStop(stopInput, env), {});

  // New non-exempt edit resets counter and enforces again
  const editStart = Date.now() - 10;
  handlePreToolUse({ ...baseInput, toolCall: { name: "edit_file", args: { Path: path.join(workspace, "src", "app.ts"), Target: "a\nb\nc\nd\ne\nf", Replacement: "x" } } }, env);
  const block3 = handleStop(stopInput, env) as { decision?: string };
  assert.equal(block3.decision, "continue");

  // Completed execution job does NOT clear requireAudit
  fs.writeFileSync(path.join(liveDir, "job-exec-1.json"), JSON.stringify({
    job_id: "job-exec-1",
    conversation_id: conversationId,
    status: "done",
    role: "execution",
    sandbox: "workspace-write",
    finished_at_ms: editStart + 5000,
    updated_at_ms: editStart + 5000,
  }));
  assert.equal((handleStop(stopInput, env) as { decision?: string }).decision, "continue");

  // Completed read-only Advisor job clears requireAudit
  fs.writeFileSync(path.join(liveDir, "job-adv-1.json"), JSON.stringify({
    job_id: "job-adv-1",
    conversation_id: conversationId,
    status: "done",
    role: "advisor",
    sandbox: "read-only",
    finished_at_ms: Date.now() + 5000,
    updated_at_ms: Date.now() + 5000,
  }));
  assert.deepEqual(handleStop(stopInput, env), {});
});

