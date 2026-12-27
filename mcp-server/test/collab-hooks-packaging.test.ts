import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  canonicalizeArgs, COLLAB_GRANT_NONCE_KEY, COLLAB_GRANT_TOOLS, consumeCollabGrant,
  hashCanonicalArgs, resolveCollabGrantsDir,
} from "../src/collab-grants.ts";
import { handlePreToolUse } from "../src/hook-cli.ts";
import { consumePlanGrant, resolvePlanGrantsDir } from "../src/plan-grants.ts";
import { defaultUserConfig } from "../src/user-config.ts";
import { localTypescriptResolution } from "../build-options.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const server = "harnesses-orchestrator_run";
const conversationId = "worker-id";
type Fields = Record<string, unknown>;

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const env = {
    PLUGIN_DATA: data, HARNESSES_DATA_DIR: data, HARNESS_ORCHESTRATOR_DATA_DIR: data,
    AGY_PLUGIN_DIR: path.join(root, "installed 插件"), CODEX_CLI_PATH: process.execPath,
  };
  const cwd = path.join(root, "repo");
  const artifactDirectoryPath = path.join(root, "brain", conversationId);
  for (const dir of [data, cwd, artifactDirectoryPath]) fs.mkdirSync(dir, { recursive: true });
  const input = { cwd, workspacePaths: [cwd], artifactDirectoryPath, conversationId };
  return { root, env, input };
}

function put(file: string, content = "fixture") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function workerFixture(t: TestContext) {
  const { root, input, env } = fixture(t);
  const config = defaultUserConfig(env);
  config.policy.agyOrchestratorMode = "external-executor";
  config.harnesses.codex!.enabled = true;
  put(path.join(env.PLUGIN_DATA, "config.json"), JSON.stringify(config));
  put(path.join(root, "brain", "leader", ".system_generated", "swarm", "members.json"), JSON.stringify({
    title: "Review", members: {
      leader: { conversation_id: "leader", role: "coordinator", killed: false },
      reviewer: { conversation_id: conversationId, role: "worker", killed: false },
    },
  }));
  put(path.join(input.artifactDirectoryPath, ".system_generated", "messages", "assignment.json"), JSON.stringify({
    recipient: conversationId, sender: "leader",
    content: "You have just started. Your assignment (recorded on the board as #1 for @reviewer):",
    sourceMetadata: { tool: { toolCall: { name: "swarm" } } },
  }));
  return { input, env };
}

test("PreToolUse routes all collaboration tools and both lazy wrappers", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repo, "plugin/hooks.json"), "utf8"));
  const [rule] = hooks["harnesses-orchestrator"].PreToolUse;
  assert.match(rule.hooks[0].command, /hook\.mjs pre-tool-use$/);
  const matcher = new RegExp(rule.matcher);
  assert.equal(COLLAB_GRANT_TOOLS.length, 12);
  for (const tool of COLLAB_GRANT_TOOLS) {
    assert.match(tool, matcher);
    assert.match("mcp_" + server + "_" + tool, matcher);
  }
  for (const name of ["call_mcp_tool", "CallMcpTool", "edit_file", "write_file", "write_to_file",
    "replace_file_content", "multi_replace_file_content"]) assert.match(name, matcher);
  assert.doesNotMatch("OtherTool", matcher);
});

test("plain initial dispatches strip spoofed grants without creating tickets", t => {
  const { input, env } = workerFixture(t);
  const dir = resolveCollabGrantsDir(env);
  for (const [name, fields] of [
    ["StartTask", { prompt: "one" }], ["RunTask", { prompt: "two", collab: false }],
    ["StartBatch", { tasks: [{ prompt: "three" }] }],
  ] as const) {
    const args = { ...fields, _collab_grant: "spoof" };
    const direct = handlePreToolUse({ ...input, toolCall: { name, args } }, env);
    assert.equal(direct.overwrite?._collab_grant, null);
    assert.equal(direct.overwrite?.conversation_id, conversationId);
    assert.equal(direct.overwrite?.workdir, input.cwd);
    const lazy = handlePreToolUse({ ...input, toolCall: { name: "CallMcpTool", args: {
      ServerName: server, ToolName: name, Arguments: args,
    } } }, env);
    assert.ok(!Object.hasOwn(lazy.overwrite!.Arguments as Fields, COLLAB_GRANT_NONCE_KEY));
    const conflict = handlePreToolUse({ ...input, toolCall: { name, args: { ...args, conversation_id: "other" } } }, env);
    assert.equal(conflict.decision, "deny");
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  }
});

