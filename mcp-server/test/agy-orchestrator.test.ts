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
import { MAX_PLAN_FILE_BYTES, prepareExec, resolvePlanFile } from "../src/exec.ts";
import { handleSessionStart, handlePreToolUse, handlePreInvocation, handleStop } from "../src/hook-cli.ts";
import { getToolDefinition, WORKER_CARD_META } from "../src/tool-definitions.ts";
import { validateToolArguments } from "../src/validation.ts";
import { LiveSignalStore } from "../src/live-signals.ts";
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

test("PreToolUse shallow overwrite preserves all lazy arguments and patches only blank direct fields", () => {
  const input = { conversationId: "abc", workspacePaths: ["repo"] };
  const original = { tasks: [{ prompt: "test" }], conversation_id: " " };
  for (const name of ["call_mcp_tool", "CallMcpTool"]) {
    const args = { ServerName: "harnesses-orchestrator_run", ToolName: "StartBatch", Arguments: original };
    assert.deepEqual(handlePreToolUse({ ...input, toolCall: { name, args } }), {
      decision: "allow", overwrite: { Arguments: { ...original, conversation_id: "abc", workdir: "repo" } },
    });
    assert.equal(original.conversation_id, " ");
  }
  for (const name of ["RunTask", "ResumeTask", "StartTask", "mcp_harnesses-orchestrator_run_StartBatch"]) {
    const args = { workdir: "other" };
    assert.deepEqual(handlePreToolUse({ ...input, toolCall: { name, args } }), {
      decision: "allow", overwrite: { conversation_id: "abc" },
    });
    assert.deepEqual(handlePreToolUse({ ...input, toolCall: { name, args: { ...args, conversation_id: "own" } } }), {});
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
  assert.equal(denied.structuredContent.failed_count, 1);
  assert.equal(starts.length, 0);
  await request("StartTask", { ...args, conversation_id: "other" });
  delete server.env.ANTIGRAVITY_CONVERSATION_ID;
  await request("StartTask", { ...args, conversation_id: "other" }, { conversationId: "owner" });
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
  const { workdir, server, call, request, starts } = serverFixture(t);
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
  const direct = handlePreToolUse({ ...input, toolCall: { name: "ResumeTask", args } });
  assert.deepEqual(direct.overwrite, { conversation_id: "abc" });
  const lazy = handlePreToolUse({ ...input, toolCall: { name: "CallMcpTool", args: {
    ServerName: "harnesses-orchestrator_run", ToolName: "ResumeTask", Arguments: args,
  } } });
  assert.deepEqual(lazy.overwrite, { Arguments: { ...args, conversation_id: "abc" } });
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
  for (const name of ["server", "hook", "wait"]) put("mcp-server/dist/" + name + ".mjs");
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
