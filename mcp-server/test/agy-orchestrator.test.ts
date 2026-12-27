import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { removeTempWorktree } from "../src/worktree.ts";
import { execFileSync } from "node:child_process";
import { OrchestratorServer } from "../src/server.ts";
import { cloneUserConfig, defaultUserConfig, validateUserConfig } from "../src/user-config.ts";
import { MAX_PLAN_FILE_BYTES, prepareExec, prepareResume, resolvePlanFile } from "../src/exec.ts";
import { handleSessionStart, handlePreToolUse, handlePreInvocation, handleStop } from "../src/hook-cli.ts";
import { getToolDefinition, WORKER_CARD_META } from "../src/tool-definitions.ts";
import { validateToolArguments } from "../src/validation.ts";
import { LiveSignalStore } from "../src/live-signals.ts";
import {
  consumePlanGrant, issuePlanGrant, normalizeContainmentPath, PLAN_GRANT_TTL_MS, resolvePlanGrantsDir,
} from "../src/plan-grants.ts";
import type { PreparedRun } from "../src/types.ts";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workdir = path.join(dir, "repo");
  fs.mkdirSync(workdir);
  const env = {
    HARNESSES_DATA_DIR: dir,
    PLUGIN_ROOT: dir,
    AGY_BRAIN_DIR: path.join(dir, "brain"),
    CODEX_CLI_PATH: process.execPath,
  };
  const config = defaultUserConfig(env);
  config.harnesses.codex!.command = process.execPath;
  const save = () => fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  return { dir, env, workdir, config, save };
}

test("ListHarnesses and session guidance resolve roleEfforts for shared default slots", async (t) => {
  const { config, env, server, call } = serverFixture(t);
  const profile = config.models.find((entry) => entry.id === "codex-default")!;
  config.defaultAdvisorProfile = profile.id;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["low"] },
    advisor: { allowedEfforts: ["high", "ultra"], defaultEffort: "high", userGatedEfforts: ["ultra"] },
  };
  server.configStore.save(config);
  const list = async () => (await call("ListHarnesses")).models as typeof config.models;
  const models = await list();
  const shared = models.find((entry) => entry.id === profile.id)!;
  assert.equal(shared.defaultEffort, "medium");
  assert.deepEqual(shared.allowedEfforts, profile.supportedEfforts);
  assert.deepEqual(shared.userGatedEfforts, profile.userGatedEfforts);
  assert.deepEqual(shared.roleEfforts, {
    execution: { allowedEfforts: ["low"], defaultEffort: "low", userGatedEfforts: [] },
    advisor: profile.roleEfforts.advisor,
  });
  assert.ok(models.filter((item) => item.id !== profile.id).every((item) => !("roleEfforts" in item)));
  const guidance = JSON.stringify(handleSessionStart({}, env));
  assert.ok(guidance.includes("defaultExecutionProfile=codex-default [low*] defaultAdvisorProfile=codex-default [high*, ultra] (gated: ultra)"));
  profile.roleEfforts = { advisor: {} };
  server.configStore.save(config);
  assert.deepEqual((await list()).find((entry) => entry.id === profile.id)?.roleEfforts, {
    advisor: { allowedEfforts: profile.supportedEfforts, defaultEffort: null, userGatedEfforts: [] },
  });
  for (const name of ["StartTask", "ResumeTask", "SteerTask", "ListHarnesses"]) {
    assert.match(getToolDefinition(name)!.description, /roleEfforts/);
  }
});

function serverFixture(t: TestContext, options: { history?: boolean; specialPaths?: boolean } = {}) {
  const data = fixture(t);
  data.config.policy.agyOrchestratorMode = "external-executor";
  data.save();
  const scriptDir = path.join(data.dir, "worker $env 'tools'");
  if (options.specialPaths) {
    fs.mkdirSync(scriptDir);
    fs.writeFileSync(path.join(scriptDir, "wait.mjs"), "");
  }
  const server = new OrchestratorServer({
    env: data.env,
    disableHistory: !options.history,
    ...(options.specialPaths ? { scriptDir, liveDir: path.join(scriptDir, "live") } : {}),
  });
  t.after(() => server.shutdown());
  const starts: PreparedRun[] = [];
  server.manager.startJob = async (_job, prep) => { starts.push(prep); };
  async function request(name: string, args = {}, _meta = {}) {
    const reply = await server.handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta },
    });
    assert.ok(reply && !Array.isArray(reply));
    return reply.result as Record<string, any>;
  }
  async function call(name: string, args = {}) {
    const result = await request(name, args);
    assert.ok(result.structuredContent, JSON.stringify(result.content));
    return result.structuredContent;
  }
  return { ...data, server, request, call, starts };
}

test("legacy policies default to hybrid, clone independently and expose configured mode", async (t) => {
  const { config, call } = serverFixture(t);
  assert.equal(defaultUserConfig().policy.agyOrchestratorMode, "hybrid");
  const legacy = JSON.parse(JSON.stringify(config));
  delete legacy.policy.agyOrchestratorMode;
  assert.equal(validateUserConfig(legacy).policy.agyOrchestratorMode, "hybrid");
  for (const mode of ["hybrid", "external-executor", "off"]) {
    legacy.policy.agyOrchestratorMode = mode;
    assert.equal(cloneUserConfig(validateUserConfig(legacy)).policy.agyOrchestratorMode, mode);
  }
  legacy.policy.agyOrchestratorMode = "invalid";
  assert.throws(() => validateUserConfig(legacy), /agyOrchestratorMode/);
  assert.equal((await call("ListHarnesses")).policy.agyOrchestratorMode, "external-executor");
});

test("plans preserve context on initial dispatch and fallback, with UTF-8 byte boundaries", (t) => {
  const { workdir, config, env } = fixture(t);
  fs.writeFileSync(path.join(workdir, "task.md"), "specification");
  const args = { workdir, prompt: "implement", context_files: ["task.md"], plan_file: "task.md" };
  const prep = prepareExec(args, env, config);
  assert.match(prep.prompt, /Attached Context Files[\s\S]*Attached Plan[\s\S]*specification\n\nimplement/);
  const retry = prepareExec({ ...args, prompt: prep.prompt }, env, config, {
    fromFallback: true, fallbackContextFiles: prep.contextFiles,
  });
  assert.equal(retry.prompt, prep.prompt);
  assert.deepEqual(retry.contextFiles, ["task.md"]);
  const prefix = "a".repeat(MAX_PLAN_FILE_BYTES - 1);
  fs.writeFileSync(path.join(workdir, "task.md"), prefix + "🌱tail");
  const { header } = resolvePlanFile(workdir, "task.md");
  assert.ok(header.includes(prefix + "\n[Truncated"));
  assert.doesNotMatch(header, /tail|�/);
  assert.deepEqual(resolvePlanFile(workdir, " "), { path: null, header: "" });
  assert.throws(() => resolvePlanFile(workdir, 1));
});

test("plan scope rejects traversal, sibling conversations, binary, directories and secret filenames", (t) => {
  const { dir, workdir, env } = fixture(t);
  const conv = path.join(env.AGY_BRAIN_DIR, "abc");
  fs.mkdirSync(conv, { recursive: true });
  const file = path.join(conv, "spec.yaml");
  fs.writeFileSync(file, "do: this");
  assert.match(resolvePlanFile(workdir, file, { conversationId: "abc", env }).header, /do: this/);
  for (const conversationId of [null, "other", ".", "..", "../abc", "a..b"]) {
    assert.throws(() => resolvePlanFile(workdir, file, { conversationId, env }));
  }
  const external = path.join(dir, "external.md");
  fs.writeFileSync(external, "outside");
  for (const input of [external, "../external.md"]) assert.throws(() => resolvePlanFile(workdir, input));
  fs.symlinkSync(dir, path.join(workdir, "escape"), "junction");
  assert.throws(() => resolvePlanFile(workdir, "escape/external.md"));
  for (const name of [".env", ".env.production.json", "secrets.yaml", "credentials.json", "plan.exe",
    "auth.json", ".credentials.json", "userToken.md", "mySecret.txt", "id_rsa.old.txt",
    ".netrc", ".npmrc", ".pypirc", "cert.pem", "cert.key"]) {
    fs.writeFileSync(path.join(workdir, name), "text");
    assert.throws(() => resolvePlanFile(workdir, name));
  }
  fs.mkdirSync(path.join(workdir, "dir.md"));
  assert.throws(() => resolvePlanFile(workdir, "dir.md"));
  for (const bytes of [[0, 65], [255]]) {
    fs.writeFileSync(path.join(workdir, "binary.md"), Buffer.from(bytes));
    assert.throws(() => resolvePlanFile(workdir, "binary.md"));
  }
});

test("native brain paths mount only for their conversation and summaries redact plan secrets", async (t) => {
  const { dir, workdir, starts, call } = serverFixture(t);
  for (const app of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
    const folder = path.join(dir, ".gemini", app, "brain", "session");
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "plan.markdown");
    fs.writeFileSync(file, "native plan");
    const options = { home: dir, env: {}, conversationId: "session" };
    assert.match(resolvePlanFile(workdir, file, options).header, /native plan/);
    assert.throws(() => resolvePlanFile(workdir, file, { ...options, conversationId: "another" }));
  }
  const secret = "sk-test-" + "x".repeat(32);
  fs.writeFileSync(path.join(workdir, "plan.md"), secret);
  const result = await call("StartTask", { workdir, plan_file: "plan.md", prompt: "implement" });
  assert.ok(starts[0]!.prompt.includes(secret));
  assert.ok(!JSON.stringify(result).includes(secret));
});

