import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCollabAllowedToolsSet, canonicalCollabToolName, COLLAB_CLAUDE_MCP_TOOLS, COLLAB_MCP_SERVER_NAME,
  COLLAB_TOOL_NAMES, isAllowedCollabToolName,
} from "../src/collab.ts";
import { collabMcpTools } from "../src/collab-mcp.ts";
import { resolveCollabNodeExecutable } from "../src/exec.ts";
import { AcpSessionDriver, AcpToolCallMetadata, chooseAcpPermissionOption, isMismatchedAcpSession } from "../src/backends/acp.ts";
import { buildAmpArgs, buildAmpCollabMcpConfigJson } from "../src/backends/amp.ts";
import { buildCopilotArgs, buildCopilotCollabMcpConfig } from "../src/backends/copilot.ts";
import { buildDshOverlayYaml } from "../src/backends/dsh.ts";
import { buildMergedGeminiSystemSettings, defaultGeminiSystemSettingsPath } from "../src/backends/gemini.ts";
import { buildGooseArgs, buildGooseCollabExtensionArg, formatGooseShlexToken } from "../src/backends/goose.ts";
import { buildKimiArgs, buildKimiCollabMcpConfig } from "../src/backends/kimi.ts";
import { buildMergedOpencodeConfigContent } from "../src/backends/opencode.ts";
import { buildMergedQwenSystemSettings, defaultQwenSystemSettingsPath } from "../src/backends/qwen.ts";
import { probeBidirectionalCapability } from "../src/bidirectional/capabilities.ts";
import { AcpPersistentSession } from "../src/bidirectional/acp-persistent.ts";
import type { BidirectionalJobTarget } from "../src/bidirectional/contracts.ts";
import { runBidirectionalTurn } from "../src/bidirectional/pool.ts";
import { evaluateCanUseToolDecision } from "../src/bidirectional/stream-json.ts";
import type { PreparedRun } from "../src/types.ts";

const command = String.raw`C:\Program Files\node.exe`;
const script = String.raw`C:\User's Files\collab.mjs`;
const bootstrap = String.raw`D:\temp files\bootstrap.json`;
const tokens = [command, script, bootstrap] as const;
const server = { command, args: [script, bootstrap] };
const mcpServers = [{ name: "harnesses_collab", ...server, env: [] }];
const tools = buildCollabAllowedToolsSet();
const bare = "collab_list_peers";
const qualified = "mcp__harnesses_collab__collab_list_peers";
const cwd = process.cwd();

test("only exact case-sensitive MCP identifiers qualify, with optional bare names", () => {
  assert.equal(COLLAB_MCP_SERVER_NAME, "harnesses_collab");
  assert.equal(tools.size, 50);
  assert.deepEqual(COLLAB_CLAUDE_MCP_TOOLS, COLLAB_TOOL_NAMES.map(t => "mcp__harnesses_collab__" + t));
  for (const tool of COLLAB_TOOL_NAMES) {
    for (const prefix of ["mcp__harnesses_collab__", "harnesses_collab__", "harnesses_collab_",
      "harnesses_collab:", "harnesses_collab/", "harnesses_collab.", "harnesses_collab-",
      "mcp:harnesses_collab:", "mcp/harnesses_collab/", ""]) {
      const name = prefix + tool;
      assert.ok(isAllowedCollabToolName(" " + name + " ", tools));
      assert.equal(isAllowedCollabToolName(name, tools, { allowBare: false }), Boolean(prefix));
    }
  }
  for (const name of [bare.toUpperCase(), "bash " + qualified, qualified + "!", "other/" + bare]) {
    assert.equal(isAllowedCollabToolName(name), false);
  }
  assert.equal(isAllowedCollabToolName(qualified, new Set()), false);
});

test("MCP annotations distinguish mailbox effects from idempotent queries", () => {
  assert.deepEqual(collabMcpTools.map(t => t.name), [...COLLAB_TOOL_NAMES]);
  for (const tool of collabMcpTools) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true, destructiveHint: false, openWorldHint: false,
      idempotentHint: ["collab_list_peers", "collab_inspect_peer"].includes(tool.name),
    });
  }
});

