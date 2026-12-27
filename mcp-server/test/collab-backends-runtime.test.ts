import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildCodexCollabArgs, tomlString } from "../src/backends/codex.ts";
import { buildClaudeArgs, CLAUDE_READ_ONLY_ALLOWED_TOOLS } from "../src/backends/claude.ts";
import { buildCanonicalPiToolsArgs, buildPiArgs } from "../src/backends/pi.ts";
import { evaluateCanUseToolDecision } from "../src/bidirectional/stream-json.ts";
import { LiveSessionPool, runBidirectionalTurn } from "../src/bidirectional/pool.ts";
import { CollabBroker, COLLAB_CLAUDE_MCP_TOOLS, COLLAB_TOOL_NAMES } from "../src/collab.ts";
import { connectCollab } from "../src/collab-mcp.ts";
import {
  applyCollabPromptPreamble, prepareExec, prepareResume, qualifyCollabHarness, resolveCollabScriptPath,
} from "../src/exec.ts";
import { JobManager, isNonRetryableWorkerError } from "../src/jobs.ts";
import { runPreparedJob } from "../src/runner.ts";
import type { CollabAttemptBinding, CollabRunConfig, PreparedRun } from "../src/types.ts";
import { defaultUserConfig } from "../src/user-config.ts";

function temporaryDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab runtime 测试 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function binding(harness: CollabAttemptBinding["harness"]): CollabAttemptBinding {
  return {
    harness, bindingId: "attempt", groupId: "group", peerHandle: "peer",
    bootstrapPath: "C:\\临时 文件\\bootstrap.json",
    mcpConfigPath: "mcp config.json",
    allowedCollabTools: new Set(COLLAB_CLAUDE_MCP_TOOLS),
    cleanup() {},
  };
}

function preparation(backend: CollabAttemptBinding["harness"]): PreparedRun {
  return {
    backend, harness_id: backend, model: "default", prompt: "test", label: null,
    reasoning_effort: null, sandbox: "read-only", worktree: null,
    cwd: process.cwd(), workdir: process.cwd(), resumeSessionId: null,
    createCommand: () => [process.execPath, "-e", "process.exit(1)"],
  };
}

test("Codex escapes TOML and adds overrides last for start and resume on both transports", t => {
  const values = ['C:\\a b\\node.exe', '/测试/"quoted".mjs', "x\\y z"] as const;
  assert.equal(JSON.parse(tomlString(values[1])), values[1]);
  const flags = buildCodexCollabArgs(...values);
  assert.equal(JSON.parse(flags[1]!.split("=")[1]!), values[0]);
  assert.deepEqual(JSON.parse(flags[3]!.split("=")[1]!), values.slice(1));
  assert.equal(flags[5], "mcp_servers.harnesses_collab.tool_timeout_sec=300");
  const dir = temporaryDir(t);
  const command = path.join(dir, "codex.mjs");
  fs.writeFileSync(command, "// app-server thread/start");
  const config = defaultUserConfig({});
  const extraArgs = ["-c", "other=true"];
  Object.assign(config.harnesses.codex!, { command, enabled: true, extraArgs });
  const attempt = binding("codex");
  const collabRunConfig = {
    groupId: "group", peerHandle: "peer", acquireAttemptBinding: async () => attempt,
  };
  const args = { prompt: "hello", harness: "codex", model: "codex-default", collab: true, collabRunConfig };
  const expected = buildCodexCollabArgs(process.execPath, resolveCollabScriptPath("mcp"), attempt.bootstrapPath);
  for (const prep of [
    prepareExec(args, process.env, config),
    prepareResume({ ...args, session_id: "existing" }, process.env, undefined, config),
  ]) {
    assert.equal(prep.disableSessionPool, true);
    assert.equal(prep.collab, collabRunConfig);
    assert.equal(prep.collab_peer_handle, "peer");
    assert.equal(prep.bidirectional?.skipCapabilityCacheOnFailure, true);
    assert.deepEqual(prep.bidirectional.createCommand(attempt).slice(-11),
      ["app-server", "--listen", "stdio://", ...extraArgs, ...expected]);
    assert.deepEqual(prep.createCommand("out", attempt).slice(-9), [...extraArgs, ...expected, "-"]);
  }
  const normal = prepareExec({ ...args, collab: false }, process.env, config);
  assert.equal(normal.disableSessionPool, undefined);
  assert.equal(normal.collab, undefined);
  assert.equal(normal.bidirectional?.skipCapabilityCacheOnFailure, undefined);
  assert.deepEqual(normal.bidirectional?.createCommand().slice(-5), ["app-server", "--listen", "stdio://", ...extraArgs]);
  assert.deepEqual(normal.createCommand("out").slice(-3), [...extraArgs, "-"]);
});