test("StartBatch validates its envelope and exposes worker annotations", () => {
  const tool = getToolDefinition("StartBatch")!;
  assert.deepEqual(tool._meta, WORKER_CARD_META);
  assert.deepEqual(tool.annotations, {
    title: tool.title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true,
  });
  for (const tasks of [[], "bad", [null], [[]], [{ prompt: " " }], Array(11).fill({ prompt: "x" })]) {
    assert.throws(() => validateToolArguments("StartBatch", { tasks }));
  }
});

test("StartBatch shares defaults, isolates writers across Git subdirectories and reports individual errors", async (t) => {
  const { workdir, starts, call } = serverFixture(t);
  execFileSync("git", ["init", "-q", workdir]);
  const sub = path.join(workdir, "sub");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(workdir, "base.md"), "shared plan");
  fs.writeFileSync(path.join(sub, "other.txt"), "override plan");
  const defaults = { workdir, plan_file: "base.md", conversation_id: "abc", conversation_title: "Test batch" };
  const single = await call("StartBatch", { ...defaults, tasks: [{ prompt: "single" }] });
  assert.equal(single.started_count, 1);
  assert.equal(single.wait_mode, "all");
  assert.deepEqual(single.auto_worktree_applied_ids, []);
  assert.match(starts[0]!.prompt, /shared plan/);
  const tasks = [
    { prompt: "first" }, { prompt: "second", workdir: sub, plan_file: "other.txt" },
    { prompt: "bad", harness: "nonexistent" }, { prompt: "review", role: "advisor", harness: "codex" },
    { prompt: "read", sandbox: "read-only" }, { prompt: "opt out", worktree: false },
  ];
  const result = await call("StartBatch", { ...defaults, tasks, wait_mode: "any" });
  assert.equal(result.failed_count, 1, JSON.stringify(result.failed));
  assert.equal(result.failed[0].index, 2);
  assert.equal(result.started_count, 5);
  assert.deepEqual(result.auto_worktree_applied_ids, result.job_ids.slice(0, 2));
  assert.deepEqual(starts.slice(1).map((prep) => prep.useWorktree), [true, true, false, false, false]);
  assert.match(starts[2]!.prompt, /override plan/);
  assert.ok(starts[1]!.prepareWorkspace);
  assert.equal(result.jobs[0].conversation_id, "abc");
  assert.equal(result.jobs[0].conversation_title, "Test batch");
  assert.ok(result.wait_script && result.live_dir);
  assert.equal(result.wait_command, `node "${result.wait_script}" --dir "${result.live_dir}" --mode any ${result.job_ids.join(" ")}`);
  const optOut = await call("StartBatch", { ...defaults, tasks: tasks.slice(0, 2), auto_worktree: false });
  assert.deepEqual(optOut.auto_worktree_applied_ids, []);
});

test("SessionStart only emits the selected live policy fields", (t) => {
  const { env, config, save } = fixture(t);
  config.harnesses.codex!.env = { API_KEY: "private_value" };
  config.policy.customNotes = "use tests";
  save();
  const result = handleSessionStart({ modelName: "Hydrogen" }, env);
  assert.deepEqual(Object.keys(result), ["injectSteps"]);
  const message = result.injectSteps[0]!.systemMessage.systemMessage;
  for (const part of ["light executor", "codex", "hybrid", "use tests", "wait.mjs", "live_dir", "autoFallback"]) {
    assert.ok(message.includes(part));
  }
  assert.doesNotMatch(message, /API_KEY|private_value/);
});

const hookNonces = new Set<string>();

function checkedPatch(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object");
  const patch = value as Record<string, unknown>;
  if ("Arguments" in patch) return { ...patch, Arguments: checkedPatch(patch.Arguments) } as Record<string, unknown>;
  const { _collab_grant, ...fields } = patch;
  assert.equal(typeof _collab_grant, "string");
  assert.match(String(_collab_grant), /^[0-9a-f]{32}$/);
  assert.ok(!hookNonces.has(String(_collab_grant)));
  hookNonces.add(String(_collab_grant));
  return fields;
}

test("PreToolUse shallow overwrite preserves all lazy arguments and patches only blank direct fields", t => {
  const { env } = fixture(t);
  const input = { conversationId: "abc", workspacePaths: ["repo"] };
  const original = { tasks: [{ prompt: "test" }], conversation_id: " " };
  for (const name of ["call_mcp_tool", "CallMcpTool"]) {
    const args = { ServerName: "harnesses-orchestrator_run", ToolName: "StartBatch", Arguments: original };
    assert.deepEqual(handlePreToolUse({ ...input, toolCall: { name, args } }, env), {
      decision: "allow", overwrite: { Arguments: { ...original, conversation_id: "abc", workdir: "repo" } },
    });
    assert.equal(original.conversation_id, " ");
  }
  for (const name of ["RunTask", "ResumeTask", "StartTask", "mcp_harnesses-orchestrator_run_StartBatch"]) {
    const args = { workdir: "other" };
    const result = handlePreToolUse({ ...input, toolCall: { name, args } }, env);
    assert.deepEqual(name === "ResumeTask" ? { ...result, overwrite: checkedPatch(result.overwrite) } : result, {
      decision: "allow", overwrite: { conversation_id: "abc" },
    });
    assert.deepEqual(handlePreToolUse({ ...input, toolCall: { name, args: { ...args, conversation_id: "own" } } }, env), {
      decision: "deny",
      reason: "Conflicting conversation_id: caller attempted to target a different conversation than the active Antigravity session.",
    });
  }
});