test("DSH inserts an eager local client and quotes YAML scalars", () => {
  assert.equal(buildDshOverlayYaml({ env: {} }), "[]\n");
  const overlay = buildDshOverlayYaml({ env: {}, collabMcp: server });
  assert.equal(overlay, `- insert:
    - id: harnesses-collab-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: harnesses_collab
        transport: stdio
        command: ${JSON.stringify(command)}
        args:
          - ${JSON.stringify(script)}
          - ${JSON.stringify(bootstrap)}
        failOnStartupError: true
        toolLoading: eager
        toolCallTimeoutMs: 300000
`);
});

const base = { model: "default" };
test("Copilot appends an @file with local MCP tools", () => {
  assert.deepEqual(buildCopilotCollabMcpConfig(...tokens), {
    mcpServers: { harnesses_collab: { ...server, type: "local", tools: ["*"] } },
  });
  assert.deepEqual(buildCopilotArgs({ ...base, collabMcpConfigPath: bootstrap }),
    [...buildCopilotArgs(base), "--additional-mcp-config", "@" + bootstrap]);
});

test("Goose quotes each shlex token including apostrophes and Windows separators", () => {
  const extension = buildGooseCollabExtensionArg(...tokens);
  assert.equal(formatGooseShlexToken(""), "''");
  assert.equal(extension, String.raw`'C:\Program Files\node.exe' 'C:\User'\''s Files\collab.mjs' 'D:\temp files\bootstrap.json'`);
  assert.deepEqual(buildGooseArgs({ ...base, collabExtension: extension }),
    [...buildGooseArgs(base), "--with-extension", extension]);
});

test("Kimi appends the MCP config file", () => {
  assert.deepEqual(buildKimiCollabMcpConfig(...tokens), { mcpServers: { harnesses_collab: server } });
  assert.deepEqual(buildKimiArgs({ ...base, collabMcpConfigPath: bootstrap }),
    [...buildKimiArgs(base), "--mcp-config-file", bootstrap]);
});

test("Amp prepends a flat server map before execute and threads continue", () => {
  const json = buildAmpCollabMcpConfigJson(...tokens);
  assert.deepEqual(JSON.parse(json), { harnesses_collab: server });
  for (const resume of [true, false]) {
    const options = { ...base, resume, sessionId: "thread" };
    const args = buildAmpArgs({ ...options, collabMcpConfigJson: json });
    assert.deepEqual(args, ["--mcp-config", json, ...buildAmpArgs(options)]);
    assert.equal(args[2], resume ? "threads" : "--execute");
  }
});

test("OpenCode merges flat local servers and fails closed on invalid content", () => {
  const local = { type: "local", command: tokens, enabled: true, timeout: 300000 };
  for (const content of [undefined, "  ", "{}"]) {
    assert.deepEqual(JSON.parse(buildMergedOpencodeConfigContent(content, ...tokens)),
      { mcp: { harnesses_collab: local } });
  }
  const existing = { model: "keep", mcp: { other: { enabled: false } } };
  assert.deepEqual(JSON.parse(buildMergedOpencodeConfigContent(JSON.stringify(existing), ...tokens)),
    { model: "keep", mcp: { ...existing.mcp, harnesses_collab: local } });
  for (const bad of ["null", "[]", "false", "{", "{,}", '{"a":[,]}']) {
    assert.throws(() => buildMergedOpencodeConfigContent(bad, ...tokens), /OPENCODE_CONFIG_CONTENT/);
  }
});