test("Claude permissions are scoped to the five bound MCP names and resume omits effort", () => {
  const allowed = new Set(COLLAB_CLAUDE_MCP_TOOLS);
  assert.equal(allowed.size, 5);
  for (const sandbox of ["read-only", "workspace-write"] as const) {
    const args = buildClaudeArgs({
      sandbox, model: "test", effort: "high", resume: true, sessionId: "abc",
      collabMcpConfigPath: "config file", collabAllowedTools: [...allowed],
    });
    assert.equal(args.includes("--effort"), false);
    assert.equal(args[args.indexOf("--mcp-config") + 1], "config file");
    assert.equal(args[args.indexOf("--permission-mode") + 1], sandbox === "read-only" ? "plan" : "acceptEdits");
    const base = sandbox === "read-only" ? CLAUDE_READ_ONLY_ALLOWED_TOOLS : [];
    assert.equal(args[args.indexOf("--allowedTools") + 1], [...base, ...allowed].join(","));
    for (const name of allowed) {
      const input = { body: "test" };
      assert.deepEqual(evaluateCanUseToolDecision(sandbox, ".", name, input, allowed),
        { behavior: "allow", updatedInput: input });
      assert.equal(evaluateCanUseToolDecision(sandbox, ".", name, input).behavior, "deny");
      assert.equal(evaluateCanUseToolDecision(sandbox, ".", name + "_fake", input, allowed).behavior, "deny");
    }
  }
});

test("Pi read-only intersects selections and full access preserves defaults, aliases and positional arguments", () => {
  const tools = COLLAB_TOOL_NAMES;
  const read = (...args: string[]) => buildCanonicalPiToolsArgs("read-only", args, tools);
  const full = (...args: string[]) => buildCanonicalPiToolsArgs("danger-full-access", args, tools);
  assert.deepEqual(read().toolsArgs, ["--tools", ["read", "grep", "find", "ls", ...tools].join(",")]);
  assert.deepEqual(full().toolsArgs, []);
  for (const flag of ["--tools", "-t"]) {
    assert.deepEqual(read(flag, "read,bash,write,edit,read").toolsArgs, ["--tools", ["read", ...tools].join(",")]);
    assert.deepEqual(full(flag + "=bash,read,read").toolsArgs, ["--tools", ["bash", "read", ...tools].join(",")]);
  }
  for (const flag of ["--no-tools", "-nt"]) assert.throws(() => full(flag), /disables collaboration/);
  for (const flag of ["--exclude-tools", "-xt"]) {
    assert.throws(() => read(flag, "bash,collab_*"), /disables required/);
    assert.throws(() => full(flag + "=" + tools[0]), /disables required/);
    assert.throws(() => read(flag + "=*wait*"), /disables required/);
    assert.deepEqual(read(flag, "edit").cleanedExtraArgs, [flag, "edit"]);
    const command = buildPiArgs({
      model: "test", effort: null, sandbox: "read-only", collabExtensionPath: "extension",
      extraArgs: [flag + "=grep"],
    });
    assert.deepEqual(command.slice(-4), [flag, "grep", "-e", "extension"]);
  }
  for (const flag of ["--no-builtin-tools", "-nbt"]) {
    assert.deepEqual(read(flag), { toolsArgs: ["--tools", tools.join(",")], cleanedExtraArgs: [flag] });
    assert.deepEqual(full(flag), { toolsArgs: [], cleanedExtraArgs: [flag] });
  }
  const tail = ["--", "--no-tools", "-t", "bash"];
  const options = { model: "test", effort: null, sandbox: "read-only", extraArgs: ["-t=edit", ...tail] } as const;
  const plain = { ...options, extraArgs: [...options.extraArgs] };
  assert.deepEqual(buildPiArgs(plain).slice(-7), ["--tools", "read,grep,find,ls", "-t=edit", ...tail]);
  for (const rpc of [false, true]) {
    assert.deepEqual(buildPiArgs({ ...plain, rpc, collabExtensionPath: "ext" }).slice(-8),
      ["--tools", tools.join(","), "-e", "ext", ...tail]);
  }
});