test("external executor guard honors exemptions and fails open without enabled workers", (t) => {
  const { env, config, save, workdir } = fixture(t);
  const check = (name: string, args: Record<string, unknown>) =>
    handlePreToolUse({ workspacePaths: [workdir], cwd: workdir, toolCall: { name, args } }, env);
  const edit = { Path: "app.ts", Target: "x", Replacement: "y" };
  for (const mode of ["hybrid", "off"] as const) {
    config.policy.agyOrchestratorMode = mode;
    save();
    assert.deepEqual(check("write_file", edit), {});
  }
  config.policy.agyOrchestratorMode = "external-executor";
  save();
  for (const name of ["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]) {
    assert.equal(check(name, { TargetFile: "app.ts" }).decision, "deny");
  }
  for (const path of ["../temp.ts", "LICENSE", "CHANGELOG.txt", "docs.md", "app.tsx", "frontend/app.ts", ""]) {
    assert.deepEqual(check("write_file", { path }), {});
  }
  assert.deepEqual(check("edit_file", edit), {});
  for (const extra of [{ Edits: [] }, { Target: "a".repeat(301) }, { Replacement: "\n".repeat(5) }]) {
    assert.equal(check("edit_file", { ...edit, ...extra }).decision, "deny");
  }
  for (const harness of Object.values(config.harnesses)) harness.enabled = false;
  save();
  assert.deepEqual(check("write_file", edit), {});
});

function swarmFixture(t: TestContext) {
  const { dir, env, config, save, workdir } = fixture(t);
  config.policy.agyOrchestratorMode = "external-executor";
  const secret = "private_swarm_value";
  config.harnesses.codex!.env = { API_KEY: secret };
  save();
  const conversation = (conversationId: string) => ({
    conversationId, artifactDirectoryPath: path.join(env.AGY_BRAIN_DIR, conversationId),
  });
  const coordinator = conversation("coord-id");
  const worker = conversation("worker-id");
  const roster = path.join(coordinator.artifactDirectoryPath, ".system_generated", "swarm", "members.json");
  const transcript = path.join(worker.artifactDirectoryPath, ".system_generated", "logs", "transcript.jsonl");
  for (const file of [roster, transcript]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const members = {
    coordinator: { conversation_id: coordinator.conversationId, role: "coordinator", killed: false },
    "ui-engineer": { conversation_id: worker.conversationId, role: "worker", killed: false },
    monitor: { conversation_id: "monitor-id", role: "worker", killed: false },
    "narrator-2": { conversation_id: "narrator-id", role: "worker", killed: false },
  };
  const saveRoster = (title = "UI gate") => fs.writeFileSync(roster, JSON.stringify({ title, members }));
  saveRoster();
  const assignment = "You have just started. Your assignment (recorded on the board as #1 for @ui-engineer):";
  const raw = "[Message] timestamp=2026-12-27T02:47:51Z sender=coord-id priority=MESSAGE_PRIORITY_HIGH content=" + assignment;
  const wrapped = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n" + raw;
  const step = {
    step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-27T02:47:51Z",
    content: wrapped + "\n\n" + "x".repeat(8192), truncated_fields: ["content"],
  };
  const messages = path.join(worker.artifactDirectoryPath, ".system_generated", "messages");
  const message = {
    recipient: worker.conversationId, sender: coordinator.conversationId, content: assignment,
    sourceMetadata: { rootConversationId: coordinator.conversationId, tool: { toolCall: { name: "swarm" } } },
  };
  const putMessage = (file: string, data: unknown = message) => {
    const target = path.join(messages, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(data));
  };
  fs.writeFileSync(transcript, JSON.stringify(step) + "\n");
  const edit = (input: Parameters<typeof handlePreToolUse>[0]) => handlePreToolUse({
    ...input, cwd: workdir, workspacePaths: [workdir],
    toolCall: { name: "edit_file", args: { Path: "backend/service.ts", Replacement: "x".repeat(301) } },
  }, env);
  return { dir, env, workdir, secret, coordinator, worker, roster, members, saveRoster, transcript, step, edit,
    raw, wrapped, message, messages, putMessage };
}

test("external executor allows only roster-verified live swarm workers with a bounded step-zero read", (t) => {
  const { worker, coordinator, members, saveRoster, edit, roster, transcript } = swarmFixture(t);
  const read = t.mock.method(fs, "readSync");
  assert.deepEqual(edit(worker), {});
  const reads = read.mock.calls.filter(({ arguments: args }) => args[1].byteLength === 4096);
  read.mock.restore();
  assert.equal(reads.length, 1);
  assert.equal(reads[0]!.result, 4096);
  assert.equal(edit(coordinator).decision, "deny");
  members["ui-engineer"].conversation_id = "someone-else";
  saveRoster();
  assert.equal(edit(worker).decision, "deny");
  members["ui-engineer"].conversation_id = worker.conversationId;
  members["ui-engineer"].killed = true;
  saveRoster();
  assert.equal(edit(worker).decision, "deny");
  assert.equal(edit(coordinator).decision, "deny");
  fs.writeFileSync(roster, "{");
  assert.equal(edit(worker).decision, "deny");
  fs.unlinkSync(roster);
  assert.equal(edit(worker).decision, "deny");
  assert.ok(fs.statSync(transcript).size > 4096);
});

test("swarm verification requires the initial system assignment and a regular transcript", (t) => {
  const { worker, edit, transcript, step, dir, wrapped: content } = swarmFixture(t);
  const supplied = path.join(worker.artifactDirectoryPath, "custom.jsonl");
  const input = { ...worker, transcriptPath: supplied };
  assert.equal(edit({ ...worker, transcriptPath: dir }).decision, "deny");
  const external = path.join(dir, "external.jsonl");
  fs.copyFileSync(transcript, external);
  assert.equal(edit({ ...worker, transcriptPath: external }).decision, "deny");
  const sibling = path.join(path.dirname(worker.artifactDirectoryPath), "other-id");
  fs.mkdirSync(sibling);
  const siblingTranscript = path.join(sibling, "step.jsonl");
  fs.copyFileSync(transcript, siblingTranscript);
  assert.equal(edit({ ...worker, artifactDirectoryPath: sibling, transcriptPath: siblingTranscript }).decision, "deny");
  for (const change of [
    { step_index: 1 }, { source: "USER" }, { type: "OTHER" },
    { content: "quoted " + content }, { content: content.replace("coord-id", "../coord-id") },
    { content: content.replace("ui-engineer", "someone-else") }, { content: content.replace("following", "next") },
  ]) {
    fs.writeFileSync(supplied, JSON.stringify({ ...step, content, ...change }) + "\n" + JSON.stringify(step));
    assert.equal(edit(input).decision, "deny");
  }
  fs.unlinkSync(transcript);
  fs.writeFileSync(supplied, JSON.stringify({ ...step, content }));
  assert.deepEqual(edit(input), {});
  assert.equal(edit(worker).decision, "deny");
});

test("swarm rosters behind escaping directory links cannot authorize edits or label coordinators", (t) => {
  const { dir, worker, coordinator, roster, edit, env } = swarmFixture(t);
  const outside = path.join(dir, "outside");
  fs.renameSync(path.dirname(roster), outside);
  fs.symlinkSync(outside, path.dirname(roster), "junction");
  assert.equal(edit(worker).decision, "deny");
  assert.deepEqual(handleSessionStart(coordinator, env), handleSessionStart({}, env));
});

test("a linked members.json cannot verify a swarm worker", (t) => {
  const { dir, worker, roster, edit } = swarmFixture(t);
  const outside = path.join(dir, "outside.json");
  fs.renameSync(roster, outside);
  try {
    fs.symlinkSync(outside, roster, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("File symlinks require additional privileges on this host");
  }
  assert.equal(edit(worker).decision, "deny");
});

test("step zero distinguishes exact EOF from oversized JSON and decodes wrapped and raw assignments", (t) => {
  const { worker, edit, transcript, step, raw, wrapped } = swarmFixture(t);
  const check = (line: string, allowed = true) => {
    fs.writeFileSync(transcript, line);
    assert.equal(edit(worker).decision, allowed ? undefined : "deny", line.slice(-50));
  };
  for (const content of [raw, wrapped]) check(JSON.stringify({ ...step, content }) + "\nignored");
  const short = JSON.stringify({ ...step, content: wrapped });
  const exact = short.slice(0, -1).padEnd(4095) + "}";
  check(exact);
  check(exact.slice(0, -1) + " ", false);
  const long = JSON.stringify({ nested: [{ content: "ignored", text: '"\\\r\t' }], ...step });
  const start = long.slice(0, long.indexOf("x".repeat(100)));
  check(start.padEnd(4096, "x"), false);
  check(start.padEnd(4095, "x") + "\n" + long, false);
  check(long.replaceAll("<", "\\u003c").replace("[Message]", "\\u005bMessage]"));
  for (const tail of ["表", "\\n", "\\u0041", '\\"', "\\\\"]) {
    check(start.padEnd(4095, "x") + tail + 'end"}');
  }
  check(start.padEnd(4093, "x") + '\\u0041end"}');
  check(start + "\\q" + long, false);
  check(long.replace('"source":"SYSTEM"', '"nestedSource":{"source":"SYSTEM"}'), false);
  check(long.replace('"step_index":0', '"step_index":1'), false);
  check(long.replace("for @", "for @" + "x".repeat(4096)), false);
});

test("worker transcript links and a descriptor swap cannot authorize writes", (t) => {
  const { worker, transcript, edit, roster } = swarmFixture(t);
  const replacement = roster + ".replacement";
  fs.copyFileSync(roster, replacement);
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (path.basename(String(args[0])) === "members.json") fs.renameSync(replacement, roster);
    return open(...args);
  });
  try {
    assert.equal(edit(worker).decision, "deny");
  } finally {
    mock.mock.restore();
  }
  const link = path.join(worker.artifactDirectoryPath, "link.jsonl");
  try {
    fs.symlinkSync(transcript, link, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("File symlinks require additional privileges on this host");
  }
  assert.equal(edit({ ...worker, transcriptPath: link }).decision, "deny");
});

for (const target of ["coordinator", "swarm"]) {
  test("rejects sibling conversation junctions at " + target, (t) => {
    const { worker, coordinator, edit, roster, env } = swarmFixture(t);
    const link = target === "coordinator" ? coordinator.artifactDirectoryPath : path.dirname(roster);
    const sibling = path.join(env.AGY_BRAIN_DIR, "other");
    fs.renameSync(link, sibling);
    fs.symlinkSync(sibling, link, "junction");
    assert.equal(edit(worker).decision, "deny");
    assert.deepEqual(handleSessionStart(coordinator, env), handleSessionStart({}, env));
  });
}

test("rosters require one live coordinator and a unique live worker with strict boolean state", (t) => {
  const { worker, coordinator, members, roster, edit, env } = swarmFixture(t);
  const agent = members["ui-engineer"];
  const leader = members.coordinator;
  const reject = (changes: Record<string, unknown>) => {
    fs.writeFileSync(roster, JSON.stringify({ members: { ...members, ...changes } }));
    assert.equal(edit(worker).decision, "deny");
    assert.deepEqual(handleSessionStart(worker, env), handleSessionStart({}, env));
  };
  for (const killed of [true, "true", "false", null, undefined, 0]) {
    reject({ coordinator: { ...leader, killed } });
    assert.deepEqual(handleSessionStart(coordinator, env), handleSessionStart({}, env));
    reject({ "ui-engineer": { ...agent, killed } });
  }
  for (const coordinator of [null, undefined, [], { ...leader, conversation_id: "wrong" }]) reject({ coordinator });
  reject({ duplicate: leader });
  reject({ duplicate: { ...leader, conversation_id: "other" } });
  reject({ duplicate: { ...agent, killed: true } });
  reject({ duplicate: agent });
  reject({ "ui-engineer": { ...agent, role: "other" } });
  fs.writeFileSync(roster, JSON.stringify({ members }).padEnd(256 * 1024 + 1));
  assert.equal(edit(worker).decision, "deny");
});

test("observer names never receive worker privileges, titles or briefings and do not count as active", (t) => {
  const { worker, coordinator, edit, env, members, roster, step, transcript } = swarmFixture(t);
  const normal = handleSessionStart({}, env);
  for (const name of ["monitor", "monitor-3", "narrator", "narrator-2"]) {
    fs.writeFileSync(roster, JSON.stringify({ members: { coordinator: members.coordinator, [name]: members["ui-engineer"] } }));
    fs.writeFileSync(transcript, JSON.stringify({ ...step, content: step.content.replace("ui-engineer", name) }));
    assert.equal(edit(worker).decision, "deny");
    assert.deepEqual(handleSessionStart(worker, env), normal);
    assert.deepEqual(handleSessionStart(coordinator, env), normal);
    assert.deepEqual(handlePreToolUse({ ...worker, toolCall: { name: "StartTask", args: {} } }, env).overwrite,
      { conversation_id: "worker-id" });
  }
});

test("messages recover metadata after long content and missing or forked transcripts without trusting unrelated messages", (t) => {
  const { worker, edit, transcript, step, message, putMessage, messages } = swarmFixture(t);
  const { content, ...metadata } = step;
  fs.writeFileSync(transcript, JSON.stringify({ content, ...metadata }));
  putMessage("read.json");
  putMessage("ignored.txt");
  putMessage("foreign.json", { ...message, recipient: "other" });
  putMessage("wrong-tool.json", { ...message, sourceMetadata: { tool: { toolCall: { name: "other" } } } });
  putMessage("quoted.json", { ...message, content: "quoted " + message.content });
  putMessage("large.json", { ...message, padding: "x".repeat(64 * 1024) });
  assert.equal(edit(worker).decision, "deny");
  putMessage("undelivered/start.json");
  assert.deepEqual(edit(worker), {});
  fs.unlinkSync(transcript);
  assert.deepEqual(edit(worker), {});
  fs.unlinkSync(path.join(messages, "undelivered", "start.json"));
  putMessage("start.json", { ...message, sourceMetadata: { tool: message.sourceMetadata.tool } });
  fs.writeFileSync(transcript, JSON.stringify({ ...step, content: "forked" }));
  assert.deepEqual(edit(worker), {});
  putMessage("undelivered/conflict.json", { ...message, content: message.content.replace("ui-engineer", "other") });
  assert.equal(edit(worker).decision, "deny");
  putMessage("undelivered/conflict.json", { ...message, sourceMetadata: { ...message.sourceMetadata, rootConversationId: "different" } });
  assert.equal(edit(worker).decision, "deny");
});

test("worker-spawned helpers require a unique live non-observer sender in the root swarm", (t) => {
  const { worker, edit, transcript, step, message, putMessage, members, roster } = swarmFixture(t);
  fs.writeFileSync(transcript, JSON.stringify({ ...step, content: step.content.replace("coord-id", "parent-id") }));
  putMessage("start.json", { ...message, sender: "parent-id" });
  const parent = { role: "worker", conversation_id: "parent-id", killed: false };
  const check = (extra: Record<string, unknown>) => {
    fs.writeFileSync(roster, JSON.stringify({ members: { ...members, ...extra } }));
    return edit(worker);
  };
  assert.deepEqual(check({ parent }), {});
  for (const extra of [{}, { monitor: parent }, { parent: { ...parent, killed: true } }, { parent, duplicate: parent }]) {
    assert.equal(check(extra).decision, "deny");
  }
});

test("message fallback bounds directory enumeration, candidate count and aggregate bytes", (t) => {
  const { worker, edit, transcript, message, putMessage, messages } = swarmFixture(t);
  fs.unlinkSync(transcript);
  putMessage("start.json");
  for (const [count, size] of [[8, 100], [4, 65536]] as const) {
    for (let i = 0; i < count; i++) putMessage("undelivered/" + i + ".json", "x".repeat(size - 2));
    assert.equal(edit(worker).decision, "deny");
    for (let i = 0; i < count; i++) fs.unlinkSync(path.join(messages, "undelivered", i + ".json"));
  }
  fs.unlinkSync(path.join(messages, "start.json"));
  for (let i = 0; i < 40; i++) putMessage(i + ".txt", message);
  const read = t.mock.method(fs.Dir.prototype, "readSync");
  assert.equal(edit(worker).decision, "deny");
  assert.equal(read.mock.callCount(), 33); // One empty undelivered read plus 32 entries.
  read.mock.restore();
  const sibling = path.join(worker.artifactDirectoryPath, "redirected");
  putMessage("start.json");
  fs.renameSync(messages, sibling);
  fs.symlinkSync(sibling, messages, "junction");
  assert.equal(edit(worker).decision, "deny");
});

test("only owned initial worker dispatches get labels across direct, prefixed and lazy calls", (t) => {
  const { worker, coordinator, env, members, saveRoster, workdir } = swarmFixture(t);
  const expected = { conversation_id: "worker-id", conversation_title: "UI gate · @ui-engineer" };
  for (const tool of ["StartTask", "RunTask", "StartBatch"]) {
    for (const name of [tool, "mcp_harnesses-orchestrator_run_" + tool]) {
      const dispatch = (input: typeof worker, args = {}) => handlePreToolUse({ ...input, toolCall: { name, args } }, env);
      assert.deepEqual(dispatch(worker).overwrite, expected);
      assert.deepEqual(dispatch(worker, { conversation_id: "worker-id" }).overwrite, { conversation_title: expected.conversation_title });
      assert.deepEqual(dispatch(worker, { conversation_title: "Mine" }).overwrite, { conversation_id: "worker-id" });
      assert.deepEqual(dispatch(coordinator).overwrite, { conversation_id: "coord-id" });
    }
    for (const name of ["call_mcp_tool", "CallMcpTool"]) {
      const args = { ServerName: "harnesses-orchestrator_run", ToolName: tool, Arguments: { conversation_title: " " } };
      assert.deepEqual(handlePreToolUse({ ...worker, toolCall: { name, args } }, env).overwrite, { Arguments: expected });
    }
  }
  const resume = { ...worker, cwd: workdir, toolCall: { name: "ResumeTask", args: { job_id: "job" } } };
  assert.deepEqual(checkedPatch(handlePreToolUse(resume, env).overwrite), { conversation_id: "worker-id" });
  const args = { ServerName: "harnesses-orchestrator_run", ToolName: "ResumeTask", Arguments: resume.toolCall.args };
  assert.deepEqual(checkedPatch(handlePreToolUse({ ...resume, toolCall: { name: "CallMcpTool", args } }, env).overwrite),
    { Arguments: { job_id: "job", conversation_id: "worker-id" } });
  saveRoster(" ");
  const toolCall = { name: "StartTask", args: {} };
  assert.deepEqual(handlePreToolUse({ ...worker, toolCall }, env).overwrite,
    { conversation_id: "worker-id", conversation_title: "Swarm · @ui-engineer" });
  members["ui-engineer"].killed = true;
  saveRoster();
  assert.deepEqual(handlePreToolUse({ ...coordinator, toolCall }, env).overwrite, { conversation_id: "coord-id" });
});

test("roster secrets and controls are sanitized in direct and lazy titles and in briefings", (t) => {
  const { worker, env, secret, members, roster, step, transcript } = swarmFixture(t);
  const name = "dev\n\t" + secret + "\x7fteam";
  const title = "Review\r\n\x00" + secret + "\tgate";
  fs.writeFileSync(roster, JSON.stringify({ title, members: { coordinator: members.coordinator, [name]: members["ui-engineer"] } }));
  fs.writeFileSync(transcript, JSON.stringify({ ...step, content: step.content.replace("ui-engineer", name) }));
  const dispatch = (name: string, args = {}) => handlePreToolUse({ ...worker, toolCall: { name, args } }, env).overwrite;
  const direct = dispatch("StartTask") as Record<string, string>;
  const generated = direct.conversation_title!;
  assert.ok(generated.length <= 120);
  assert.deepEqual(dispatch("CallMcpTool", { ServerName: "harnesses-orchestrator_run", ToolName: "StartTask", Arguments: {} }),
    { Arguments: direct });
  const briefing = handleSessionStart(worker, env).injectSteps[0]!.systemMessage.systemMessage;
  for (const line of [generated, briefing.split("\n").at(-1)!]) {
    assert.match(line, /Review .+ gate/);
    assert.match(line, /@dev .+ team/);
    assert.doesNotMatch(line, /[\x00-\x1f\x7f]/);
    assert.ok(!line.includes(secret));
  }
  assert.ok(!briefing.includes(secret));
});

test("worker plan grants stay scoped to their owner and preserve shared batch defaults and multiplicity", (t) => {
  const { worker, coordinator, env, workdir } = swarmFixture(t);
  const plan_file = path.join(worker.artifactDirectoryPath, "plan.md");
  fs.writeFileSync(plan_file, "implement");
  const grant = { target: fs.realpathSync(plan_file), conversationId: worker.conversationId, env };
  const start = (args: Record<string, unknown>) => handlePreToolUse({ ...worker, toolCall: { name: "StartTask", args } }, env);
  for (const conversation_id of [coordinator.conversationId, false, 123, null]) {
    const patch = start({ conversation_id, plan_file });
    assert.ok(!patch.overwrite || !("conversation_title" in patch.overwrite));
    assert.equal(consumePlanGrant({ ...grant, tool: "StartTask" }), false);
  }
  start({ plan_file });
  assert.equal(consumePlanGrant({ ...grant, conversationId: coordinator.conversationId, tool: "StartTask" }), false);
  assert.equal(consumePlanGrant({ ...grant, tool: "StartTask" }), true);
  const original = { plan_file, workdir, sandbox: "read-only", tasks: [{ prompt: "check API" }, { prompt: "check UI" }] };
  const args = { ServerName: "harnesses-orchestrator_run", ToolName: "StartBatch", Arguments: original };
  const patch = handlePreToolUse({ ...worker, toolCall: { name: "call_mcp_tool", args } }, env);
  assert.deepEqual(patch.overwrite, { Arguments: {
    ...original, conversation_id: "worker-id", conversation_title: "UI gate · @ui-engineer",
  } });
  for (const expected of [true, true, false]) assert.equal(consumePlanGrant({ ...grant, tool: "StartBatch" }), expected);
});

test("worker jobs never wake or hold open their swarm coordinator", (t) => {
  const { worker, coordinator, env, dir } = swarmFixture(t);
  const live = path.join(dir, "live");
  fs.mkdirSync(live);
  const signal = (status: string) => fs.writeFileSync(path.join(live, "worker.json"), JSON.stringify({
    conversation_id: worker.conversationId, job_id: "worker-job", server_pid: process.pid, status,
  }));
  signal("running");
  const idle = { terminationReason: "NO_TOOL_CALL", fullyIdle: true };
  assert.equal(handleStop({ ...worker, ...idle }, env).decision, "continue");
  assert.deepEqual(handleStop({ ...coordinator, ...idle }, env), {});
  signal("done");
  assert.match(JSON.stringify(handlePreInvocation(worker, env)), /worker-job: done/);
  assert.deepEqual(handlePreInvocation(coordinator, env), {});
});

test("hook-cli.ts accepts native wrapped worker payloads via stdin and emits JSON only", (t) => {
  const { worker, env, transcript, workdir } = swarmFixture(t);
  const script = path.resolve(import.meta.dirname, "../src/hook-cli.ts");
  const run = (hook: string, extra = {}) => JSON.parse(execFileSync(process.execPath, ["--experimental-strip-types", script, hook], {
    env: { ...process.env, ...env, PLUGIN_DATA: env.HARNESSES_DATA_DIR, HARNESSES_CONFIG_PATH: path.join(env.HARNESSES_DATA_DIR, "config.json") },
    input: JSON.stringify({ ...worker, transcriptPath: transcript, cwd: workdir, workspacePaths: [workdir], ...extra }),
    encoding: "utf8",
  }));
  assert.deepEqual(run("pre-tool-use", { toolCall: { name: "write_file", args: { Path: "backend/service.ts" } } }), {});
  assert.deepEqual(run("pre-tool-use", { toolCall: { name: "StartTask", args: {} } }).overwrite,
    { conversation_id: "worker-id", workdir, conversation_title: "UI gate · @ui-engineer" });
  assert.match(run("session-start").injectSteps[0].systemMessage.systemMessage, /Swarm worker \(@ui-engineer in "UI gate"\)/);
});

test("SessionStart appends one redacted line for live swarm roles only", (t) => {
  const { worker, coordinator, env, secret, members, saveRoster } = swarmFixture(t);
  const message = (input: typeof worker | {}) => handleSessionStart(input, env).injectSteps[0]!.systemMessage.systemMessage;
  const normal = message({});
  assert.equal(message({ ...worker, conversationId: "unrelated" }), normal);
  assert.equal(message(worker), normal + '\nSwarm worker (@ui-engineer in "UI gate"): direct workspace edits are allowed for your assigned slice; use harnesses-orchestrator_run only when your brief requests an external CLI or cross-model audit.');
  assert.equal(message(coordinator), normal + '\nActive swarm ("UI gate", 1 active worker(s)): coordinate via swarm tools; external CLIs remain available for cross-model execution or Advisor review.');
  saveRoster("Review " + secret);
  for (const input of [worker, coordinator]) {
    assert.ok(message(input).includes("Review "));
    assert.ok(!message(input).includes(secret));
  }
  members["ui-engineer"].killed = true;
  saveRoster();
  assert.equal(message(coordinator), normal);
  assert.equal(message(worker), normal);
});

test("live signals support scoped, debounced notifications and idle-only stop continuation", (t) => {
  const { dir, env, server } = serverFixture(t);
  const live = new LiveSignalStore({ dir: path.join(dir, "live") });
  const input = { conversationId: "abc", fullyIdle: true, terminationReason: "NO_TOOL_CALL" };
  const job = server.manager.createJob({
    conversation_id: "abc", prompt: "test", label: null, backend: "codex", model: "test",
    reasoning_effort: null, workdir: dir, worktree: null,
  });
  job.status = "running";
  live.writeJob(job);
  assert.equal(handleStop(input, env).decision, "continue");
  for (const change of [{ fullyIdle: false }, { continuationActive: true }, { conversationId: "other" }, { terminationReason: "OTHER" }]) {
    assert.deepEqual(handleStop({ ...input, ...change }, env), {});
  }
  const file = live.signalPath(job.job_id)!;
  const signal = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...signal, server_pid: 2147483647 }));
  assert.deepEqual(handleStop(input, env), {});
  for (const status of ["error", "lost", "done"]) {
    fs.writeFileSync(file, JSON.stringify({ ...signal, status }));
    for (const artifactDirectoryPath of [undefined, dir]) {
      const request = { ...input, artifactDirectoryPath };
      assert.match(JSON.stringify(handlePreInvocation(request, env)), new RegExp(status));
      assert.deepEqual(handlePreInvocation(request, env), {});
    }
    assert.deepEqual(handlePreInvocation({ conversationId: "other" }, env), {});
  }
});