for (const tool of COLLAB_GRANT_TOOLS) {
  test(tool + " binds one grant to the final arguments across direct, prefixed and lazy calls", t => {
    const { input, env } = workerFixture(t);
    const plan_file = path.join(input.artifactDirectoryPath, "plan.md");
    put(plan_file);
    const initial = tool === "StartTask" || tool === "RunTask" || tool === "StartBatch";
    const payload = { ...(initial ? { collab: true } : {}), plan_file, tasks: [{ prompt: "review" }] };
    const dir = resolveCollabGrantsDir(env);
    for (const name of [tool, "mcp_" + server + "_" + tool, "call_mcp_tool", "CallMcpTool"]) {
      const lazy = name === "call_mcp_tool" || name === "CallMcpTool";
      const call = (original: Fields) => {
        const args = lazy ? { ServerName: server, ToolName: tool, Arguments: original } : original;
        return handlePreToolUse({ ...input, toolCall: { name, args } }, env);
      };
      for (const owner of [" other ", false, 0, {}, []]) {
        assert.deepEqual(call({ ...payload, conversation_id: owner }), {
          decision: "deny",
          reason: typeof owner === "string"
            ? "Conflicting conversation_id: caller attempted to target a different conversation than the active Antigravity session."
            : "Invalid conversation_id parameter.",
        });
      }
      for (const folder of [dir, resolvePlanGrantsDir(env)]) {
        if (fs.existsSync(folder)) assert.deepEqual(fs.readdirSync(folder), []);
      }
      const spoof = "a".repeat(32);
      const original = { ...payload, [COLLAB_GRANT_NONCE_KEY]: spoof };
      const result = call(original);
      assert.equal(result.decision, "allow");
      const overwrite = result.overwrite as Fields;
      const args = lazy ? overwrite.Arguments as Fields : { ...original, ...overwrite };
      const nonce = args[COLLAB_GRANT_NONCE_KEY];
      assert.equal(typeof nonce, "string");
      assert.notEqual(nonce, spoof);
      assert.equal(original[COLLAB_GRANT_NONCE_KEY], spoof);
      const patches = {
        conversation_id: conversationId, [COLLAB_GRANT_NONCE_KEY]: nonce,
        ...(initial ? { workdir: input.cwd, conversation_title: "Review · @reviewer" } : {}),
      };
      assert.deepEqual(overwrite, lazy ? { Arguments: { ...payload, ...patches } } : patches);
      assert.equal(canonicalizeArgs(args), canonicalizeArgs({ ...payload, ...patches }));
      const files = fs.readdirSync(dir);
      assert.equal(files.length, 1);
      const grant = JSON.parse(fs.readFileSync(path.join(dir, files[0]!), "utf8"));
      assert.equal(grant.argsHash, hashCanonicalArgs(args));
      const request = { nonce, conversationId, tool, args, env };
      assert.equal(consumeCollabGrant({ ...request, args: { ...args, tasks: [{ prompt: "changed" }] } }), false);
      assert.equal(consumeCollabGrant(request), true);
      assert.equal(consumeCollabGrant(request), false);
      if (initial) {
        assert.equal(consumePlanGrant({ target: fs.realpathSync(plan_file), conversationId, tool, env }), true);
      } else {
        assert.equal(fs.existsSync(resolvePlanGrantsDir(env)), false);
      }
    }
  });
}

test("blank owners are patched, explicit dispatch fields survive and malformed lazy calls are ignored", t => {
  const { input, env } = workerFixture(t);
  const call = (Arguments: unknown, ServerName = server) => handlePreToolUse({
    ...input, toolCall: { name: "call_mcp_tool", args: { ServerName, ToolName: "StartTask", Arguments } },
  }, env);
  for (const invalid of [[], "bad", 1, new Date()]) assert.deepEqual(call(invalid), {});
  assert.deepEqual(call({}, "unrelated"), {});
  assert.equal(fs.existsSync(resolveCollabGrantsDir(env)), false);
  for (const owner of [null, " ", conversationId]) {
    const original = { collab: true, conversation_id: owner, workdir: "chosen", conversation_title: "Mine" };
    const args = (call(original).overwrite as Fields).Arguments as Fields;
    const nonce = args[COLLAB_GRANT_NONCE_KEY];
    assert.deepEqual(args, { ...original, conversation_id: conversationId, [COLLAB_GRANT_NONCE_KEY]: nonce });
    assert.ok(consumeCollabGrant({ nonce, conversationId, tool: "StartTask", args, env }));
  }
});