test("Pi modifiers stay pure on writable runs and become explicit safe names on read-only runs", () => {
  const tools = COLLAB_TOOL_NAMES;
  const modifiers = tools.map(name => "+" + name);
  for (const sandbox of ["danger-full-access", "workspace-write", "read-only"] as const) {
    const parse = (value: string) => buildCanonicalPiToolsArgs(sandbox, ["-t", value], tools);
    for (const value of ["+grep", "-bash", "-bash,+grep"]) {
      const writable = [...value.split(","), ...modifiers];
      const safe = value === "-bash" ? ["read", "grep", "find", "ls"] : ["grep"];
      const expected = sandbox === "read-only" ? [...safe, ...tools] : writable;
      assert.deepEqual(parse(value), { toolsArgs: ["--tools", expected.join(",")], cleanedExtraArgs: [] });
    }
    assert.throws(() => parse("read,+grep"), /cannot mix/);
    assert.throws(() => parse("-collab_*"), /required collaboration tool/);
    assert.throws(() => parse("+grep,-collab_read_mailbox"), /required collaboration tool/);
    assert.throws(() => parse("--no-tools"), /requires a tool list/);
  }
  const safe = buildCanonicalPiToolsArgs("read-only", ["--tools=+bash,+write,+edit"], tools);
  assert.deepEqual(safe.toolsArgs, ["--tools", tools.join(",")]);
});

test("a Pi IPC client stays alive for pending calls and exits naturally when idle", { timeout: 10000 }, async t => {
  const broker = new CollabBroker({ dataDir: temporaryDir(t) });
  t.after(() => broker.close());
  const { groupId } = broker.createGroup("owner");
  broker.registerPeer(groupId, { handle: "a", jobId: "a" });
  broker.registerPeer(groupId, { handle: "b", jobId: "b" });
  broker.markPeerRunning(groupId, "a");
  broker.markPeerRunning(groupId, "b");
  const attempt = await broker.createBinding(groupId, "a", "a", "pi");
  const moduleUrl = new URL("../src/collab-mcp.ts", import.meta.url).href;
  const script = `
    import { connectCollab } from ${JSON.stringify(moduleUrl)};
    const client = connectCollab("pi-ext", process.env.HARNESS_COLLAB_BOOTSTRAP);
    await client.ready;
    await client.call(1, "ready", { tools_verified: true });
    const waiting = client.call(2, "collab_wait_message", { from: "b", timeout_seconds: 1 });
    await client.call(3, "collab_list_peers", {});
    console.log((await waiting).reason);
  `;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    windowsHide: true, timeout: 7000, env: { ...process.env, HARNESS_COLLAB_BOOTSTRAP: attempt.bootstrapPath },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = "";
  let errors = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { errors += data; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, errors);
  assert.equal(code, 0, errors);
  assert.equal(output.trim(), "timeout");
});

test("Pi startup errors retain non-retryable diagnostics unless readiness explicitly failed", async () => {
  for (const failed of [false, true]) {
    const prep = preparation("pi");
    prep.collab = {
      groupId: "group", peerHandle: "peer",
      acquireAttemptBinding: async () => ({
        ...binding("pi"), isReadyVerified: () => false, wasReadyFailed: () => failed,
      }),
    };
    prep.createCommand = () => [process.execPath, "-e", 'console.error("HTTP 401"); process.exitCode = 1;'];
    const job = new JobManager().createJob(prep);
    job.status = "running";
    const outcome = await runPreparedJob(job, prep);
    assert.equal(outcome.isError, true);
    assert.equal(outcome.exitCode, 1);
    if (failed) assert.match(outcome.error!, /did not verify tools/);
    else {
      assert.equal(outcome.error, "HTTP 401");
      assert.equal(isNonRetryableWorkerError(outcome.error), true);
    }
  }
});

