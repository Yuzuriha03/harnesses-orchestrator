import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildDshOverlayYaml, findDshCommand } from "../src/backends/dsh.ts";
import { applyCollabPromptPreamble, prepareExec, prepareResume, resolveCollabScriptPath } from "../src/exec.ts";
import { runPreparedJob } from "../src/runner.ts";
import { OrchestratorServer } from "../src/server.ts";
import type { Backend, CollabAttemptBinding } from "../src/types.ts";
import { defaultUserConfig } from "../src/user-config.ts";

// Keep capability markers in a separate entry point so static probing sees only
// the protocol advertised by this particular CLI.
const agent = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const { BACKEND, TRACE, PEER, PLAIN, FAIL_ACP } = process.env;
const acp = BACKEND === "acp" || argv.includes("acp") || argv.includes("--acp");
const stream = argv.includes("--stream-json-input") || argv.includes("--input-format");
const send = message => console.log(JSON.stringify(message));
const flag = name => argv[argv.indexOf(name) + 1];
const envKeys = ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH", "OPENCODE_CONFIG_CONTENT"];
const flags = ["--additional-mcp-config", "--mcp-config-file", "--with-extension", "--mcp-config"];
const channels = [...flags.filter(name => argv.includes(name)), ...envKeys.filter(key => process.env[key])];
assert.equal(process.env.HARNESS_COLLAB_BOOTSTRAP, undefined);
if (acp || PLAIN) assert.deepEqual(channels, []);
if (acp && FAIL_ACP) {
  fs.appendFileSync(TRACE, "handshake\n");
  process.exit(1);
}

function privateFile(file) {
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.appendFileSync(TRACE, "file:" + file + "\n");
  return fs.readFileSync(file, "utf8");
}

function nativeServer() {
  if (BACKEND === "dsh") {
    assert.equal(flag("--profile"), "headless");
    const yaml = privateFile(flag("--patch"));
    if (PLAIN) return assert.doesNotMatch(yaml, /harnesses-collab-mcp/);
    assert.match(yaml, /serverName: harnesses_collab/);
    const [, command, script, bootstrap] = yaml.match(/command: (.+)\n +args:\n +- (.+)\n +- (.+)/);
    return { command: JSON.parse(command), args: [JSON.parse(script), JSON.parse(bootstrap)] };
  }
  if (PLAIN) return;
  assert.equal(channels.length, 1);
  switch (BACKEND) {
    case "gemini":
    case "qwen":
      const settings = JSON.parse(privateFile(process.env[envKeys[BACKEND === "gemini" ? 0 : 1]]));
      if (process.env.CHECK_POLICY) assert.equal(settings.managed, true);
      return settings.mcpServers.harnesses_collab;
    case "opencode": {
      const [command, ...args] = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp.harnesses_collab.command;
      return { command, args };
    }
    case "copilot": {
      const arg = flag("--additional-mcp-config");
      assert.ok(arg.startsWith("@"));
      return JSON.parse(privateFile(arg.slice(1))).mcpServers.harnesses_collab;
    }
    case "kimi":
      return JSON.parse(privateFile(flag("--mcp-config-file"))).mcpServers.harnesses_collab;
    case "goose": {
      const extension = flag("--with-extension");
      assert.match(extension, /^'.*' '.*' '.*'$/);
      const [command, ...args] = extension.slice(1, -1).split("' '").map(s => s.replaceAll("'\\''", "'"));
      return { command, args };
    }
    case "amp":
      assert.equal(argv[0], "--mcp-config");
      assert.deepEqual(argv.slice(2, 6), ["threads", "continue", "previous", "--execute"]);
      return JSON.parse(argv[1]).harnesses_collab;
  }
}

async function exchange({ command, args }) {
  assert.match(args[0], /collab-mcp\.mjs$/);
  assert.equal(args.length, 2);
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.id, id);
    assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply));
    return reply.result.structuredContent;
  }
  const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18" });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    assert.equal((await call("collab_list_peers")).peers.length, 2);
    if (PEER) {
      const other = PEER === "a" ? "b" : "a";
      await call("collab_send_message", { to: other, body: "hello " + other });
      const mail = await call("collab_wait_message", { from: other, timeout_seconds: 15 });
      assert.match(JSON.stringify(mail), new RegExp("hello " + PEER));
      if (PEER === "a") {
        const read = await call("collab_inspect_peer", { peer: "b", mode: "read", path: "work.txt" });
        assert.match(JSON.stringify(read), /peer content/);
      }
    }
    fs.appendFileSync(TRACE, "connected\n");
  } finally {
    child.stdin.end();
  }
}