for (const [key, dir, mac, defaults, merge] of [
  ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "gemini-cli", "GeminiCli", defaultGeminiSystemSettingsPath, buildMergedGeminiSystemSettings],
  ["QWEN_CODE_SYSTEM_SETTINGS_PATH", "qwen-code", "QwenCode", defaultQwenSystemSettingsPath, buildMergedQwenSystemSettings],
] as const) {
  test(key + " resolves platform defaults and preserves policy and file contents", t => {
    assert.equal(defaults({}, "win32"), "C:\\ProgramData\\" + dir + "\\settings.json");
    assert.equal(defaults({}, "darwin"), "/Library/Application Support/" + mac + "/settings.json");
    assert.equal(defaults({}, "linux"), "/etc/" + dir + "/settings.json");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "collab-settings-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "settings.json");
    const env = Object.freeze({ [key]: file });
    const entry = { ...server, timeout: 300000, trust: true };
    assert.deepEqual(merge(env, ...tokens), { mcpServers: { harnesses_collab: entry } });
    assert.equal(fs.existsSync(file), false);
    for (const allowed of [undefined, ["corp"], ["corp", "harnesses_collab"]]) {
      const original = JSON.stringify({ policy: true, mcpServers: { corp: {} }, mcp: { allowed, extra: 1 } });
      fs.writeFileSync(file, original);
      assert.deepEqual(merge(env, ...tokens), {
        policy: true, mcpServers: { corp: {}, harnesses_collab: entry },
        mcp: allowed ? { allowed: ["corp", "harnesses_collab"], extra: 1 } : { extra: 1 },
      });
      assert.equal(fs.readFileSync(file, "utf8"), original);
    }
    fs.writeFileSync(file, '{/* policy */ "url":"https://x/*ok*/", // test\n"flag":true}');
    assert.equal(merge(env, ...tokens).url, "https://x/*ok*/");
    for (const bad of ["{", "null", "[]", "42", '{"a":1,}']) {
      fs.writeFileSync(file, bad);
      assert.throws(() => merge(env, ...tokens), /JSON/);
    }
  });
}

const options = [
  { kind: "allow_always", optionId: "always" },
  { kind: "allow_once", optionId: "once" },
  { kind: "reject_once", optionId: "no" },
];
const once = { outcome: "selected", optionId: "once" };
const denied = { outcome: "selected", optionId: "no" };

test("ACP grants only one-time permissions for exact safe metadata with a binding", () => {
  for (const toolCall of [
    { name: bare }, { toolName: qualified, kind: "read" }, { title: " " + bare, kind: "other" },
    { _meta: { toolName: qualified }, kind: "MCP" }, { _meta: { claudeCode: { toolName: bare } } },
  ]) {
    assert.deepEqual(chooseAcpPermissionOption({ toolCall, options }, "read-only", tools), once);
  }
  const toolCall = { title: qualified };
  assert.deepEqual(chooseAcpPermissionOption({ toolCall, options }, "read-only", cwd), denied);
  for (const sandbox of ["read-only", "workspace-write", "danger-full-access"] as const) {
    assert.deepEqual(chooseAcpPermissionOption({ toolCall, options }, sandbox, cwd, tools), once);
    assert.deepEqual(chooseAcpPermissionOption({
      toolCall, options: [...options.filter(o => o.kind !== "allow_once"), "allow"],
    }, sandbox, tools), denied);
  }
});

test("ACP rejects spoofed titles, unsafe kinds, paths and command/write inputs", () => {
  for (const toolCall of [
    { title: "bash " + bare }, { title: qualified + " extra" }, { name: "edit/" + bare },
    { name: bare, locations: [{ path: "a" }] },
    ...["execute", "EDIT", "delete", "move", "fetch", "custom"].map(kind => ({ kind, title: qualified })),
    ...["command", "cmd", "script", "file_path", "filepath", "patch", "diff", "content"].map(
      key => ({ title: bare, rawInput: { [key]: "" } }),
    ),
  ]) {
    assert.deepEqual(chooseAcpPermissionOption({ toolCall, options }, "read-only", tools), denied);
  }
});

test("ACP metadata evicts oldest entries, ignores empty overrides and clears between turns", () => {
  const cache = new AcpToolCallMetadata();
  const params = { toolCall: { toolCallId: "0", title: "", rawInput: {} } };
  cache.remember({ sessionUpdate: "tool_call", toolCallId: "0", title: bare, rawInput: { cmd: "x" } });
  assert.deepEqual(cache.resolveForCollab(params, tools).toolCall, { toolCallId: "0", title: bare, rawInput: { cmd: "x" } });
  assert.equal(params.toolCall.title, "");
  for (let i = 1; i <= 512; i++) {
    cache.remember({ sessionUpdate: "tool_call", toolCallId: String(i), name: bare });
  }
  assert.equal(cache.resolveForCollab(params, tools), params);
  const latest = { toolCall: { toolCallId: "512" } };
  assert.notEqual(cache.resolveForCollab(latest, tools), latest);
  cache.clear();
  assert.equal(cache.resolveForCollab(latest, tools), latest);
});