test("Pi exit zero still requires verified tools on one-shot and RPC attempts", { timeout: 10000 }, async () => {
  const reply = { type: "message_end", message: { role: "assistant", content: "ok", stopReason: "stop" } };
  const rpc = [
    'const send = message => console.log(JSON.stringify(message));',
    'require("node:readline").createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, type } = JSON.parse(line);',
    '  send({ type: "response", id, success: true, data: { sessionId: "pi", disposition: "started" } });',
    '  if (type === "prompt") {',
    '    send(' + JSON.stringify(reply) + ');',
    '    send({ type: "agent_settled" });',
    '  }',
    '});',
  ].join("\n");
  for (const bidirectional of [false, true]) {
    for (const verified of [false, true]) {
      const prep = preparation("pi");
      let cleaned = false;
      prep.collab = {
        groupId: "group", peerHandle: "peer",
        acquireAttemptBinding: async () => ({
          ...binding("pi"),
          isReadyVerified: () => {
            assert.equal(cleaned, false);
            return verified;
          },
          cleanup() { cleaned = true; },
        }),
      };
      prep.createCommand = () => [process.execPath, "-e", "console.log(JSON.stringify(" + JSON.stringify(reply) + "))"];
      if (bidirectional) {
        prep.disableSessionPool = true;
        prep.bidirectional = {
          protocol: "pi-rpc", resolvedPath: process.execPath, allowOneShotFallback: false,
          createCommand: () => [process.execPath, "-e", rpc],
        };
      }
      const job = new JobManager().createJob(prep);
      job.status = "running";
      const outcome = await runPreparedJob(job, prep);
      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.isError, !verified);
      assert.equal(outcome.error, verified ? null : "Pi collaboration extension did not verify tools before exit.");
      assert.equal(outcome.noRetryOrFallback === true, !verified);
      assert.equal(cleaned, true);
    }
  }
});

test("deterministic Claude rejection never retries when collaborative fallback is unavailable", async () => {
  const config = defaultUserConfig({});
  config.policy.autoFallback = true;
  config.policy.executionMaxRetries = 1;
  config.harnesses.custom = { id: "custom", type: "custom", enabled: true, displayName: "Custom",
    command: process.execPath, argsTemplate: ["{prompt}"] };
  config.models.push({ id: "custom-test", label: "Custom", role: "execution", harness: "custom", model: "test" });
  config.fallbackExecutionProfile = "custom-test";
  Object.assign(config.harnesses.claude!, { command: process.execPath, enabled: true, transport: "oneshot" });
  for (const failure of ["unsupported", "null", "throws"]) {
    let attempts = 0;
    const prep = prepareExec({
      harness: "claude", model: "claude-sonnet", prompt: "test", collab: true,
      sandbox: "read-only", role: "execution",
    }, process.env, config, {
      collabRunConfig: {
        groupId: "group", peerHandle: "peer",
        acquireAttemptBinding: async harness => {
          attempts++;
          return binding(harness);
        },
      },
    });
    assert.equal(prep.maxRetries, 1);
    assert.equal(prep.fallbackPrep, undefined);
    assert.ok(prep.fallbackCandidate);
    if (failure === "null") prep.fallbackPrep = () => null;
    if (failure === "throws") prep.fallbackPrep = () => { throw new Error("cannot prepare"); };
    prep.createCommand = () => [
      process.execPath, "-e", 'console.error("invalid_prompt: rejected"); process.exitCode = 1;',
    ];
    const manager = new JobManager();
    const job = manager.createJob(prep);
    await manager.startJob(job, prep);
    assert.equal(job.status, "error");
    assert.match(job.error!, /invalid_prompt: rejected/);
    assert.equal(attempts, 1);
    assert.equal(job.events.some(event => event.title.startsWith("Retry ")), false);
  }
});

test("native collaboration qualifies ACP-only workers by transport", () => {
  for (const backend of ["codex", "claude", "pi", "acp", "gemini", "opencode", "copilot", "cursor",
    "kimi", "goose", "dsh", "qwen", "droid", "amp"] as const) {
    assert.equal(qualifyCollabHarness(backend, undefined, { transport: "acp" }), backend);
  }
  for (const backend of ["cursor", "droid"] as const) {
    assert.throws(() => qualifyCollabHarness(backend, undefined, { transport: "one-shot" }), /requires ACP/);
  }
  assert.throws(() => qualifyCollabHarness("custom"), /does not support 'custom'/);
});

