import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { buildClaudeArgs } from "../src/backends/claude.ts";
import { buildCodexCollabArgs } from "../src/backends/codex.ts";
import { buildPiArgs } from "../src/backends/pi.ts";
import { CollabBroker, COLLAB_CLAUDE_MCP_TOOLS } from "../src/collab.ts";
import { OrchestratorServer } from "../src/server.ts";

function temporary(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab 空间 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const source = path.resolve(import.meta.dirname, "../src");

async function bundle(dir: string) {
  const require = createRequire(import.meta.url);
  const esbuild = require(require.resolve("esbuild", { paths: [import.meta.dirname, path.resolve(source, "../../web")] }));
  await esbuild.build({
    entryPoints: ["collab-mcp", "collab-pi-ext"].map(name => path.join(source, name + ".ts")),
    outdir: dir, outExtension: { ".js": ".mjs" }, bundle: true, platform: "node", format: "esm", target: "node20",
    plugins: [{
      name: "local-typescript",
      setup(build: { onResolve: Function }) {
        build.onResolve({ filter: /\.ts$/ }, ({ resolveDir, path: file }: { resolveDir: string; path: string }) =>
          ({ path: path.resolve(resolveDir, file) }));
      },
    }],
  });
}

for (const packaged of [false, true]) {
  test(`spawned ${packaged ? "Unicode path bundles" : "TypeScript sources"} exchange mail and inspect a Git worktree`, { timeout: 30000 }, async t => {
    const dir = temporary(t);
    if (packaged) await bundle(dir);
    const script = (name: string) => packaged ? path.join(dir, name + ".mjs") : path.join(source, name + ".ts");
    const repo = path.join(dir, "main");
    const worktree = path.join(dir, "peer 副本");
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base");
    git("worktree", "add", "-q", "--detach", worktree);
    fs.writeFileSync(path.join(worktree, "work.txt"), "isolated content");
    const server = new OrchestratorServer({ env: { HARNESSES_DATA_DIR: dir }, disableHistory: true });
    t.after(() => server.shutdown());
    const broker = server["collabBroker"];
    const { groupId } = broker.createGroup("owner");
    broker.registerPeer(groupId, { handle: "a", jobId: "one" });
    broker.registerPeer(groupId, { handle: "b", jobId: "two", backend: "pi", ownedPaths: ["work.txt"],
      ...server["resolvePeerWorkspaceMetadata"](repo, worktree) });
    for (const handle of ["a", "b"]) broker.markPeerRunning(groupId, handle);
    const binding = await broker.createBinding(groupId, "a", "one", "codex");
    const pi = await broker.createBinding(groupId, "b", "two", "pi");
    const child = spawn(process.execPath, ["--experimental-strip-types", script("collab-mcp"), binding.bootstrapPath],
      { stdio: "pipe", windowsHide: true });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method: string, params: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      const line = await lines.next();
      assert.equal(line.done, false);
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert.ok(reply.result && !reply.result.isError, line.value);
      return reply.result;
    }
    const call = async (name: string, args = {}) => (await rpc("tools/call", { name, arguments: args })).structuredContent;
    await rpc("initialize", { protocolVersion: "2025-06-18" });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    assert.equal((await call("collab_list_peers")).peers.length, 2);
    const inspected = await call("collab_inspect_peer", { peer: "b", mode: "read", path: "work.txt" });
    assert.equal(inspected.ok, true);
    assert.match(JSON.stringify(inspected), /isolated content/);
    await call("collab_send_message", { to: "b", body: "question" });
    const pending = call("collab_wait_message", { from: "b", timeout_seconds: 10 });
    const extension = pathToFileURL(script("collab-pi-ext")).href;
    const program = `
      import extension from ${JSON.stringify(extension)};
      const tools = new Map();
      let ready;
      extension({
        registerTool(tool) { tools.set(tool.name, tool); },
        getAllTools: () => [...tools.keys()],
        getActiveTools: () => [...tools.keys()],
        on(event, handler) { if (event === "session_start") ready = handler; },
      });
      await ready();
      const mail = await tools.get("collab_read_mailbox").execute("1", {});
      if (mail.details.messages[0].body !== "question") throw Error("missing mail");
      await tools.get("collab_send_message").execute("2", {to:"a", body:"answer"});
    `;
    const peer = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", program],
      { env: { ...process.env, HARNESS_COLLAB_BOOTSTRAP: pi.bootstrapPath }, windowsHide: true });
    t.after(() => { if (peer.exitCode === null) peer.kill(); });
    let errors = "";
    peer.stderr.on("data", data => { errors += data; });
    const [[code], waited] = await Promise.all([once(peer, "exit"), pending]);
    assert.equal(code, 0, errors);
    assert.equal(pi.toolsVerified, true);
    assert.equal(waited.reason, "message");
    assert.equal(waited.messages[0].body, "answer");
    assert.equal((await call("collab_read_mailbox")).messages[0].body, "answer");
    child.stdin.end();
    assert.equal((await once(child, "exit"))[0], 0);
  });
}