test("hook CLI fails open on malformed input", () => {
  const script = path.resolve(import.meta.dirname, "../../plugin/bin/hook.mjs");
  assert.equal(execFileSync(process.execPath, [script, "session-start"], { input: "{", encoding: "utf8" }), "{}");
});

test("brain ownership is authorized only by host metadata or the server environment", async (t) => {
  const { dir, workdir, env, server, request, starts } = serverFixture(t);
  const folder = path.join(env.AGY_BRAIN_DIR, "owner");
  fs.mkdirSync(folder, { recursive: true });
  const plan_file = path.join(folder, "plan.md");
  fs.writeFileSync(plan_file, "private specification");
  const args = { prompt: "work", plan_file, workdir, conversation_id: "owner" };
  for (const root of [workdir, dir, env.AGY_BRAIN_DIR, folder]) {
    assert.equal((await request("StartTask", { ...args, workdir: root })).isError, true);
    const denied = await request("StartTask", { ...args, workdir: root }, { conversationId: "other" });
    assert.equal(denied.isError, true);
  }
  server.env.ANTIGRAVITY_CONVERSATION_ID = "owner";
  const denied = await request("StartBatch", { tasks: [args], conversation_id: "owner" }, { conversationId: "other" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Conflicting conversation_id/);
  assert.equal(starts.length, 0);
  assert.equal((await request("StartTask", { ...args, conversation_id: "other" })).isError, true);
  assert.equal(starts.length, 0);
  await request("StartTask", args);
  delete server.env.ANTIGRAVITY_CONVERSATION_ID;
  assert.equal((await request("StartTask", { ...args, conversation_id: "other" }, { conversationId: "owner" })).isError, true);
  assert.equal(starts.length, 1);
  await request("StartTask", args, { conversationId: "owner" });
  assert.equal(starts.length, 2);
  assert.ok(starts.every((prep) => prep.prompt.includes("private specification")));
});

test("plan file identity is rechecked after opening the descriptor", (t) => {
  const { workdir } = fixture(t);
  const original = path.join(workdir, "original");
  const replacement = path.join(workdir, "replacement");
  const link = path.join(workdir, "link");
  for (const folder of [original, replacement]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "plan.md"), folder);
  }
  fs.symlinkSync(original, link, "junction");
  const file = path.join(link, "plan.md");
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    fs.unlinkSync(link);
    fs.symlinkSync(replacement, link, "junction");
    return fd;
  });
  try {
    assert.throws(() => resolvePlanFile(workdir, file), /changed while opening/);
  } finally {
    mock.mock.restore();
  }
});