test("cold resume evicts stale sessions and live notices are exclusive to Codex", { timeout: 15000 }, async t => {
  for (const [backend, protocol] of [
    ["codex", "codex-app-server"], ["claude", "claude-stream-json"], ["pi", "pi-rpc"],
  ] as const) {
    const prep = preparation(backend);
    const attempt = binding(backend);
    const calls: boolean[] = [];
    prep.disableSessionPool = true;
    prep.resumeSessionId = "old";
    prep.collab = {
      groupId: "group", peerHandle: "peer", acquireAttemptBinding: async () => attempt,
      registerLiveSteer: fn => calls.push(Boolean(fn)),
    };
    const pool = new LiveSessionPool();
    const evict = t.mock.method(pool, "evict");
    const checkout = t.mock.method(pool, "checkout");
    const checkin = t.mock.method(pool, "checkin");
    const job = new JobManager().createJob(prep);
    job.status = "running";
    const command = backend === "claude"
      ? 'process.stdin.once("data",()=>console.log(JSON.stringify({type:"result",session_id:"old",result:"ok",subtype:"success"})))'
      : "process.exit(1)";
    const result = await runBidirectionalTurn({
      job, prep, collabBinding: attempt, sessionPool: pool, env: process.env,
      spec: {
        protocol, resolvedPath: process.execPath, skipCapabilityCacheOnFailure: true, allowOneShotFallback: true,
        createCommand(received) {
          assert.equal(received, attempt);
          return [process.execPath, "-e", command];
        },
      },
    });
    if (backend === "claude") {
      assert.equal(result.kind, "completed");
      assert.equal(job.session_id, "old");
    }
    assert.deepEqual(evict.mock.calls[0]?.arguments, [backend, "old"]);
    assert.equal(checkout.mock.callCount(), 0);
    assert.equal(checkin.mock.callCount(), 0);
    assert.deepEqual(calls, backend === "codex" ? [true, false] : []);
  }
});

test("Pi fallback consumes a fresh attempt, cleans both and keeps capability detection usable", async t => {
  const dir = temporaryDir(t);
  const script = path.join(dir, "pi.mjs");
  const log = path.join(dir, "attempts");
  fs.writeFileSync(script, [
    "// runRpcMode get_state rpc",
    'import fs from "node:fs";',
    'fs.appendFileSync(process.env.LOG, process.env.HARNESS_COLLAB_BOOTSTRAP + "\\n");',
    'if (process.argv.includes("rpc")) process.exit(2);',
    'console.log(JSON.stringify({ type: "session", id: "one-shot" }));',
    'console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "ok", stopReason: "stop" } }));',
  ].join("\n"));
  const env = { ...process.env, PI_CLI_JS: script, LOG: log };
  const config = defaultUserConfig({});
  const events: string[] = [];
  const collabRunConfig: CollabRunConfig = {
    groupId: "group", peerHandle: "peer",
    async acquireAttemptBinding(harness, jobId) {
      assert.equal(harness, "pi");
      assert.equal(jobId, job.job_id);
      const bootstrapPath = "file-" + events.length;
      events.push("acquire " + bootstrapPath);
      return { ...binding(harness), bootstrapPath, cleanup: () => events.push("cleanup " + bootstrapPath) };
    },
  };
  const args = { harness: "pi", model: "pi-default", prompt: "test", sandbox: "read-only" };
  const prep = prepareExec({ ...args, collab: true, collabRunConfig }, env, config);
  const job = new JobManager().createJob(prep);
  job.status = "running";
  const result = await runPreparedJob(job, prep, env);
  assert.equal(result.protocolFallbackUsed, true);
  assert.equal(result.isError, false);
  assert.deepEqual(events, ["acquire file-0", "cleanup file-0", "acquire file-2", "cleanup file-2"]);
  assert.equal(fs.readFileSync(log, "utf8"), "file-0\nfile-2\n");
  assert.equal(prepareExec(args, env, config).bidirectional?.protocol, "pi-rpc");
});