function findCli(name: string) {
  const windows = process.platform === "win32";
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (windows && name === "codex") dirs.push(path.join(os.homedir(), ".codex", ".sandbox-bin"));
  for (const dir of dirs) {
    const exe = path.join(dir, windows ? name + ".exe" : name);
    if (fs.existsSync(exe)) return [exe];
    if (!windows) continue;
    const shim = path.join(dir, name + ".cmd");
    if (!fs.existsSync(shim)) continue;
    const target = fs.readFileSync(shim, "utf8").match(/"%dp0%[\\/]+(node_modules[\\/][^"]+\.(?:js|exe))"/i)?.[1];
    if (target) {
      const entry = path.resolve(dir, target);
      return entry.endsWith(".js") ? [process.execPath, entry] : [entry];
    }
  }
}

test("local Pi print exits after a verified collaboration turn with inline exclusions", { timeout: 30000 }, async t => {
  const cli = findCli("pi");
  if (!cli) return t.skip("pi unavailable");
  const dir = temporary(t);
  await bundle(dir);
  const broker = new CollabBroker({ dataDir: dir });
  t.after(() => broker.close());
  const { groupId } = broker.createGroup("owner");
  broker.registerPeer(groupId, { handle: "worker", jobId: "one" });
  broker.markPeerRunning(groupId, "worker");
  const attempt = await broker.createBinding(groupId, "worker", "one", "pi");

  // Drive a real print turn using only a local streaming model endpoint.
  const tools: string[] = [];
  const endpoint = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const input = JSON.parse(body);
      for (const tool of input.tools ?? []) tools.push(tool.function.name);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = { id: "local", model: "fixture", created: 1, object: "chat.completion.chunk" };
      for (const choice of [
        { index: 0, delta: { role: "assistant", content: "local-response" }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: "stop" },
      ]) {
        res.write("data: " + JSON.stringify({ ...chunk, choices: [choice] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    });
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => { endpoint.close(); });
  const address = endpoint.address();
  assert.ok(address && typeof address !== "string");
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: {
    localfixture: { baseUrl: "http://127.0.0.1:" + address.port + "/v1", api: "openai-completions",
      apiKey: "local-only", models: [{ id: "fixture" }] },
  } }));
  const args = buildPiArgs({
    model: "localfixture/fixture", effort: null, sandbox: "read-only",
    collabExtensionPath: path.join(dir, "collab-pi-ext.mjs"),
    extraArgs: ["--exclude-tools=grep", "--no-session"],
  });
  const child = spawn(cli[0]!, [...cli.slice(1), ...args, "Reply with local-response"], {
    cwd: dir, windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_SKIP_VERSION_CHECK: "1",
      HARNESS_COLLAB_BOOTSTRAP: attempt.bootstrapPath },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = "";
  let errors = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { errors += data; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null, errors);
  assert.equal(code, 0, errors);
  assert.ok(attempt.toolsVerified, errors);
  assert.ok(tools.includes("collab_list_peers"));
  assert.ok(!tools.includes("grep"));
  assert.match(output, /local-response/);
});

for (const name of ["codex", "claude", "pi"]) {
  test(`local ${name} parses collaboration flags in help mode`, t => {
    const cli = findCli(name);
    if (!cli) return t.skip(name + " unavailable");
    const dir = temporary(t);
    const mcp = path.join(source, "collab-mcp.ts");
    const bootstrap = path.join(dir, "bootstrap.json");
    const config = path.join(dir, "mcp config.json");
    fs.writeFileSync(config, JSON.stringify({ mcpServers: {
      harnesses_collab: { command: process.execPath, args: [mcp, bootstrap], timeout: 300000 },
    } }));
    const args = {
      codex: ["exec", ...buildCodexCollabArgs(process.execPath, mcp, bootstrap)],
      claude: buildClaudeArgs({ model: "sonnet", sandbox: "read-only", collabMcpConfigPath: config,
        collabAllowedTools: COLLAB_CLAUDE_MCP_TOOLS }),
      pi: buildPiArgs({ model: "default", effort: null, sandbox: "read-only", collabExtensionPath: path.join(source, "collab-pi-ext.ts") }),
    }[name]!;
    const variants = [args];
    if (name === "pi") {
      for (const sandbox of ["danger-full-access", "read-only"] as const) {
        for (const selection of ["+grep", "-bash"]) {
          variants.push(buildPiArgs({
            model: "default", effort: null, sandbox, extraArgs: ["-t", selection],
            collabExtensionPath: path.join(source, "collab-pi-ext.ts"),
          }));
        }
      }
    }
    for (const flags of variants) {
      const run: SpawnSyncReturns<string> = spawnSync(cli[0]!, [...cli.slice(1), ...flags, "--help"], {
        env: { ...process.env, PI_CODING_AGENT_DIR: dir, CLAUDE_CONFIG_DIR: dir },
        cwd: dir, encoding: "utf8", timeout: 20000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      assert.ifError(run.error);
      assert.equal(run.status, 0, flags.join(" ") + "\n" + run.stderr);
      assert.match(run.stdout + run.stderr, /usage|options/i);
      assert.doesNotMatch(run.stderr, /unknown option|unrecognized|unexpected argument/i);
    }
  });
}