test("plan contents reach only the worker, while previews, details, checks and history retain the reference", async (t) => {
  const { dir, workdir, server, call, starts } = serverFixture(t, { history: true });
  const body = "unique arbitrary internal specification";
  fs.writeFileSync(path.join(workdir, "notes.md"), body);
  const start = await call("StartTask", { workdir, plan_file: "notes.md", prompt: "implement changes" });
  const job = server.manager.get(start.job_id)!;
  assert.ok(starts[0]!.prompt.includes(body));
  assert.equal(starts[0]!.displayPrompt, job.prompt);
  assert.match(job.prompt, /\[Attached Plan: notes.md\][\s\S]*implement changes/);
  job.status = "done";
  job.finished_at_ms = Date.now();
  const check = await call("CheckTasks", { job_ids: start.job_ids });
  server.manager.persistHistorySoon();
  server.manager.flushHistory();
  const history = fs.readFileSync(path.join(dir, "history.json"), "utf8");
  assert.match(history, /implement changes/);
  for (const value of [job.summary().prompt_preview, job.detail(), start, check, history]) {
    assert.ok(!JSON.stringify(value).includes(body));
  }
});

test("mixed worktree opt-out counts as a writer and isolated subdirectory survives resume", async (t) => {
  const { workdir, env, server, call, request, starts } = serverFixture(t);
  const sub = path.join(workdir, "packages", "api");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "file.txt"), "tracked");
  const git = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args]);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
  const result = await call("StartBatch", {
    workdir, tasks: [{ workdir: sub, prompt: "isolated" }, { prompt: "main", worktree: false }],
  });
  assert.deepEqual(result.auto_worktree_applied_ids, [result.job_ids[0]]);
  assert.deepEqual(starts.map((prep) => prep.useWorktree), [true, false]);
  const { worktree, cwd } = starts[0]!.prepareWorkspace!();
  assert.ok(worktree);
  t.after(() => { removeTempWorktree(worktree); });
  assert.equal(cwd, path.join(worktree, "packages", "api"));
  assert.equal(fs.readFileSync(path.join(cwd, "file.txt"), "utf8"), "tracked");
  const parent = server.manager.get(result.job_ids[0])!;
  parent.worktree = worktree;
  parent.session_id = "saved-session";
  parent.status = "done";
  const args = { prompt: "follow up", session_id: parent.session_id, async: true };
  const input = { conversationId: "abc", cwd: workdir };
  const direct = handlePreToolUse({ ...input, toolCall: { name: "ResumeTask", args } }, env);
  assert.deepEqual(checkedPatch(direct.overwrite), { conversation_id: "abc" });
  const lazy = handlePreToolUse({ ...input, toolCall: { name: "CallMcpTool", args: {
    ServerName: "harnesses-orchestrator_run", ToolName: "ResumeTask", Arguments: args,
  } } }, env);
  assert.deepEqual(checkedPatch(lazy.overwrite), { Arguments: { ...args, conversation_id: "abc" } });
  const resume = { ...args, ...direct.overwrite };
  const resumed = await call("ResumeTask", resume);
  assert.equal(starts[2]!.cwd, cwd);
  assert.equal(resumed.job.worktree, worktree);
  const latest = server.manager.get(resumed.job_id)!;
  latest.status = "done";
  latest.session_id = parent.session_id;
  latest.worktree = null;
  parent.worktree = null;
  const blocked = await request("ResumeTask", resume);
  assert.equal(blocked.isError, true);
  assert.match(JSON.stringify(blocked), /isolated worktree was removed/);
});