function verifyPrompt(prompt) {
  assert.match(prompt, PLAIN ? /^task$/ : /ROSTER.*task/s);
}

if (acp || stream) {
  const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await input.next()).value);
  if (acp) {
    const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
    if (process.env.HANG_ACP) await new Promise(() => setInterval(() => {}, 1000));
    reply((await next()).id, { agentCapabilities: { loadSession: true } });
    const setup = await next();
    assert.equal(setup.method, PEER === "b" ? "session/load" : "session/new");
    const servers = setup.params.mcpServers;
    assert.equal(servers.length, 1);
    assert.equal(servers[0].name, "harnesses_collab");
    assert.deepEqual(servers[0].env, []);
    reply(setup.id, { sessionId: "previous" });
    let prompt = await next();
    if (prompt.method === "session/set_model") {
      if (process.env.FAIL_MODEL) {
        send({ jsonrpc: "2.0", id: prompt.id, error: { code: -1, message: "model unavailable" } });
        process.exit(0);
      }
      reply(prompt.id, {});
      prompt = await next();
    }
    assert.equal(prompt.method, "session/prompt");
    verifyPrompt(JSON.stringify(prompt.params.prompt));
    const update = update => send({ jsonrpc: "2.0", method: "session/update", params: { update } });
    for (const kind of ["other", "execute"]) {
      const toolCall = { toolCallId: kind };
      update({ sessionUpdate: "tool_call", ...toolCall, title: "collab_inspect_peer", kind });
      const options = ["allow_always", "allow_once", "reject_once"].map(kind => ({ kind, optionId: kind }));
      send({ jsonrpc: "2.0", id: kind, method: "session/request_permission", params: { toolCall, options } });
      assert.equal((await next()).result.outcome.optionId, kind === "other" ? "allow_once" : "reject_once");
    }
    if (!process.env.IGNORE_MCP) await exchange(servers[0]);
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
    reply(prompt.id, { stopReason: "end_turn" });
  } else {
    const user = await next();
    assert.equal(user.type, "user");
    verifyPrompt(JSON.stringify(user));
    send({ type: "control_request", request_id: "1",
      request: { subtype: "can_use_tool", tool_name: "collab_read_mailbox", input: {} } });
    assert.equal((await next()).response.response.behavior, "allow");
    await exchange(nativeServer());
    send({ type: "result", subtype: "success", result: "ok" });
  }
} else {
  const stdin = BACKEND === "gemini" || BACKEND === "qwen";
  if (stdin) assert.equal(flag("-p"), "");
  const prompt = stdin ? fs.readFileSync(0, "utf8") : argv.includes("--prompt") ? flag("--prompt") : argv.includes("-p") ? flag("-p") : fs.readFileSync(0, "utf8");
  verifyPrompt(prompt);
  const server = nativeServer();
  if (!PLAIN) await exchange(server);
  send({ type: BACKEND === "dsh" ? "final" : "result", subtype: "success", text: "ok", result: "ok" });
}
`;

function temporary(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab cli "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

function fixture(t: TestContext) {
  const root = temporary(t);
  const env = { ...process.env, HARNESSES_DATA_DIR: root, PLUGIN_DATA: root } as NodeJS.ProcessEnv;
  for (const key of ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "QWEN_CODE_SYSTEM_SETTINGS_PATH",
    "OPENCODE_CONFIG_CONTENT", "HARNESS_COLLAB_BOOTSTRAP"]) delete env[key];
  fs.writeFileSync(path.join(root, "mock.mjs"), agent);
  const server = new OrchestratorServer({ env, disableHistory: true });
  t.after(() => server.shutdownAndWait());
  const broker = server["collabBroker"];
  const { groupId } = broker.createGroup("owner");
  function prepare(backend: Backend, mode: "oneshot" | "stream" | "acp" | "rpc" | "dual", resume = false, collab = true) {
    const config = defaultUserConfig(env);
    const command = path.join(root, backend + "-" + mode + ".mjs");
    const marker = mode === "stream" ? "input-format stream-json-input"
      : mode === "rpc" ? "stream-jsonrpc" : mode === "dual" ? "stream-jsonrpc --acp"
      : mode === "acp" ? "--acp session/prompt" : "";
    fs.writeFileSync(command, "// " + marker + "\nimport './mock.mjs';\n");
    config.harnesses[backend] = {
      id: backend, type: backend, displayName: backend, command, enabled: true,
      transport: mode === "oneshot" ? "oneshot" : "auto",
      env: { BACKEND: backend, TRACE: path.join(root, "trace") },
    };
    const sandbox = backend === "gemini" ? "workspace-write" : mode === "acp" || backend === "acp" || mode === "rpc" || backend === "qwen"
      ? "read-only" : "danger-full-access";
    const args = { harness: backend, workdir: root, sandbox, prompt: "task", collab };
    const prep = resume
      ? prepareResume({ ...args, session_id: "previous" }, env, undefined, config)
      : prepareExec(args, env, config);
    // Launch standalone JS fixtures with Node on platforms without shebang support.
    const launch = (argv: string[]) => argv[0] === command ? [process.execPath, ...argv] : argv;
    const oneShot = prep.createCommand;
    prep.createCommand = (...args) => launch(oneShot(...args));
    if (prep.bidirectional) {
      const bidirectional = prep.bidirectional.createCommand;
      prep.bidirectional.createCommand = (...args) => launch(bidirectional(...args));
    }
    if (collab) applyCollabPromptPreamble(prep, "ROSTER");
    return prep;
  }

  function worker(prep: ReturnType<typeof prepare>, handle = "a", workspace = {}) {
    const job = server.manager.createJob(prep);
    job.status = "running";
    broker.registerPeer(groupId, { handle, jobId: job.job_id, ...workspace });
    broker.markPeerRunning(groupId, handle);
    const bindings: CollabAttemptBinding[] = [];
    if (prep.disableSessionPool) {
      const config = server["makeCollabRunConfig"](groupId, handle);
      prep.collab = {
        ...config,
        async acquireAttemptBinding(...args) {
          assert.ok(bindings.every(b => !fs.existsSync(b.bootstrapPath)));
          const binding = await config.acquireAttemptBinding(...args);
          bindings.push(binding);
          return binding;
        },
      };
    }
    return {
      bindings, job,
      execute: (extra: NodeJS.ProcessEnv) => runPreparedJob(job, prep, { ...env, ...extra }),
      async run(extra: NodeJS.ProcessEnv = {}) {
        const result = await this.execute(extra);
        assert.equal(result.error, null, result.error ?? "");
        assert.equal(result.finalOutput, "ok");
        for (const binding of bindings) assert.ok(!fs.existsSync(binding.bootstrapPath));
      },
    };
  }
  function checkTrace(expected: string[]) {
    const trace = path.join(root, "trace");
    const lines = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n") : [];
    for (const line of lines) if (line.startsWith("file:")) assert.ok(!fs.existsSync(line.slice(5)), line);
    assert.deepEqual(lines.filter(line => !line.startsWith("file:")), expected);
  }
  return { root, server, prepare, worker, checkTrace, broker, groupId };
}

for (const backend of ["dsh", "gemini", "qwen", "opencode", "copilot", "goose", "kimi", "amp"] as const) {
  for (const collab of [true, false]) {
    test(backend + " one-shot " + (collab ? "connects via native MCP" : "omits collaboration"), async t => {
      const { prepare, worker, broker, groupId, checkTrace } = fixture(t);
      const prep = prepare(backend, "oneshot", backend === "amp", collab);
      const a = worker(prep);
      broker.registerPeer(groupId, { handle: "b", jobId: "two" });
      await a.run(collab ? { HARNESS_COLLAB_BOOTSTRAP: "stale" } : { PLAIN: "1" });
      assert.deepEqual(a.bindings.map(b => b.transport), collab ? ["one-shot"] : []);
      checkTrace(collab ? ["connected"] : []);
    });
  }
}

for (const backend of ["qwen", "amp"] as const) {
  test(backend + " stream-json approves a collaboration tool and connects", async t => {
    const { prepare, worker, broker, groupId, checkTrace } = fixture(t);
    const a = worker(prepare(backend, "stream", true));
    broker.registerPeer(groupId, { handle: "b", jobId: "two" });
    await a.run();
    assert.deepEqual(a.bindings.map(b => b.transport), [backend + "-stream-json"]);
    checkTrace(["connected"]);
  });
}

test("ACP peers exchange mail, inspect a worktree and deny spoofed execute requests", async t => {
  const { root, server, prepare, worker, checkTrace } = fixture(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  git("init", "-q");
  git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "base");
  const worktree = path.join(root, "peer");
  git("worktree", "add", "-q", "--detach", worktree);
  fs.writeFileSync(path.join(worktree, "work.txt"), "peer content");
  const a = worker(prepare("acp", "oneshot"));
  const b = worker(prepare("qwen", "acp", true), "b", {
    ...server["resolvePeerWorkspaceMetadata"](root, worktree), ownedPaths: ["work.txt"],
  });
  await Promise.all([a.run({ PEER: "a" }), b.run({ PEER: "b" })]);
  checkTrace(["connected", "connected"]);
});

for (const backend of ["gemini", "opencode", "qwen", "copilot", "goose", "kimi", "cursor", "droid"] as const) {
  test(backend + " ACP uses only session MCP servers", async t => {
    const { prepare, worker, broker, groupId, checkTrace } = fixture(t);
    const a = worker(prepare(backend, "acp"));
    broker.registerPeer(groupId, { handle: "b", jobId: "two" });
    await a.run();
    assert.deepEqual(a.bindings.map(b => b.transport), ["acp"]);
    assert.equal(a.bindings[0]?.mcpConfigPath, undefined);
    assert.equal(a.bindings[0]?.envOverrides, undefined);
    checkTrace(["connected"]);
  });
}

test("pre-turn ACP failure revokes the old bootstrap before Gemini one-shot", async t => {
  const { prepare, worker, broker, groupId, checkTrace } = fixture(t);
  const prep = prepare("gemini", "acp");
  const a = worker(prep);
  broker.registerPeer(groupId, { handle: "b", jobId: "two" });
  await a.run({ FAIL_ACP: "1" });
  assert.deepEqual(a.bindings.map(b => b.transport), ["acp", "one-shot"]);
  assert.notEqual(a.bindings[0]?.bootstrapPath, a.bindings[1]?.bootstrapPath);
  checkTrace(["handshake", "connected"]);
});

for (const resume of [false, true]) {
  test((resume ? "resume" : "exec") + " preserves updated argv prompts and guards unsupported transports", t => {
    const { prepare } = fixture(t);
    for (const backend of ["copilot", "kimi"] as const) {
      const prep = prepare(backend, "oneshot", resume);
      const command = prep.createCommand(null);
      assert.equal(command[command.indexOf(backend === "kimi" ? "--prompt" : "-p") + 1], prep.prompt);
      assert.match(prep.prompt, /ROSTER/);
    }
    assert.throws(() => prepare("custom", "oneshot", resume), /does not support 'custom'/);
    assert.throws(() => prepare("droid", "rpc", resume), /requires ACP/);
    assert.equal(prepare("droid", "dual", resume, false).bidirectional?.protocol, "droid-jsonrpc");
    const dual = prepare("droid", "dual", resume).bidirectional!;
    assert.equal(dual.protocol, "acp");
    assert.deepEqual(dual.createCommand().slice(-3), ["exec", "--output-format", "acp"]);
    for (const backend of ["cursor", "droid"] as const) {
      assert.throws(() => prepare(backend, "oneshot", resume), /requires ACP/);
      const spec = prepare(backend, "acp", resume).bidirectional!;
      assert.equal(spec.protocol, "acp");
      assert.equal(spec.allowOneShotFallback, false);
      assert.throws(() => spec.validateOneShotFallback!(), /requires ACP/);
    }
  });
}

test("local DeepSeek Harness composes the headless collaboration overlay", t => {
  let resolved;
  try {
    resolved = findDshCommand();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Could not locate DeepSeek Harness CLI (dsh)")) {
      return t.skip("DeepSeek Harness unavailable");
    }
    throw error;
  }
  const dir = temporary(t);
  const patch = path.join(dir, "collab.yml");
  fs.writeFileSync(patch, buildDshOverlayYaml({
    model: "", effort: null, env: process.env,
    collabMcp: { command: process.execPath, args: [resolveCollabScriptPath("mcp"), path.join(dir, "bootstrap.json")] },
  }), { mode: 0o600 });
  const [exe, ...args] = resolved.command;
  const result = spawnSync(exe!, [...args, "--profile", "headless", "--patch", patch, "--dump-config"], {
    env: { ...process.env, ...resolved.env, DSH_HOME: dir, USERPROFILE: dir, HOME: dir }, cwd: dir, windowsHide: true, encoding: "utf8", timeout: 30000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("harnesses-collab-mcp"));
});

test("Cursor returning a normal answer without MCP authentication fails", async t => {
  const { prepare, worker } = fixture(t);
  const a = worker(prepare("cursor", "acp"));
  const result = await a.execute({ IGNORE_MCP: "1" });
  assert.equal(result.isError, true);
  assert.match(result.error!, /did not authenticate/);
  assert.ok(!fs.existsSync(a.bindings[0]!.bootstrapPath));
});

for (const backend of ["gemini", "qwen"] as const) {
  test(backend + " resumes via stdin with worker-relative settings and defaults", async t => {
    const { root, prepare, worker, broker, groupId } = fixture(t);
    const a = worker(prepare(backend, "oneshot", true));
    broker.registerPeer(groupId, { handle: "b", jobId: "two" });
    const prefix = backend === "gemini" ? "GEMINI_CLI_SYSTEM_" : "QWEN_CODE_SYSTEM_";
    fs.mkdirSync(path.join(root, "policy"));
    fs.writeFileSync(path.join(root, "policy/settings.json"), '{"managed":true}');
    const defaults = backend === "gemini" ? {} : { [prefix + "DEFAULTS_PATH"]: "custom.json" };
    await a.run({ ...defaults, [prefix + "SETTINGS_PATH"]: "policy/settings.json", CHECK_POLICY: "1" });
    assert.equal(a.bindings[0]!.envOverrides![prefix + "DEFAULTS_PATH"],
      path.join(root, backend === "gemini" ? "policy/system-defaults.json" : "custom.json"));
  });

  test(backend + " ACP setup failure falls back to stdin without retaining a provisional ID", async t => {
    const { prepare, worker, broker, groupId, server } = fixture(t);
    const prep = prepare(backend, "acp");
    prep.model = "requested";
    const a = worker(prep);
    broker.registerPeer(groupId, { handle: "b", jobId: "two" });
    await a.run(backend === "gemini" ? { FAIL_MODEL: "1" } : { HANG_ACP: "1", HARNESSES_ACP_SETUP_TIMEOUT_MS: "300" });
    assert.deepEqual(a.bindings.map(b => b.transport), ["acp", "one-shot"]);
    assert.equal(a.job.session_id, null);
    assert.equal(server.manager.sessions.get("previous"), undefined);
  });
}

test("one-shot ACP setup timeout releases the binding", async t => {
  const { prepare, worker } = fixture(t);
  const a = worker(prepare("acp", "oneshot"));
  const result = await a.execute({ HANG_ACP: "1", HARNESSES_ACP_SETUP_TIMEOUT_MS: "300" });
  assert.match(result.error!, /timed out/);
  assert.ok(!fs.existsSync(a.bindings[0]!.bootstrapPath));
});

test("Windows locks defer bootstrap and DSH overlay cleanup until shutdown", async t => {
  const { prepare, worker, broker, groupId, server } = fixture(t);
  const a = worker(prepare("dsh", "oneshot"));
  broker.registerPeer(groupId, { handle: "b", jobId: "two" });
  const pending = await broker.createBinding(groupId, "b", "two", "dsh");
  let locked = true;
  let overlay = "";
  const { rmSync, unlinkSync } = fs;
  t.mock.method(fs, "unlinkSync", (file: string) => {
    if (locked && file === pending.bootstrapPath) throw Object.assign(new Error("busy"), { code: "EPERM" });
    unlinkSync(file);
  });
  t.mock.method(fs, "rmSync", (dir: string, options: fs.RmOptions) => {
    if (locked && path.basename(dir).startsWith("harnesses-dsh-")) {
      overlay = dir;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    rmSync(dir, options);
  });
  assert.equal((await a.execute({})).error, null);
  broker.revokeBinding(pending.bindingId);
  const file = pending.bootstrapPath;
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(overlay));
  locked = false;
  await server.shutdownAndWait();
  assert.ok(!fs.existsSync(file));
  assert.ok(!fs.existsSync(overlay));
});

test("JobManager never replays a completed unauthenticated Cursor ACP turn", async t => {
  const { prepare, worker, server } = fixture(t);
  const prep = prepare("cursor", "acp");
  prep.envOverrides = { ...prep.envOverrides, IGNORE_MCP: "1" };
  prep.maxRetries = 2;
  let fallbacks = 0;
  prep.fallbackPrep = () => { fallbacks++; return null; };
  const { job, bindings } = worker(prep);
  job.status = "queued";
  await server.manager.startJob(job, prep);
  assert.match(job.error!, /did not authenticate/);
  assert.equal(fallbacks, 0);
  assert.equal(bindings.length, 1);
  assert.equal(job.fallback_used, false);
});