function makeJob(): BidirectionalJobTarget {
  return {
    job_id: "job", status: "running", cancelled: false, cancelSignal: new AbortController().signal,
    session_id: null, final_output: null, error: null,
    addEvent() {}, updateActivity() {}, setChild() {}, setSessionId(id) { this.session_id = id; },
  };
}

const prep: PreparedRun = {
  backend: "acp", harness_id: "acp", cwd, workdir: cwd, worktree: null, model: "default",
  prompt: "hello", label: null, reasoning_effort: null, sandbox: "read-only",
  resumeSessionId: null, createCommand: () => [],
};

// Exercise a real stdio round trip, including DSH's ID-only permission request.
const acpAgent = `
  const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  let setup, promptId;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { method, id, result, params } = JSON.parse(line);
    if (method === "initialize") send({ id, result: { agentCapabilities: { loadSession: true } } });
    if (method === "session/new" || method === "session/load") {
      setup = { method, params };
      send({ id, result: { sessionId: "session" } });
    }
    if (method === "session/prompt") {
      promptId = id;
      const toolCall = { toolCallId: "42" };
      send({ method: "session/update", params: { update: {
        ...toolCall, sessionUpdate: "tool_call", title: "collab_list_peers", kind: "other",
      } } });
      send({ method: "session/request_permission", id: 99, params: { toolCall, options: ${JSON.stringify(options)} } });
    }
    if (id === 99 && result) {
      send({ method: "session/update", params: { update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ setup, result }) },
      } } });
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
  });
`;
const acpCommand = [process.execPath, "-e", acpAgent];

for (const resumeSessionId of [null, "session"]) {
  const method = resumeSessionId ? "session/load" : "session/new";
  const setup = { method, params: { cwd, mcpServers, ...(resumeSessionId && { sessionId: resumeSessionId }) } };
  test("AcpSessionDriver " + method + " recovers partial metadata before permission", () => {
    const sent: Record<string, unknown>[] = [];
    const driver = new AcpSessionDriver({
      sink: makeJob(), cwd, prompt: "hello", sandbox: "read-only", resumeSessionId,
      mcpServers, allowedCollabTools: tools, sendMessage: msg => sent.push(msg), onDone() {},
    });
    driver.start();
    driver.feedMessage({ id: 1, result: { agentCapabilities: { loadSession: true } } });
    assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id: 2, ...setup });
    driver.feedMessage({ id: 2, result: { sessionId: "session" } });
    const toolCall = { toolCallId: "id" };
    for (const update of [
      { sessionUpdate: "tool_call", kind: "other", ...toolCall },
      { sessionUpdate: "tool_call_update", name: qualified, ...toolCall },
    ]) driver.feedMessage({ method: "session/update", params: { update } });
    const permission = { id: 99, method: "session/request_permission" };
    driver.feedMessage({ ...permission, params: { toolCall, options } });
    assert.deepEqual(sent.at(-1)?.result, { outcome: once });
    driver.feedMessage({ ...permission, params: { toolCall: { ...toolCall, kind: "execute" }, options } });
    assert.deepEqual(sent.at(-1)?.result, { outcome: denied });
    for (const sessionId of ["foreign", 42, {}]) {
      driver.feedMessage({ ...permission, params: { sessionId, toolCall: { name: bare, kind: "read" }, options } });
      assert.deepEqual(sent.at(-1)?.result, { outcome: denied });
    }
    driver.feedMessage({ id: 4, result: { stopReason: "end_turn" } });
  });

  test("AcpPersistentSession " + method + " injects stdio, resolves ID and prevents reuse", async t => {
    const session = new AcpPersistentSession({
      command: acpCommand, cwd, env: process.env, mcpServers, allowedCollabTools: tools,
    });
    t.after(() => session.close());
    const result = await session.runTurn(makeJob(), { ...prep, resumeSessionId });
    assert.equal(result.error, null);
    assert.deepEqual(JSON.parse(result.finalOutput!), { setup, result: { outcome: once } });
    assert.equal(session.canReuseFor(prep), false);
  });
}