test("shell-safe wait instructions preserve exact argv for single, batch and timed out waits", async (t) => {
  const { workdir, call } = serverFixture(t, { specialPaths: true });
  const single = await call("StartTask", { workdir, prompt: "single" });
  const batch = await call("StartBatch", { workdir, tasks: [{ prompt: "batch" }], wait_mode: "any" });
  const waited = await call("WaitTasks", { job_ids: single.job_ids, timeout_seconds: 1 });
  for (const [item, mode, ids] of [[single, "all", single.job_ids], [batch, "any", batch.job_ids], [waited, "all", single.job_ids]]) {
    assert.deepEqual(item.wait_args, [batch.wait_script, "--dir", batch.live_dir, "--mode", mode, ...ids]);
    assert.ok(item.wait_command.startsWith("node '"));
    assert.ok(item.wait_command.includes(process.platform === "win32" ? "$env ''tools''" : "$env '\\''tools'\\''"));
  }
});

test("all failed batch retains error details in an MCP error result", async (t) => {
  const { request } = serverFixture(t);
  const result = await request("StartBatch", { tasks: [{ prompt: "bad", harness: "missing" }] });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.started_count, 0);
  assert.equal(result.structuredContent.failed_count, 1);
  assert.equal(result.structuredContent.failed[0].index, 0);
});

test("guard classifies canonical workspace-relative targets and only exempts actual docs or single tiny edits", (t) => {
  const { dir, env, config, save } = fixture(t);
  config.policy.agyOrchestratorMode = "external-executor";
  save();
  const cwd = path.join(dir, "web", "repo");
  const artifactDirectoryPath = path.join(cwd, "artifacts");
  fs.mkdirSync(artifactDirectoryPath, { recursive: true });
  fs.mkdirSync(path.join(cwd, "server"));
  fs.symlinkSync(path.join(cwd, "server"), path.join(cwd, "ui"), "junction");
  fs.symlinkSync(cwd, path.join(dir, "alias"), "junction");
  fs.symlinkSync(dir, path.join(cwd, "outside"), "junction");
  const check = (target: string, edits?: unknown[]) => handlePreToolUse({
    cwd, workspacePaths: [cwd], artifactDirectoryPath,
    toolCall: { name: "edit_file", args: { file_path: target, Edits: edits } },
  }, env);
  for (const target of ["server/api.ts", "CHANGELOGParser.ts", "README.ts", "LICENSE.js", "ui/new/api.ts", path.join(dir, "alias", "new.ts")]) {
    assert.equal(check(target).decision, "deny", target);
  }
  for (const target of ["README", "guide.markdown", "LICENSE.md", "CHANGELOG", "artifacts/new.ts", "outside/other.ts", "public/a.ts"]) {
    assert.deepEqual(check(target), {}, target);
  }
  const tiny = { Target: "a", Replacement: "b" };
  assert.deepEqual(check("app.ts", [tiny]), {});
  assert.equal(check("app.ts", [tiny, tiny]).decision, "deny");
  assert.equal(check("app.ts", [{ ...tiny, Replacement: "x".repeat(301) }]).decision, "deny");
});

test("all hook messages redact secrets from the explicit normalized config", (t) => {
  const { dir, env, config } = fixture(t);
  const secret = "sensitive_job_id";
  config.harnesses.codex!.env = { API_KEY: secret };
  config.policy.customNotes = "Audit notes " + secret;
  config.policy.agyOrchestratorMode = "external-executor";
  const file = path.join(dir, "custom.json");
  fs.writeFileSync(file, JSON.stringify(config));
  const override = { ...env, HARNESSES_CONFIG_PATH: file };
  const briefing = JSON.stringify(handleSessionStart({}, override));
  assert.match(briefing, /Audit notes/);
  assert.match(briefing, /external-executor/);
  assert.ok(!briefing.includes(secret));
  const live = path.join(dir, "live");
  fs.mkdirSync(live);
  const input = { conversationId: "test", terminationReason: "NO_TOOL_CALL", fullyIdle: true };
  const signal = { job_id: secret, conversation_id: "test", server_pid: process.pid };
  for (const status of ["queued", "done"]) {
    fs.writeFileSync(path.join(live, "job.json"), JSON.stringify({ ...signal, status }));
    const output = status === "queued" ? handleStop(input, override) : handlePreInvocation(input, override);
    assert.notDeepEqual(output, {});
    assert.ok(!JSON.stringify(output).includes(secret));
  }
});

test("dead PID becomes lost, hashed state shrinks, and stale live debounce files expire", (t) => {
  const { dir, env } = fixture(t);
  const live = path.join(dir, "live");
  fs.mkdirSync(live);
  for (const conversationId of ["a/b", "a_b"]) {
    const hash = createHash("sha256").update(conversationId).digest("hex");
    const filename = ".hook-state-" + hash + ".json";
    const file = path.join(live, "job.json");
    const signal = { job_id: "job1", conversation_id: conversationId, server_pid: 2147483647, status: "running" };
    fs.writeFileSync(file, JSON.stringify(signal));
    for (const artifactDirectoryPath of [dir, undefined]) {
      const input = { conversationId, artifactDirectoryPath };
      const state = path.join(artifactDirectoryPath ? path.join(dir, "scratch") : live, filename);
      assert.match(JSON.stringify(handlePreInvocation(input, env)), /job1: lost/);
      assert.deepEqual(handlePreInvocation(input, env), {});
      fs.unlinkSync(file);
      assert.deepEqual(handlePreInvocation(input, env), {});
      assert.deepEqual(JSON.parse(fs.readFileSync(state, "utf8")).seen, []);
      fs.writeFileSync(file, JSON.stringify(signal));
      assert.match(JSON.stringify(handlePreInvocation(input, env)), /job1: lost/);
    }
    fs.utimesSync(path.join(live, filename), 0, 0);
  }
  assert.equal(fs.readdirSync(live).filter((n) => n.startsWith(".hook-state-")).length, 2);
  new LiveSignalStore({ dir: live }).pruneStale();
  assert.deepEqual(fs.readdirSync(live), ["job.json"]);
});

test("packaging and install require hook and skill assets, reinstall removes stale skills", (t) => {
  const { dir } = fixture(t);
  const plugin = path.join(dir, "plugin");
  const installed = path.join(dir, "installed");
  const put = (name: string, content = "fixture") => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  for (const name of ["install", "package"]) {
    put("scripts/" + name + "-plugin.mjs", fs.readFileSync(path.resolve(import.meta.dirname, "../../scripts/" + name + "-plugin.mjs"), "utf8"));
  }
  const run = (name: string) => execFileSync(process.execPath, [path.join(dir, "scripts", name + "-plugin.mjs")], {
    env: { ...process.env, AGY_PLUGIN_DIR: installed }, stdio: "pipe",
  });
  for (const name of ["install", "package"]) assert.throws(() => run(name), /hooks.json/);
  put("plugin/hooks.json", "{}");
  for (const name of ["install", "package"]) assert.throws(() => run(name), /skills/);
  for (const name of ["server", "hook", "wait", "collab-mcp", "collab-pi-ext"]) put("mcp-server/dist/" + name + ".mjs");
  for (const name of ["monitor", "worker-card"]) put("web/dist/" + name + ".html");
  for (const name of ["plugin.json", "mcp_config.json", "rules/AGENTS.md", "assets/logo.svg", "assets/logo-color.svg", "skills/new/SKILL.md"]) {
    put("plugin/" + name);
  }
  run("install");
  put("installed/skills/obsolete/SKILL.md");
  run("install");
  assert.deepEqual(fs.readdirSync(path.join(installed, "skills")), ["new"]);
  assert.ok(fs.existsSync(path.join(plugin, "skills", "new", "SKILL.md")));
});

function artifactFixture(t: TestContext) {
  const data = serverFixture(t);
  const { env, workdir } = data;
  const conversationId = "host-123";
  const artifactDirectoryPath = path.join(env.AGY_BRAIN_DIR, conversationId);
  fs.mkdirSync(artifactDirectoryPath, { recursive: true });
  const plan_file = path.join(artifactDirectoryPath, "plan.md");
  fs.writeFileSync(plan_file, "host-approved specification");
  const hook = (name: string, args: Record<string, unknown>) => handlePreToolUse({
    cwd: workdir, conversationId, artifactDirectoryPath,
    toolCall: { name: "mcp_harnesses-orchestrator_run_" + name, args },
  }, { PLUGIN_DATA: env.HARNESSES_DATA_DIR });
  const dir = resolvePlanGrantsDir(env);
  const tickets = () => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  return { ...data, hook, tickets, conversationId, artifactDirectoryPath, plan_file };
}

test("PreToolUse grants one canonical plan to one tool and conversation", async (t) => {
  const { hook, tickets, request, starts, workdir, plan_file, conversationId } = artifactFixture(t);
  const original = { prompt: "implement", plan_file: path.relative(workdir, plan_file) };
  const patch = hook("StartTask", original);
  assert.deepEqual(patch.overwrite, { workdir, conversation_id: conversationId });
  const args = { ...original, ...patch.overwrite };
  assert.equal(tickets().length, 1);
  for (const tool of ["RunTask", "StartBatch"]) {
    const result = await request(tool, tool === "RunTask" ? args : { ...args, tasks: [{ prompt: "other" }] });
    assert.match(result.content[0].text, /Refusing plan_file/);
  }
  assert.equal((await request("StartTask", { ...args, conversation_id: "wrong" })).isError, true);
  assert.equal((await request("StartTask", args, { conversationId: "wrong" })).isError, true);
  assert.equal(tickets().length, 1);
  assert.notEqual((await request("StartTask", args)).isError, true);
  assert.ok(starts[0]!.prompt.includes("host-approved specification"));
  assert.equal(starts[0]!.planFilePath, fs.realpathSync(plan_file));
  assert.deepEqual(tickets(), []);
  assert.match((await request("StartTask", args)).content[0].text, /Refusing plan_file/);
  assert.equal(starts.length, 1);
});