test("unavailable storage and invalid sessions clear spoofed nonces even without other patches", t => {
  const { input, env } = fixture(t);
  put(resolveCollabGrantsDir(env));
  for (const id of [conversationId, "../bad", ""]) {
    const original = { conversation_id: id, _collab_grant: "spoof", action: "list" };
    const direct = handlePreToolUse({ ...input, conversationId: id, toolCall: { name: "CollabBus", args: original } }, env);
    assert.deepEqual(direct, { decision: "allow", overwrite: { _collab_grant: null } });
    const args = { ServerName: server, ToolName: "CollabBus", Arguments: original };
    const lazy = handlePreToolUse({ ...input, conversationId: id, toolCall: { name: "CallMcpTool", args } }, env);
    assert.deepEqual(lazy, { decision: "allow", overwrite: { Arguments: { conversation_id: id, action: "list" } } });
    const plain = handlePreToolUse({ ...input, conversationId: id, toolCall: { name: "CheckTasks", args: {} } }, env);
    assert.deepEqual(plain, id === conversationId ? { decision: "allow", overwrite: { conversation_id: id } } : {});
  }
});

test("External Executor blocks workspace writes except for verified swarm workers", t => {
  const { input, env } = workerFixture(t);
  const toolCall = { name: "write_file", args: { Path: "backend/service.ts" } };
  assert.deepEqual(handlePreToolUse({ ...input, toolCall }, env), {});
  const denied = handlePreToolUse({ ...input, conversationId: "other", toolCall }, env);
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason!, /External Executor/);
});