test("ordinary ACP session has no MCP tools and refuses a subsequent collab run", async t => {
  const session = new AcpPersistentSession({ command: acpCommand, cwd, env: process.env });
  t.after(() => session.close());
  const result = await session.runTurn(makeJob(), prep);
  assert.deepEqual(JSON.parse(result.finalOutput!), {
    setup: { method: "session/new", params: { cwd, mcpServers: [] } }, result: { outcome: denied },
  });
  assert.equal(session.canReuseFor(prep), true);
  assert.equal(session.canReuseFor({ ...prep, collab: {
    groupId: "g", peerHandle: "p", acquireAttemptBinding: async () => { throw new Error("unused"); },
  } }), false);
});

test("stream-json checks shell keys on bare names and requires an active allowlist", () => {
  for (const key of ["cmd", "command", "script"]) {
    const input = { [key]: "echo" };
    assert.equal(evaluateCanUseToolDecision("read-only", cwd, bare, input, tools).behavior, "deny");
    assert.deepEqual(evaluateCanUseToolDecision("read-only", cwd, qualified, input, tools),
      { behavior: "allow", updatedInput: input });
  }
  assert.equal(evaluateCanUseToolDecision("read-only", cwd, bare, {}).behavior, "deny");
});

const streamAgent = `
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const msg = JSON.parse(line);
    if (msg.type === "user") console.log(JSON.stringify({
      type: "control_request", request_id: "1",
      request: { subtype: "can_use_tool", tool_name: "collab_read_mailbox", input: {} },
    }));
    if (msg.type === "control_response") console.log(JSON.stringify({
      type: "result", subtype: "success", result: msg.response.response.behavior,
    }));
  });
`;

for (const protocol of ["acp", "qwen-stream-json", "amp-stream-json", "claude-stream-json"] as const) {
  test("pool forwards attempt binding to " + protocol, { timeout: 15000 }, async () => {
    const result = await runBidirectionalTurn({
      job: makeJob(), prep, env: process.env,
      spec: { protocol, allowOneShotFallback: false,
        createCommand: () => protocol === "acp" ? acpCommand : [process.execPath, "-e", streamAgent] },
      collabBinding: {
        bindingId: "b", groupId: "g", peerHandle: "p", harness: "acp", bootstrapPath: bootstrap,
        acpMcpServers: mcpServers, allowedCollabTools: tools, cleanup() {},
      },
    });
    assert.equal(result.kind, "completed");
    assert.equal(result.outcome.error, null);
    if (protocol === "acp") {
      assert.deepEqual(JSON.parse(result.outcome.finalOutput!), {
        setup: { method: "session/new", params: { cwd, mcpServers } }, result: { outcome: once },
      });
    } else {
      assert.equal(result.outcome.finalOutput, "allow");
    }
  });
}

test("collab claims never fall through to read, edit or persistent grants", () => {
  for (const call of [
    { toolName: "other_server__write" }, { name: "foreign", toolName: qualified },
    { _meta: { toolName: bare, claudeCode: { toolName: "foreign" } } },
    { title: "harnesses_collab:fake" }, { rawInput: ["cmd"] }, { rawInput: { command: "run" } },
    { locations: [{ path: "local" }], kind: "edit" }, { kind: 1 },
  ]) {
    const toolCall = { title: qualified, kind: "read", ...call };
    assert.deepEqual(chooseAcpPermissionOption({ toolCall, options }, "workspace-write", tools), denied);
    assert.deepEqual(chooseAcpPermissionOption({ toolCall,
      options: [{ kind: "allow_always", optionId: "never-deny" }] }, "read-only", tools), { outcome: "cancelled" });
  }
});