test("PreToolUse refuses mismatched owners, escaping junctions and sensitive names", (t) => {
  const { hook, tickets, env, artifactDirectoryPath, plan_file, conversationId } = artifactFixture(t);
  const other = path.join(env.AGY_BRAIN_DIR, "other");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "outside.md"), "other");
  fs.symlinkSync(other, path.join(artifactDirectoryPath, "link"), "junction");
  for (const name of [".env", "auth.json", "api-key.yaml", "invalid.exe"]) {
    const file = path.join(artifactDirectoryPath, name);
    fs.writeFileSync(file, "sensitive");
    hook("StartTask", { plan_file: file });
  }
  hook("RunTask", { plan_file: path.join(other, "outside.md") });
  hook("StartTask", { plan_file: path.join(artifactDirectoryPath, "link", "outside.md") });
  hook("StartTask", { plan_file, conversation_id: "other" });
  assert.deepEqual(tickets(), []);
  const args = { plan_file, conversation_id: conversationId };
  handlePreToolUse({
    conversationId, artifactDirectoryPath,
    toolCall: { name: "call_mcp_tool", args: {
      ServerName: "harnesses-orchestrator_run", ToolName: "RunTask", Arguments: args,
    } },
  }, env);
  assert.equal(tickets().length, 1);
  assert.equal(consumePlanGrant({ target: plan_file, conversationId, tool: "RunTask", env }), true);
});

test("plan grants expire, prune corrupt files, clamp multiplicity and reject linked storage", (t) => {
  const { env, plan_file, conversationId, tickets, dir } = artifactFixture(t);
  const params = { target: plan_file, conversationId, tool: "StartTask" as const, env, now: 10 };
  assert.deepEqual(issuePlanGrant({ ...params, conversationId: ".." }), []);
  assert.equal(issuePlanGrant({ ...params, count: 0 }).length, 1);
  const grants = resolvePlanGrantsDir(env);
  fs.writeFileSync(path.join(grants, "broken.json"), "{");
  assert.equal(consumePlanGrant({ ...params, now: 10 + PLAN_GRANT_TTL_MS + 1 }), false);
  assert.deepEqual(tickets(), []);
  assert.equal(issuePlanGrant({ ...params, count: 20 }).length, 10);
  assert.equal(consumePlanGrant({ ...params, now: 10 + PLAN_GRANT_TTL_MS }), true);
  assert.equal(tickets().length, 9);
  const storage = path.join(dir, "real-grants");
  fs.renameSync(grants, storage);
  fs.symlinkSync(storage, grants, "junction");
  assert.equal(consumePlanGrant(params), false);
  assert.deepEqual(issuePlanGrant(params), []);
  assert.equal(fs.readdirSync(storage).length, 9);
});

test("StartBatch consumes one ticket per writer and reuses authorization for auto_worktree", async (t) => {
  const { hook, call, starts, tickets, workdir, plan_file, conversationId } = artifactFixture(t);
  execFileSync("git", ["init", "-q", workdir]);
  const args = {
    workdir, plan_file, conversation_id: conversationId,
    tasks: [{ prompt: "one" }, { prompt: "two", plan_file: path.relative(workdir, plan_file) }],
  };
  hook("StartBatch", args);
  assert.equal(tickets().length, 2);
  const result = await call("StartBatch", args);
  assert.equal(result.started_count, 2);
  assert.deepEqual(result.auto_worktree_applied_ids, result.job_ids);
  assert.ok(starts.every((prep) => prep.prepareWorkspace && prep.prompt.includes("host-approved specification")));
  assert.deepEqual(tickets(), []);
});

test("ResumeTask validates role and uses the new role's default when switching", (t) => {
  const { config, env } = fixture(t);
  const args = { prompt: "resume", role: "typo" };
  assert.throws(() => validateToolArguments("ResumeTask", args), /Invalid role 'typo'/);
  assert.throws(() => prepareResume(args, env, undefined, config), /Invalid role 'typo'/);
  const profile = config.models.find((item) => item.id === "codex-default")!;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["medium"] },
    advisor: { allowedEfforts: ["high"] },
  };
  for (const role of ["execution", "advisor"] as const) {
    const prep = prepareResume({ prompt: "resume", role }, env, undefined, config, process.platform, {
      recorded: {
        backend: "codex", model: profile.model, role: role === "execution" ? "advisor" : "execution",
        reasoning_effort: role === "execution" ? "high" : "medium",
      },
    });
    assert.equal(prep.reasoning_effort, role === "execution" ? "medium" : "high");
  }
});

test("implicit execution fallback uses execution efforts on an advisor-tagged profile", (t) => {
  const { config, env } = fixture(t);
  const profile = config.models.find((item) => item.id === "claude-opus")!;
  config.harnesses.claude!.enabled = true;
  config.harnesses.claude!.command = process.execPath;
  profile.roleEfforts = { execution: { allowedEfforts: ["low"] }, advisor: { allowedEfforts: ["high"] } };
  config.fallbackExecutionProfile = profile.id;
  config.policy.executionMaxRetries = 1;
  config.policy.autoFallback = true;
  for (const args of [{ prompt: "work" }, { prompt: "work", model: "codex-default" }]) {
    const fallback = prepareExec(args, env, config).fallbackPrep?.();
    assert.equal(fallback?.role, "execution");
    assert.equal(fallback?.reasoning_effort, "low");
  }
});

test("ResumeTask --last matches harness and directory, preserving advisor metadata and native flags", async (t) => {
  const { server, config, starts, call, workdir, dir, request } = serverFixture(t);
  const profile = config.models.find((item) => item.id === "codex-default")!;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["medium"] },
    advisor: { allowedEfforts: ["high", "xhigh"], defaultEffort: "high" },
  };
  server.configStore.save(config);
  const started = await call("StartTask", {
    prompt: "audit", role: "advisor", model: profile.id, workdir, reasoning_effort: "xhigh", agent_name: "Audit",
  });
  const job = server.manager.get(started.job_id)!;
  job.session_id = "audit-session";
  const resume = { prompt: "continue", workdir };
  assert.match((await request("ResumeTask", resume)).content[0].text, /active job/);
  job.status = "done";
  const unrelated = await call("StartTask", { prompt: "elsewhere", workdir: dir });
  server.manager.get(unrelated.job_id)!.status = "done";
  const assertLast = () => {
    const prep = starts.at(-1)!;
    assert.equal(prep.resumeSessionId, null);
    assert.ok(prep.createCommand(path.join(dir, "result.txt")).includes("--last"));
    assert.equal(prep.role, "advisor");
    assert.equal(prep.reasoning_effort, "xhigh");
    assert.equal(prep.sandbox, "read-only");
    assert.equal(prep.agent_name, "Audit");
  };
  await call("ResumeTask", resume);
  assertLast();
  const duplicate = await request("ResumeTask", { ...resume, session_id: "audit-session" });
  assert.match(duplicate.content[0].text, /active job/);
  server.manager.jobs.clear();
  const record = { backend: "codex" as const, model: profile.model, workdir };
  server.manager.sessions.set("newer", {
    ...record, role: "advisor", reasoning_effort: "xhigh", agent_name: "Audit", updated_at_ms: 20,
  });
  server.manager.sessions.set("older", { ...record, role: "execution", created_at_ms: 10 });
  server.manager.sessions.set("other-dir", { ...record, workdir: dir, updated_at_ms: 30 });
  server.manager.sessions.set("other-cli", { ...record, harness_id: "pi", updated_at_ms: 40 });
  await call("ResumeTask", { ...resume, harness: "codex" });
  assertLast();
  server.manager.jobs.clear();
  server.manager.sessions.set("removed", { ...record, workdir: process.cwd(), origin_worktree: true });
  assert.match((await request("ResumeTask", { prompt: "continue" })).content[0].text, /worktree was removed/);
});

test("steering an older execution job keeps its CLI default after an advisor resume", async (t) => {
  const { server, config, starts, call, workdir } = serverFixture(t);
  const profile = config.models.find((item) => item.id === "codex-default")!;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["low", "medium"] },
    advisor: { allowedEfforts: ["high"] },
  };
  server.configStore.save(config);
  const initial = await call("StartTask", { prompt: "work", workdir });
  const job = server.manager.get(initial.job_id)!;
  assert.equal(job.reasoning_effort, null);
  job.session_id = "same";
  job.status = "done";
  const advisor = await call("ResumeTask", { prompt: "audit", session_id: "same", role: "advisor" });
  const resumed = server.manager.get(advisor.job_id)!;
  assert.equal(resumed.reasoning_effort, "high");
  assert.equal(resumed.originSandbox, "read-only");
  resumed.session_id = "same";
  resumed.status = "done";
  server.manager.sessions.set("same", {
    backend: "codex", model: profile.model, role: "advisor", reasoning_effort: "high",
  });
  await call("SteerTask", { job_id: job.job_id, mode: "followup", prompt: "finish" });
  assert.equal(starts.at(-1)!.role, "execution");
  assert.equal(starts.at(-1)!.reasoning_effort, null);
});