test("broker reports unavailable worktrees, redacts status and revokes a failed Pi binding", async t => {
  let failure = "";
  const broker = new CollabBroker({
    dataDir: temporaryDir(t),
    onReadyFailed: (attempt, detail) => {
      assert.equal(attempt.toolsVerified, false);
      failure = detail;
    },
  });
  t.after(() => broker.close());
  const { groupId } = broker.createGroup("conversation");
  broker.registerPeer(groupId, { handle: "a", jobId: "job", ownedPaths: ["src/a"] });
  broker.registerPeer(groupId, { handle: "b", jobId: "other", ownedPaths: ["src/b"] });
  broker.markPeerRunning(groupId, "a");
  broker.updatePeerRuntime(groupId, "a", { backend: "pi", harnessId: "pi", model: "next" });
  const attempt = await broker.createBinding(groupId, "a", "job", "pi");
  const client = connectCollab("pi-ext", attempt.bootstrapPath);
  t.after(() => client.close());
  await client.call(0, "ready", { tools_verified: true });
  assert.deepEqual(await client.call(1, "collab_inspect_peer", { peer: "b", mode: "status" }), {
    ok: false, error_code: "peer_worktree_unavailable", error: "peer worktree unavailable",
    mode: "status", worktree_status: "shared", is_git_repo: false, truncated: false,
  });
  const preamble = broker.buildCollabPromptPreamble(groupId, "a");
  for (const part of ["@a", "@b [", "src/a", "src/b", "owned_paths", "ack_seqs", "collab_inspect_peer",
    "peer_terminated", "deadlock_detected", "slot_starvation", "timeout", "small talk"]) {
    assert.ok(preamble.includes(part), part);
  }
  broker.coordinatorPost(groupId, { to: "a", body: "private message" });
  const status = broker.getGroupStatus(groupId);
  assert.equal(status.peers[0]?.unacked_count, 1);
  assert.equal(status.peers[0]?.model, "next");
  assert.equal(status.peers[0]?.current_job_id, "job");
  assert.doesNotMatch(JSON.stringify(status), /private message|bootstrap|tokenHash/);
  await assert.rejects(client.call(2, "ready", {
    tools_verified: false, missing: [COLLAB_TOOL_NAMES[0]], shadowed: [COLLAB_TOOL_NAMES[1]],
  }));
  assert.match(failure, /missing: collab_list_peers.*shadowed: collab_inspect_peer/);
  assert.equal(attempt.revoked, true);
  broker.closeGroup(groupId);
  assert.equal(broker.getGroupStatus(groupId).status, "closed");
  assert.throws(() => broker.getGroupStatus("unknown"), /Unknown group/);
});

test("retry restores session metadata, job history and owner, then reports follow-up and replacement", async t => {
  const dir = temporaryDir(t);
  const sessions: string[] = [];
  const steps: string[] = [];
  const settlements: unknown[] = [];
  const manager = new JobManager({
    maxWorkers: 1,
    lifecycleHooks: {
      onJobSession: (_, id) => sessions.push(id),
      onWorkspacePrepared: () => steps.push("workspace"),
      onJobStarted: job => steps.push(...manager.getSemaphoreSnapshot().activeOwners, job.status),
      onJobSettled: (_, info) => settlements.push(info),
      isWorktreePinned: wt => {
        steps.push(wt);
        return true;
      },
    },
  });
  const prep = preparation("codex");
  prep.maxRetries = 1;
  prep.collab_group_id = "group";
  prep.collab_peer_handle = "peer";
  prep.prepareWorkspace = () => ({ worktree: dir, cwd: dir });
  let attempt = 0;
  prep.createCommand = () => {
    const events = attempt++ === 0 ? [
      { type: "thread.started", thread_id: "first" },
      { type: "item.completed", item: { type: "agent_message", text: "progress" } },
    ] : [{ type: "thread.started", thread_id: "second" }];
    return [process.execPath, "-e",
      'for (const event of ' + JSON.stringify(events) + ') console.log(JSON.stringify(event)); process.exitCode = 1;'];
  };
  const job = manager.createJob({ ...prep, conversation_id: "conversation", conversation_title: "title",
    role: "execution", agent_name: "agent", originWorktreeFlag: true });
  job.queueFollowup({ prompt: "continue", requested_at_ms: Date.now() });
  manager.markReplacing(job.job_id);
  await manager.startJob(job, prep);
  assert.deepEqual(sessions, ["first", "second", "first"]);
  assert.equal(job.session_id, "first");
  assert.deepEqual(steps, ["workspace", job.job_id, "running"]);
  assert.deepEqual(settlements, [{ hasPendingFollowup: true, replacing: true }]);
  const restored = new JobManager();
  restored.loadHistory(manager.exportHistorySnapshots());
  for (const store of [manager.sessions, restored.sessions]) {
    const record = store.get("first");
    assert.equal(record?.conversation_id, "conversation");
    assert.equal(record.conversation_title, "title");
    assert.equal(record.collab_group_id, "group");
    assert.equal(record.collab_peer_handle, "peer");
    assert.equal(record.worktree, dir);
    assert.equal(record.origin_worktree, true);
    assert.equal(record.agent_name, "agent");
    assert.equal(record.role, "execution");
  }
  assert.equal(manager.clearFinished(), 1);
  assert.equal(steps.at(-1), dir);
  assert.ok(fs.existsSync(dir));
});