test("ACP session and call boundaries preserve restrictions in either direction", () => {
  const cache = new AcpToolCallMetadata();
  const id = { toolCallId: "id" };
  const params = { sessionId: "a", toolCall: id, options };
  const start = { ...id, sessionUpdate: "tool_call", sessionId: "a" };
  const resolve = (call = {}) => cache.resolveForCollab({ ...params, toolCall: { ...id, ...call } }, tools, "a");
  cache.remember({ ...start, title: bare, sessionId: "b" }, "a");
  assert.deepEqual(resolve(), params);
  for (const unsafe of [{ kind: "execute" }, { locations: [{ path: "x" }] },
    { rawInput: { command: "x" } }, { toolName: "foreign" }, { _meta: { toolName: "foreign" } }]) {
    const safe = { title: bare, kind: "other", rawInput: { x: 1 }, toolName: bare, _meta: { toolName: bare } };
    cache.remember({ ...start, ...unsafe }, "a");
    cache.remember({ ...id, sessionUpdate: "tool_call_update", ...safe, locations: [] }, "a");
    assert.deepEqual(chooseAcpPermissionOption(resolve(safe), "workspace-write", tools), denied);
    cache.remember({ ...start, ...safe }, "a");
    assert.deepEqual(chooseAcpPermissionOption(resolve(unsafe), "workspace-write", tools), denied);
    assert.deepEqual(chooseAcpPermissionOption(resolve(), "read-only", tools), once);
    assert.equal(cache.resolveForCollab(params, tools, "b"), params);
  }
  cache.remember({ ...start, kind: "edit", locations: [{ path: "x" }] }, "a");
  const edit = { ...params, toolCall: { ...id, kind: "edit" } };
  assert.equal(cache.resolveForCollab(edit, tools, "a"), edit);
  assert.deepEqual(chooseAcpPermissionOption(edit, "workspace-write", tools), denied);
});

test("unreadable default system settings propagate EACCES", t => {
  const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
  t.mock.method(fs, "readFileSync", () => { throw error; });
  for (const merge of [buildMergedGeminiSystemSettings, buildMergedQwenSystemSettings]) {
    assert.throws(() => merge({}, ...tokens), error);
  }
});

test("OpenCode JSONC preserves strings and accepts trailing commas", () => {
  const content = '{// hi\n"list":["//x,}",/* ok */],}';
  assert.deepEqual(JSON.parse(buildMergedOpencodeConfigContent(content, ...tokens)).list, ["//x,}"]);
  assert.throws(() => buildMergedOpencodeConfigContent("{}/*", ...tokens), /JSON/);
});

test("relative PI_NODE_EXE is absolute before changing worker cwd", () => {
  const relative = path.relative(cwd, import.meta.filename);
  assert.equal(resolveCollabNodeExecutable({ PI_NODE_EXE: relative }), import.meta.filename);
});

test("Droid help advertises both stream-jsonrpc and ACP", () => {
  const echo = process.platform === "win32" ? ["cmd.exe", "/d", "/c", "echo"] : ["/bin/echo"];
  const capability = probeBidirectionalCapability({
    backend: "droid", command: [...echo, "exec", "--output-format", "stream-jsonrpc", "acp"],
  });
  assert.equal(capability?.protocol, "droid-jsonrpc");
  assert.deepEqual(capability?.alternateAcpArgs, ["exec", "--output-format", "acp"]);
});

test("both ACP drivers reject supplied blank, null, foreign or malformed session IDs but allow omission", async t => {
  const requests = ["   ", "", null, "foreign", 42, undefined, "current"].map((sessionId, index) => ({
    id: 100 + index, method: "session/request_permission",
    params: { ...(sessionId !== undefined && { sessionId }), toolCall: { name: bare, kind: "read" }, options },
  }));
  const expected = [denied, denied, denied, denied, denied, once, once];
  const sent: Record<string, unknown>[] = [];
  const driver = new AcpSessionDriver({
    sink: makeJob(), cwd, prompt: "hello", sandbox: "read-only", allowedCollabTools: tools,
    sendMessage: msg => sent.push(msg), onDone() {},
  });
  driver.start();
  driver.feedMessage({ id: 1, result: {} });
  driver.feedMessage({ id: 2, result: { sessionId: "current" } });
  for (const [i, request] of requests.entries()) {
    driver.feedMessage(request);
    assert.deepEqual(sent.at(-1)?.result, { outcome: expected[i] });
  }
  driver.feedMessage({ id: 4, result: { stopReason: "end_turn" } });

  const agent = `
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    const requests = ${JSON.stringify(requests)};
    const outcomes = [];
    let promptId;
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, id, result } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "session/new") send({ id, result: { sessionId: "current" } });
      if (method === "session/prompt") {
        promptId = id;
        requests.forEach(send);
      }
      if (result && id >= 100) {
        outcomes.push(result.outcome);
        if (outcomes.length === requests.length) {
          send({ method: "session/update", params: { update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(outcomes) },
          } } });
          send({ id: promptId, result: { stopReason: "end_turn" } });
        }
      }
    });
  `;
  const session = new AcpPersistentSession({
    command: [process.execPath, "-e", agent], cwd, env: process.env, allowedCollabTools: tools,
  });
  t.after(() => session.close());
  const result = await session.runTurn(makeJob(), prep);
  assert.equal(result.error, null);
  assert.deepEqual(JSON.parse(result.finalOutput!), expected);
});