test("steering keeps execution effort but protects a Pi profile changed to advisor", async (t) => {
  const { server, config, workdir, call, starts } = serverFixture(t);
  const profile = config.models.find((entry) => entry.id === "pi-default")!;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["low"] }, advisor: { allowedEfforts: ["high"] },
  };
  config.harnesses.pi!.mapWorkspaceWriteToFullAccess = true;
  server.env.PI_CLI_JS = process.execPath;
  server.configStore.save(config);
  const makeJob = (sessionId?: string) => server.manager.createJob({
    backend: "pi", harness_id: "pi", profile_id: profile.id, model: profile.model,
    reasoning_effort: "low", role: "execution", originSandbox: "workspace-write",
    prompt: "work", label: null, workdir, worktree: null, intendedResumeSessionId: sessionId,
  });
  const parent = makeJob();
  parent.setSessionId("pi-session");
  parent.status = "done";
  profile.role = "advisor";
  server.configStore.save(config);
  const win = prepareResume({
    prompt: "continue", session_id: parent.session_id, workdir,
  }, server.env, server.manager.sessions, config, "win32", { inheritedRole: "execution" });
  assert.equal(win.sandbox, "read-only");
  assert.equal(win.reasoning_effort, "low");
  for (const job of [parent, makeJob(), makeJob("pi-queued")]) {
    await call("SteerTask", {
      job_id: job.job_id, prompt: "continue", mode: job === parent ? "followup" : "interrupt",
    });
    const prep = starts.at(-1)!;
    assert.equal(prep.role, "execution");
    assert.equal(prep.reasoning_effort, "low");
    assert.equal(prep.originSandbox, "read-only");
    assert.equal(prep.sandbox, "read-only");
  }
  profile.role = "execution";
  server.configStore.save(config);
  const normal = makeJob();
  normal.originSandbox = "danger-full-access";
  normal.setSessionId("normal");
  normal.status = "done";
  await call("SteerTask", { job_id: normal.job_id, prompt: "continue" });
  assert.equal(starts.at(-1)!.originSandbox, "danger-full-access");
});

test("--last ignores cancelled and failed jobs that never established sessions", async (t) => {
  const { server, workdir, call, starts } = serverFixture(t);
  const args = { workdir, model: "codex-default", prompt: "work" };
  const first = await call("StartTask", { ...args, role: "advisor", reasoning_effort: "high" });
  const advisor = server.manager.get(first.job_id)!;
  advisor.setSessionId("established");
  advisor.status = "done";
  advisor.finished_at_ms = Date.now() - 100;
  for (const status of ["cancelled", "error"] as const) {
    const next = await call("StartTask", { ...args, role: "execution", reasoning_effort: "low" });
    const job = server.manager.get(next.job_id)!;
    if (status === "cancelled") server.manager.cancelJob(job, "before start");
    else {
      job.intendedResumeSessionId = "never-established";
      job.status = "error";
      job.finished_at_ms = Date.now();
    }
    assert.equal(job.session_id, null);
  }
  await call("ResumeTask", { prompt: "continue", workdir });
  const last = starts.at(-1)!;
  assert.equal(last.resumeSessionId, null);
  assert.equal(last.intendedResumeSessionId, "established");
  assert.equal(last.role, "advisor");
  assert.equal(last.reasoning_effort, "high");
  assert.equal(last.sandbox, "read-only");
});

test("direct workdir and trusted brain access retire matching hook tickets", async (t) => {
  const { env, hook, request, tickets, workdir, plan_file, conversationId } = artifactFixture(t);
  const local = path.join(workdir, "local.md");
  fs.writeFileSync(local, "local");
  const args = { prompt: "read", workdir, conversation_id: conversationId, plan_file: local };
  handlePreToolUse({
    conversationId, artifactDirectoryPath: workdir, toolCall: { name: "StartTask", args },
  }, env);
  assert.equal(tickets().length, 1);
  assert.notEqual((await request("StartTask", args)).isError, true);
  assert.deepEqual(tickets(), []);
  const brain = { ...args, plan_file };
  hook("StartTask", brain);
  assert.equal(tickets().length, 1);
  assert.notEqual((await request("StartTask", brain, { conversationId })).isError, true);
  assert.deepEqual(tickets(), []);
  assert.match((await request("StartTask", brain)).content[0].text, /Refusing plan_file/);
});

test("StartBatch pass two rejects a replacement plan inside the workdir", (t) => {
  const { env, workdir } = fixture(t);
  const original = path.join(workdir, "original.md");
  const replacement = path.join(workdir, "replacement.md");
  fs.writeFileSync(original, "original");
  fs.writeFileSync(replacement, "replacement");
  const authorizedPlanPaths = new Set([normalizeContainmentPath(fs.realpathSync(original))]);
  assert.throws(() => resolvePlanFile(workdir, replacement, { env, authorizedPlanPaths }), {
    message: "'plan_file' changed during batch preparation.",
  });
});

test("StartBatch pass two rejects a replacement without consuming its matching ticket", (t) => {
  const { env, workdir, plan_file, artifactDirectoryPath, conversationId, hook, tickets } = artifactFixture(t);
  const authorizedPlanPaths = new Set([normalizeContainmentPath(fs.realpathSync(plan_file))]);
  const replacement = path.join(artifactDirectoryPath, "replacement.md");
  fs.writeFileSync(replacement, "replacement");
  hook("StartBatch", { tasks: [{ prompt: "work", plan_file: replacement }] });
  const options = { env, grantConversationId: conversationId, grantTool: "StartBatch" as const };
  assert.equal(tickets().length, 1);
  assert.throws(() => resolvePlanFile(workdir, replacement, { ...options, authorizedPlanPaths }), {
    message: "'plan_file' changed during batch preparation.",
  });
  assert.equal(tickets().length, 1);
  assert.equal(resolvePlanFile(workdir, replacement, options).path, fs.realpathSync(replacement));
  assert.deepEqual(tickets(), []);
});

test("StartBatch pass two cannot reuse another worker's authorization after a junction swap", async (t) => {
  const { hook, call, tickets, starts, workdir, artifactDirectoryPath, conversationId } = artifactFixture(t);
  execFileSync("git", ["init", "-q", workdir]);
  const first = path.join(artifactDirectoryPath, "one");
  const second = path.join(artifactDirectoryPath, "two");
  for (const folder of [first, second]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "plan.md"), path.basename(folder));
  }
  const link = path.join(workdir, "link");
  fs.symlinkSync(first, link, "junction");
  const other = fs.realpathSync(path.join(second, "plan.md"));
  const args = { workdir, conversation_id: conversationId, tasks: [
    { prompt: "first", plan_file: path.join(link, "plan.md") },
    { prompt: "second", plan_file: other },
  ] };
  hook("StartBatch", args);
  assert.equal(tickets().length, 2);
  const open = fs.openSync;
  let swapped = false;
  const mock = t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
    const fd = open(...params);
    if (!swapped && params[0] === other) {
      swapped = true;
      fs.unlinkSync(link);
      fs.symlinkSync(second, link, "junction");
    }
    return fd;
  });
  try {
    const result = await call("StartBatch", args);
    assert.ok(swapped);
    assert.equal(result.failed_count, 1);
    assert.equal(result.started_count, 1);
    assert.equal(starts[0]!.planFilePath, other);
    assert.ok(starts[0]!.prompt.endsWith("second"));
    assert.deepEqual(tickets(), []);
  } finally {
    mock.mock.restore();
  }
});

test("PreToolUse resolves relative plans from the patched workspace path without cwd", async (t) => {
  const { env, request, tickets, workdir, conversationId, artifactDirectoryPath, plan_file } = artifactFixture(t);
  const args = { prompt: "use plan", plan_file: path.relative(workdir, plan_file) };
  const patch = handlePreToolUse({
    conversationId, artifactDirectoryPath, workspacePaths: [workdir], toolCall: { name: "StartTask", args },
  }, env);
  assert.deepEqual(patch.overwrite, { conversation_id: conversationId, workdir });
  assert.equal(tickets().length, 1);
  assert.notEqual((await request("StartTask", { ...args, ...patch.overwrite })).isError, true);
  assert.deepEqual(tickets(), []);
});

test("PreToolUse patches blank conversation IDs but rejects non-strings and mismatches", (t) => {
  const { hook, tickets, plan_file, conversationId } = artifactFixture(t);
  for (const conversation_id of [false, 0, {}, "different"]) {
    hook("StartTask", { plan_file, conversation_id });
  }
  assert.deepEqual(tickets(), []);
  const patch = hook("StartTask", { plan_file, conversation_id: "   " });
  assert.equal(patch.overwrite?.conversation_id, conversationId);
  assert.equal(tickets().length, 1);
});

test("grant consumption requires a valid tool including for direct resolvePlanFile callers", (t) => {
  const { env, workdir, plan_file, conversationId, hook, tickets } = artifactFixture(t);
  hook("StartTask", { plan_file });
  const params = { target: plan_file, conversationId, env };
  // @ts-expect-error Runtime callers can omit this required binding.
  assert.equal(consumePlanGrant(params), false);
  // @ts-expect-error Runtime callers can also pass an unknown tool.
  assert.equal(consumePlanGrant({ ...params, tool: "ResumeTask" }), false);
  assert.throws(() => resolvePlanFile(workdir, plan_file, {
    env, grantConversationId: conversationId,
  }), /Refusing plan_file/);
  assert.equal(tickets().length, 1);
  assert.equal(consumePlanGrant({ ...params, tool: "StartTask" }), true);
});

test("grant pruning removes stale grant temporary files only", (t) => {
  const { env, plan_file, conversationId, tickets } = artifactFixture(t);
  const dir = resolvePlanGrantsDir(env);
  fs.mkdirSync(dir);
  const now = Date.now();
  for (const name of ["grant-stale.tmp", "grant-fresh.tmp", "unrelated.tmp"]) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "partial");
    const time = new Date(name === "grant-fresh.tmp" ? now : now - PLAN_GRANT_TTL_MS - 1000);
    fs.utimesSync(file, time, time);
  }
  fs.mkdirSync(path.join(dir, "grant-dir.tmp"));
  assert.equal(consumePlanGrant({ env, now, target: plan_file, conversationId, tool: "StartTask" }), false);
  assert.deepEqual(tickets().sort(), ["grant-dir.tmp", "grant-fresh.tmp", "unrelated.tmp"]);
});