test("a command construction failure still cleans its one-shot binding", async () => {
  const prep = preparation("claude");
  let cleaned = 0;
  prep.collab = {
    groupId: "group", peerHandle: "peer",
    acquireAttemptBinding: async () => ({ ...binding("claude"), cleanup() { cleaned++; } }),
  };
  prep.createCommand = () => { throw new Error("invalid config"); };
  const job = new JobManager().createJob(prep);
  const result = await runPreparedJob(job, prep);
  assert.match(result.error!, /invalid config/);
  assert.equal(cleaned, 1);
});

test("automatic model fallback is opt-in, checks the destination and uses the current peer", t => {
  const dir = temporaryDir(t);
  const config = defaultUserConfig({});
  const script = path.join(dir, "claude.mjs");
  fs.writeFileSync(script, "// control_request input-format");
  Object.assign(config.harnesses.codex!, { command: process.execPath, enabled: true });
  Object.assign(config.harnesses.claude!, { command: script, enabled: true });
  config.fallbackExecutionProfile = "claude-sonnet";
  const args = { harness: "codex", model: "codex-default", prompt: "test", collab: true, sandbox: "read-only" };
  const manual = prepareExec(args, process.env, config);
  assert.equal(config.policy.autoFallback, false);
  assert.ok(manual.fallbackCandidate);
  assert.equal(manual.fallbackPrep, undefined);

  config.policy.autoFallback = true;
  fs.writeFileSync(path.join(dir, "plan.md"), "review plan body");
  fs.writeFileSync(path.join(dir, "attachment.txt"), "context");
  const primary = prepareExec({
    ...args, workdir: dir, plan_file: "plan.md", context_files: ["attachment.txt"],
  }, process.env, config);
  const original = primary.prompt;
  const display = primary.displayPrompt;
  assert.match(original, /review plan body/);
  assert.match(original, /attachment.txt/);
  applyCollabPromptPreamble(primary, "peer instructions");
  applyCollabPromptPreamble(primary, "peer instructions");
  assert.equal(primary.prompt, "peer instructions\n\n" + original);
  assert.equal(primary.displayPrompt, display);
  const attempt = binding("claude");
  primary.collab = {
    groupId: "group", peerHandle: "peer", acquireAttemptBinding: async () => attempt,
  };
  primary.collab_group_id = "group";
  primary.collab_peer_handle = "peer";
  const fallback = primary.fallbackPrep?.();
  assert.ok(fallback);
  assert.equal(fallback.prompt, primary.prompt);
  assert.equal(fallback.displayPrompt, display);
  assert.equal(fallback.collab, primary.collab);
  assert.equal(fallback.collab_group_id, "group");
  assert.equal(fallback.collab_peer_handle, "peer");
  assert.equal(fallback.disableSessionPool, true);
  assert.equal(fallback.bidirectional?.skipCapabilityCacheOnFailure, true);
  const resume = prepareResume({
    ...args, harness: "claude", model: "claude-sonnet", session_id: "prior",
  }, process.env, undefined, config);
  assert.ok(resume.bidirectional);
  for (const command of [
    fallback.bidirectional.createCommand(attempt), fallback.createCommand(null, attempt),
    resume.bidirectional.createCommand(attempt), resume.createCommand(null, attempt),
  ]) {
    assert.equal(command[command.indexOf("--mcp-config") + 1], attempt.mcpConfigPath);
    assert.equal(command[command.indexOf("--allowedTools") + 1],
      [...CLAUDE_READ_ONLY_ALLOWED_TOOLS, ...COLLAB_CLAUDE_MCP_TOOLS].join(","));
    if (command.includes("--resume")) assert.ok(!command.includes("--effort"));
  }
  config.harnesses.custom = { id: "custom", type: "custom", enabled: true, displayName: "Custom",
    command: process.execPath, argsTemplate: ["{prompt}"] };
  config.models.push({ id: "custom-test", label: "Custom", role: "execution", harness: "custom", model: "test" });
  config.fallbackExecutionProfile = "custom-test";
  const unsupportedFallback = prepareExec(args, process.env, config);
  assert.equal(unsupportedFallback.fallbackPrep, undefined);
  assert.ok(unsupportedFallback.fallbackCandidate);
  const unsupported = { ...args, harness: "custom", model: "custom-test" };
  assert.throws(() => prepareExec(unsupported, process.env, config), /does not support 'custom'/);
  assert.throws(() => prepareResume(unsupported, process.env, undefined, config), /does not support 'custom'/);
});