test("ACP cancellation after setup never publishes the provisional session", async t => {
  const session = new AcpPersistentSession({ command: acpCommand, cwd, env: process.env });
  t.after(() => session.close());
  const job = makeJob();
  const controller = new AbortController();
  const activity: string[] = [];
  job.updateActivity = text => activity.push(text);
  job.cancelSignal = controller.signal;
  const setup = session["ensureSession"].bind(session);
  session["ensureSession"] = async (...args) => {
    await setup(...args);
    controller.abort();
  };
  const result = await session.runTurn(job, prep);
  assert.equal(result.turnAccepted, false);
  assert.equal(job.session_id, null);
  assert.deepEqual(activity, []);
});

test("ACP requires one canonical collab identity across every name and title delta", () => {
  for (const alias of tools) assert.ok(COLLAB_TOOL_NAMES.some(tool => canonicalCollabToolName(alias) === tool));
  assert.equal(canonicalCollabToolName(bare, new Set([qualified])), null);
  assert.equal(canonicalCollabToolName("foreign:" + bare), null);
  const choose = (toolCall: object) => chooseAcpPermissionOption({ options, toolCall }, "danger-full-access", tools);
  assert.deepEqual(choose({ name: bare, toolName: qualified, title: "harnesses_collab:" + bare }), once);
  const other = "collab_send_message";
  for (const conflict of [{ name: other }, { title: other }, { title: "Run shell command" },
    { _meta: { claudeCode: { toolName: other } } }]) {
    assert.deepEqual(choose({ toolName: qualified, ...conflict }), denied);
    const cache = new AcpToolCallMetadata();
    const toolCall = { toolCallId: "same", title: bare, name: bare };
    cache.remember({ sessionUpdate: "tool_call", ...toolCall, ...conflict });
    cache.remember({ sessionUpdate: "tool_call_update", ...toolCall });
    assert.deepEqual(choose(cache.resolveForCollab({ toolCall }, tools).toolCall as object), denied);
  }
});

test("ACP rejects malformed permission session IDs while session/new is pending", () => {
  const sent: Record<string, unknown>[] = [];
  const driver = new AcpSessionDriver({
    sink: makeJob(), cwd, prompt: "hello", sandbox: "read-only", allowedCollabTools: tools,
    sendMessage: msg => sent.push(msg), onDone() {},
  });
  driver.start();
  driver.feedMessage({ id: 1, result: {} });
  assert.equal(sent.at(-1)?.method, "session/new");
  for (const [i, sessionId] of [null, "   ", "", 42].entries()) {
    for (const expected of [null, undefined, ""]) {
      assert.equal(isMismatchedAcpSession(sessionId, expected), true);
      assert.equal(isMismatchedAcpSession(undefined, expected), false);
    }
    const id = 100 + i;
    driver.feedMessage({ id, method: "session/request_permission",
      params: { sessionId, toolCall: { name: bare, kind: "read" }, options } });
    assert.deepEqual(sent.at(-1), { jsonrpc: "2.0", id, result: { outcome: denied } });
  }
  driver.feedMessage({ id: 2, result: { sessionId: "current" } });
  driver.feedMessage({ id: 4, result: { stopReason: "end_turn" } });
});