test("collaboration bundles are self-contained and ship in both plugin distributions", async t => {
  const { root, env } = fixture(t);
  const build = path.join(repo, "mcp-server/build.mjs");
  execFileSync(process.execPath, ["--check", build]);
  const source = fs.readFileSync(build, "utf8");
  assert.match(source, /metafile: collaboration/);
  assert.match(source, /dependency\.external && !dependency\.path\.startsWith\('node:'\)/);
  assert.match(source, /fs\.copyFileSync\(output, path\.join\(repoPluginBinDir, filename\)\)/);
  assert.match(source, /banner: filename === 'collab-pi-ext\.mjs' \? \{\} : \{ js: '#!\/usr\/bin\/env node' \}/);

  const dist = path.join(root, "mcp-server/dist");
  const childEnv = { ...process.env, ...env, HARNESS_COLLAB_BOOTSTRAP: "" };
  const scripts = ["install", "package"].map(mode => {
    const file = "scripts/" + mode + "-plugin.mjs";
    put(path.join(root, file), fs.readFileSync(path.join(repo, file), "utf8"));
    return path.join(root, file);
  });
  const run = (script: string) => execFileSync(process.execPath, [script], {
    cwd: root, env: childEnv, stdio: "pipe", timeout: 90000,
  });
  for (const file of ["LICENSE", "plugin/README.md", "plugin/rules/AGENTS.md", "plugin/assets/logo.svg",
    "plugin/assets/logo-color.svg", "plugin/skills/test/SKILL.md", "web/dist/monitor.html", "web/dist/worker-card.html"]) {
    put(path.join(root, file));
  }
  for (const file of ["plugin.json", "mcp_config.json", "hooks.json"]) put(path.join(root, "plugin", file), "{}");
  for (const name of ["server", "wait", "hook"]) put(path.join(dist, name + ".mjs"));

  const require = createRequire(import.meta.url);
  const esbuild = require(require.resolve("esbuild", { paths: [import.meta.dirname, path.join(repo, "web")] }));
  const entries = ["collab-mcp", "collab-pi-ext"];
  for (const entry of entries) {
    const filename = entry + ".mjs";
    assert.ok(source.includes("[path.join(__dirname, 'src', '" + entry + ".ts'), path.join(outDir, '" + filename + "')]"));
    for (const script of scripts) {
      assert.throws(() => run(script), error => {
        assert.match(String(error), /Missing build artifact:/);
        assert.ok(String(error).includes(filename));
        return true;
      });
    }
    const outfile = path.join(dist, filename);
    const result = await esbuild.build({
      entryPoints: [path.join(repo, "mcp-server/src", entry + ".ts")], outfile,
      bundle: true, platform: "node", format: "esm", target: ["node20"], packages: "external",
      banner: entry === "collab-mcp" ? { js: "#!/usr/bin/env node" } : {},
      legalComments: "none", metafile: true,
      ...localTypescriptResolution,
    });
    const outputs = Object.keys(result.metafile.outputs);
    assert.equal(outputs.length, 1);
    const output = result.metafile.outputs[outputs[0]!];
    for (const dependency of output.imports) assert.match(dependency.path, /^node:/);
    assert.equal(fs.readFileSync(outfile, "utf8").startsWith("#!/usr/bin/env node"), entry === "collab-mcp");
  }

  for (const script of scripts) run(script);
  const stage = path.join(root, "dist/harnesses-orchestrator");
  const zip = fs.readFileSync(path.join(root, "dist/harnesses-orchestrator-v0.0.0.zip"));
  for (const entry of entries) {
    const filename = entry + ".mjs";
    const expected = fs.readFileSync(path.join(dist, filename));
    for (const dir of [env.AGY_PLUGIN_DIR, path.join(root, "plugin"), stage]) {
      assert.deepEqual(fs.readFileSync(path.join(dir, "bin", filename)), expected);
    }
    assert.ok(zip.includes("bin/" + filename) || zip.includes("bin\\" + filename));
  }
  const bin = path.join(env.AGY_PLUGIN_DIR, "bin");
  const startup = spawnSync(process.execPath, [path.join(bin, "collab-mcp.mjs")], {
    env: childEnv, cwd: root, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(startup.error);
  assert.equal(startup.status, 1);
  assert.equal(startup.stderr.trim(), "Collaboration MCP startup failed");
  const extension = await import(pathToFileURL(path.join(bin, "collab-pi-ext.mjs")).href);
  assert.equal(typeof extension.default, "function");
});

test("trusted conversation environment skips redundant grant files", t => {
  const { input, env } = workerFixture(t);
  for (const key of ["AGY_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID"]) {
    const toolCall = { name: "StartTask", args: { prompt: "check", collab: true } };
    const result = handlePreToolUse({ ...input, toolCall }, { ...env, [key]: " " + conversationId + " " });
    assert.equal(result.overwrite?.conversation_id, conversationId);
    assert.equal(result.overwrite?._collab_grant, undefined);
    const dir = resolveCollabGrantsDir(env);
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  }
});

test("v1.1 bundles qualify all worker transports and annotate five MCP tools", async t => {
  const { root } = fixture(t);
  const require = createRequire(import.meta.url);
  const esbuild = require(require.resolve("esbuild", { paths: [import.meta.dirname, path.join(repo, "web")] }));
  const src = path.join(repo, "mcp-server/src");
  await esbuild.build({
    ...localTypescriptResolution,
    entryPoints: { server: path.join(src, "exec.ts"), "collab-mcp": path.join(src, "collab-mcp.ts") },
    outdir: root, outExtension: { ".js": ".mjs" }, platform: "node", format: "esm",
    target: ["node20"], bundle: true, packages: "external",
  });
  const { qualifyCollabHarness } = await import(pathToFileURL(path.join(root, "server.mjs")).href);
  for (const backend of ["gemini", "dsh", "acp", "qwen", "cursor", "droid"]) {
    assert.equal(qualifyCollabHarness(backend, undefined, { transport: "acp" }), backend);
  }
  assert.throws(() => qualifyCollabHarness("custom"), /does not support/);
  for (const dir of [root, path.join(repo, "plugin/bin")]) {
    const helper = path.join(dir, "collab-mcp.mjs");
    if (!fs.existsSync(helper)) continue;
    const { collabMcpTools } = await import(pathToFileURL(helper).href);
    assert.equal(collabMcpTools.length, 5);
    for (const tool of collabMcpTools) assert.equal(tool.annotations.readOnlyHint, true);
    const bundle = fs.readFileSync(path.join(dir, "server.mjs"), "utf8");
    assert.match(bundle, /function qualifyCollabHarness\(/);
    assert.match(bundle, /collaboration requires ACP transport/);
  }
});

test("ANTIGRAVITY_CONVERSATION_ID takes precedence over the shorter AGY alias", t => {
  const { input, env } = workerFixture(t);
  const toolCall = { name: "StartTask", args: { prompt: "check", collab: true } };
  const result = handlePreToolUse({ ...input, toolCall }, {
    ...env, ANTIGRAVITY_CONVERSATION_ID: "other", AGY_CONVERSATION_ID: conversationId,
  });
  assert.equal(typeof result.overwrite?._collab_grant, "string");
});