test("collaboration keeps fallback metadata when the destination needs ACP", () => {
  const config = defaultUserConfig({});
  config.policy.autoFallback = true;
  Object.assign(config.harnesses.codex!, { command: process.execPath, enabled: true });
  const args = { harness: "codex", model: "codex-default", prompt: "test", collab: true, sandbox: "read-only" };
  for (const backend of ["cursor", "droid", "qwen"] as const) {
    config.harnesses[backend] = {
      id: backend, type: backend, displayName: backend, enabled: true, command: process.execPath, transport: "oneshot",
    };
    const id = backend + "-alternate";
    config.models.push({ id, label: id, role: "execution", harness: backend, model: "test" });
    config.fallbackExecutionProfile = id;
    const primary = prepareExec(args, process.env, config);
    assert.equal(primary.fallbackCandidate?.profile_id, id);
    const fallback = primary.fallbackPrep!();
    if (backend === "qwen") assert.equal(fallback?.backend, backend);
    else assert.equal(fallback, null);
  }
});

test("script resolution prefers adjacent bundles, dist and plugin bin over source", t => {
  const root = temporaryDir(t);
  const source = path.join(root, "mcp-server", "src");
  const dist = path.join(root, "mcp-server", "dist");
  const bin = path.join(root, "plugin", "bin");
  for (const kind of ["mcp", "pi-ext"] as const) {
    assert.equal(resolveCollabScriptPath(kind, source), path.join(source, "collab-" + kind + ".ts"));
    for (const dir of [bin, dist, source]) {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "collab-" + kind + ".mjs");
      fs.writeFileSync(file, "");
      assert.equal(resolveCollabScriptPath(kind, source), file);
    }
  }
});

test("cancellation hooks distinguish steering, user cancellation and shutdown", async () => {
  const cancelled: unknown[] = [];
  const manager = new JobManager({ lifecycleHooks: {
    onJobCancelled: (_, info) => cancelled.push(info),
  } });
  const prep = preparation("codex");
  const first = manager.createJob(prep);
  manager.markReplacing(first.job_id);
  await manager.interruptJobForSteer(first);
  manager.cancelJob(manager.createJob(prep));
  manager.createJob(prep);
  manager.shutdown();
  assert.deepEqual(cancelled, [
    { preservingSession: true, replacing: true },
    { preservingSession: false, replacing: false },
    { preservingSession: false, replacing: false },
  ]);
});

test("completed Pi work without verified tools suppresses retries and automatic fallback", async () => {
  const prep = preparation("pi");
  let attempts = 0;
  let fallbacks = 0;
  prep.collab = {
    groupId: "group", peerHandle: "peer",
    acquireAttemptBinding: async () => {
      attempts++;
      return { ...binding("pi"), isReadyVerified: () => false };
    },
  };
  prep.maxRetries = 2;
  prep.fallbackPrep = () => { fallbacks++; return null; };
  const reply = { type: "message_end", message: { role: "assistant", content: "ok", stopReason: "stop" } };
  prep.createCommand = () => [process.execPath, "-e", "console.log(JSON.stringify(" + JSON.stringify(reply) + "))"];
  const manager = new JobManager();
  const job = manager.createJob(prep);
  await manager.startJob(job, prep);
  assert.match(job.error!, /did not verify tools/);
  assert.equal(attempts, 1);
  assert.equal(fallbacks, 0);
});
