import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { handleSessionStart } from "../src/hook-cli.ts";
import {
  ConfigStore,
  DEFAULT_HARNESSES,
  DEFAULT_MODELS,
  atomicWriteFileSync,
  cloneUserConfig,
  defaultUserConfig,
  getEffectiveModelEfforts,
  getModelDefaultEffort,
  getModelUserGatedEfforts,
  loadUserConfig,
  parseUserConfigJson,
  saveUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type UserConfig,
} from "../src/user-config.ts";
import { getMaxWorkers, MAX_WORKERS_LIMIT } from "../src/config.ts";
import { Semaphore } from "../src/semaphore.ts";
import {
  OrchestratorServer,
  getWorktreeRoot,
  isWithinWorktreeRoot,
} from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { SessionStore } from "../src/sessions.ts";
import {
  HISTORY_FILENAME,
  HistoryStore,
  type JobSnapshot,
} from "../src/history.ts";
import { createTempWorktree } from "../src/worktree.ts";
import {
  ClaudeStreamParser,
  buildClaudeArgs,
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
  findClaudeCommand,
} from "../src/backends/claude.ts";
import {
  GeminiStreamParser,
  buildGeminiArgs,
  findGeminiCommand,
} from "../src/backends/gemini.ts";
import {
  OpenCodeStreamParser,
  buildOpencodeArgs,
  findOpencodeCommand,
} from "../src/backends/opencode.ts";
import {
  CustomStreamParser,
  TextStreamParser,
  buildCustomArgs,
  buildCustomCommand,
  findCustomCommand,
  substituteCustomArgs,
} from "../src/backends/custom.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import {
  spawnProcess,
  resolveWindowsShim,
} from "../src/process-utils.ts";
import type {
  EventKind,
  JsonRpcResponse,
  PreparedRun,
  StreamSink,
  TokenUsage,
} from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asSingle(
  response: JsonRpcResponse | JsonRpcResponse[] | null,
): JsonRpcResponse {
  assert.ok(response, "expected a response");
  assert.ok(!Array.isArray(response), "expected a single response");
  return response;
}

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = asSingle(
    await server.handleMessage({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  );
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

class FakeSink implements StreamSink {
  events: Array<{ kind: EventKind; title: string; text: string }> = [];
  activities: string[] = [];
  sessionId: string | null = null;
  usage: TokenUsage | null = null;

  addEvent(kind: EventKind, title: string, text: string): void {
    this.events.push({ kind, title, text });
  }
  updateActivity(text: string): void {
    this.activities.push(text);
  }
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }
  setUsage(usage: TokenUsage): void {
    this.usage = { ...usage };
  }
}

function fakePiPrep(script: string): PreparedRun {
  return {
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: "high",
    prompt: "test prompt",
    label: "test-label",
    workdir: process.cwd(),
    worktree: null,
    cwd: process.cwd(),
    sandbox: "danger-full-access",
    resumeSessionId: null,
    createCommand: () => [process.execPath, "-e", script],
  };
}

function piCompletionScript(text: string, sessionId?: string): string {
  const lines: string[] = [];
  if (sessionId) {
    lines.push(JSON.stringify({ type: "session", id: sessionId }));
  }
  lines.push(
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        stopReason: "stop",
      },
    }),
  );
  return `process.stdout.write(${JSON.stringify(`${lines.join("\n")}\n`)});\n`;
}

function customTestConfig(): UserConfig {
  const config = defaultUserConfig({});
  config.harnesses.claude = {
    id: "claude",
    type: "claude",
    displayName: "Claude Code",
    enabled: true,
    command: process.execPath,
    extraArgs: ["--claude-extra"],
  };
  config.harnesses.gemini = {
    id: "gemini",
    type: "gemini",
    displayName: "Gemini CLI",
    enabled: true,
    command: process.execPath,
    extraArgs: ["--gemini-extra"],
  };
  config.harnesses.opencode = {
    id: "opencode",
    type: "opencode",
    displayName: "OpenCode",
    enabled: true,
    command: process.execPath,
    extraArgs: ["--opencode-extra"],
  };
  config.harnesses["custom-echo"] = {
    id: "custom-echo",
    type: "custom",
    displayName: "Custom Echo",
    enabled: true,
    command: process.execPath,
    argsTemplate: [
      "--model",
      "{{model}}",
      "--workdir",
      "{{workdir}}",
      "--sandbox",
      "{{sandbox}}",
      "--prompt={{prompt}}",
    ],
    resumeArgsTemplate: ["--resume", "{{session_id}}", "--prompt", "{{prompt}}"],
    outputMode: "jsonl",
    extraArgs: ["--custom-extra"],
  };
  config.models.push({
    id: "custom-profile",
    label: "Custom Profile",
    harness: "custom-echo",
    model: "custom-model",
    role: "both",
  });
  return validateUserConfig(config);
}

// ---------------------------------------------------------------------------
// 1. UserConfig defaults, validation, atomic save, hot reload, RPC tools, Semaphore
// ---------------------------------------------------------------------------

test("UserConfig generates defaults and returns independent clones", () => {
  const env = { HARNESSES_MAX_WORKERS: "4" };
  const config = defaultUserConfig(env);

  assert.equal(config.version, 1);
  assert.equal(config.maxWorkers, 4);
  assert.equal(config.defaultExecutionProfile, "codex-default");
  assert.equal(config.defaultAdvisorProfile, "claude-opus");
  assert.equal(config.persistHistory, true);
  assert.equal(config.policy.delegationMode, "on-demand");
  assert.equal(config.policy.advisorReviewMode, "selective");
  assert.equal(config.policy.advisorMaxRetries, 1);
  assert.equal(config.policy.skipFrontend, true);
  assert.equal(config.policy.skipPureText, true);
  assert.equal(config.policy.skipTrivial, true);
  assert.equal(config.policy.enableParallel, true);
  assert.equal(config.policy.customNotes, undefined);

  assert.deepEqual(
    Object.keys(config.harnesses).sort(),
    Object.keys(DEFAULT_HARNESSES).sort(),
  );
  assert.equal(config.harnesses.pi?.enabled, true);
  assert.equal(config.harnesses.codex?.enabled, true);
  assert.equal(config.harnesses.claude?.enabled, true);
  assert.equal(config.harnesses.gemini?.enabled, false);
  assert.equal(config.harnesses.opencode?.enabled, false);
  assert.equal(config.models.length, DEFAULT_MODELS.length);
  assert.deepEqual(validateUserConfig(config), config);

  // Mutating a generated config must not contaminate future defaults.
  config.harnesses.pi!.enabled = false;
  config.models[0]!.aliases?.push("mutated");
  const fresh = defaultUserConfig(env);
  assert.equal(fresh.harnesses.pi?.enabled, true);
  assert.ok(!fresh.models[0]?.aliases?.includes("mutated"));
});

test("UserConfig validation rejects bad maxWorkers, missing harness refs, and duplicate ids", () => {
  const base = defaultUserConfig({});

  for (const bad of [0, -1, 1.5, MAX_WORKERS_LIMIT + 1, "3", null]) {
    assert.throws(
      () => validateUserConfig({ ...base, maxWorkers: bad }),
      /maxWorkers/,
      `expected maxWorkers=${String(bad)} to be rejected`,
    );
  }
  assert.equal(
    validateUserConfig({ ...base, maxWorkers: MAX_WORKERS_LIMIT }).maxWorkers,
    MAX_WORKERS_LIMIT,
  );

  const missingHarness = {
    ...base,
    models: [{ ...base.models[0]!, harness: "does-not-exist" }],
    defaultExecutionProfile: base.models[0]!.id,
    defaultAdvisorProfile: base.models[0]!.id,
  };
  assert.throws(
    () => validateUserConfig(missingHarness),
    /references unknown harness 'does-not-exist'/,
  );

  const duplicateModels = {
    ...base,
    models: [
      { ...base.models[0]! },
      { ...base.models[0]!, label: "Duplicate label" },
    ],
    defaultExecutionProfile: base.models[0]!.id,
    defaultAdvisorProfile: base.models[0]!.id,
  };
  assert.throws(
    () => validateUserConfig(duplicateModels),
    /duplicate model id 'pi-default'/,
  );

  assert.throws(() => parseUserConfigJson("{not json"), /Invalid user config JSON/);
  assert.throws(
    () => validateUserConfig({ ...base, extraField: true }),
    /unknown field/,
  );
});

test("legacy effort overlap migrates only on disk load and supported efforts deduplicate", async () => {
  const dir = tmpDir("harnesses-effort-migration-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const configPath = path.join(dir, "config.json");
  const config = defaultUserConfig(env);
  const profile = config.models.find((entry) => entry.id === "codex-default")!;
  profile.supportedEfforts = ["medium", "medium", "high", "high"];
  profile.userGatedEfforts = ["medium", "high"];
  const raw = JSON.stringify(config);
  fs.writeFileSync(configPath, raw);
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const loaded = loadUserConfig(env, configPath);
    const migrated = loaded.models.find((entry) => entry.id === profile.id)!;
    assert.deepEqual(migrated.supportedEfforts, ["medium", "high"]);
    assert.equal(migrated.defaultEffort, "medium");
    assert.deepEqual(migrated.userGatedEfforts, ["high"]);
    assert.deepEqual(server.configStore.getConfig().models, loaded.models);
    assert.throws(() => validateUserConfig(config), /defaultEffort cannot be in userGatedEfforts/);
    const rejected = await callTool(server, 1, "app_save_config", { config });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /defaultEffort cannot be in userGatedEfforts/);
    assert.equal(fs.readFileSync(configPath, "utf8"), raw);
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionStart, ListHarnesses and dispatch agree when configured defaults are disabled", async () => {
  const dir = tmpDir("harnesses-disabled-defaults-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir, PLUGIN_DATA: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const config = defaultUserConfig(env);
    for (const harness of Object.values(config.harnesses)) harness.enabled = harness.id === "pi";
    config.harnesses.pi.command = process.execPath;
    const pi = config.models.find((entry) => entry.id === "pi-default")!;
    pi.allowedEfforts = ["high"];
    server.configStore.save(config);
    const listed = await callTool(server, 1, "ListHarnesses");
    const message = handleSessionStart({}, env).injectSteps[0]!.systemMessage.systemMessage;
    for (const role of ["execution", "advisor"]) {
      const key = role === "advisor" ? "defaultAdvisorProfile" : "defaultExecutionProfile";
      assert.equal(listed.structuredContent[key], pi.id);
      assert.ok(message.includes(`${key}=pi-default [high*]`));
      const prep = prepareExec({ prompt: "test", role, sandbox: "read-only" }, env, config);
      assert.equal(prep.profile_id, pi.id);
    }
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("exact profile IDs beat aliases and sessions retain restrictions across shared slugs and pi prefixes", async () => {
  const dir = tmpDir("harnesses-shared-slug-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const config = defaultUserConfig(env);
    config.harnesses.pi.command = process.execPath;
    const pi = config.models.find((entry) => entry.id === "pi-default")!;
    pi.model = "provider/my-model";
    pi.aliases = ["restricted"];
    pi.allowedEfforts = ["high"];
    config.models.push({
      ...pi, id: "restricted", aliases: [], allowedEfforts: ["medium"], defaultEffort: "medium",
    });
    server.configStore.save(config);
    const args = { prompt: "test", sandbox: "read-only" };
    const prep = prepareExec({ ...args, model: "restricted" }, env, config);
    assert.equal(prep.profile_id, "restricted");
    assert.equal(prep.reasoning_effort, "medium");
    const sessions = server.manager.sessions;
    sessions.set("shared", { backend: "pi", model: pi.model, profile_id: prep.profile_id });
    const resume = { ...args, session_id: "shared" };
    assert.equal(prepareResume(resume, env, sessions, config).profile_id, "restricted");
    assert.throws(() => prepareResume(
      { ...resume, model: pi.model, reasoning_effort: "high" }, env, sessions, config,
    ), /not allowed on 'restricted'/);
    sessions.set("legacy", { backend: "pi", model: "pi:provider/my-model" });
    assert.throws(() => prepareResume(
      { ...args, session_id: "legacy", reasoning_effort: "medium" }, env, sessions, config,
    ), /not allowed on 'pi-default'/);
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("roleEfforts validate independently, preserve empty overrides and clone deeply", () => {
  const config = defaultUserConfig({});
  const profile = config.models.find((entry) => entry.id === "codex-default")!;
  profile.supportedEfforts = ["low", "medium", "high", "ultra"];
  profile.allowedEfforts = ["low", "medium"];
  profile.userGatedEfforts = ["low"];
  const validate = (roleEfforts: unknown, migrateLegacyEffortOverlap = false) =>
    validateUserConfig({
      ...config,
      models: config.models.map((item) => item === profile ? { ...item, roleEfforts } : item),
    }, { migrateLegacyEffortOverlap }).models.find((item) => item.id === profile.id)!;

  assert.equal(validate({}).roleEfforts, undefined);
  const partial = validate({ advisor: { allowedEfforts: [] } });
  assert.deepEqual(partial.roleEfforts, { advisor: {} });
  for (const role of [undefined, "execution"] as const) {
    assert.deepEqual(getEffectiveModelEfforts(partial, role), ["low", "medium"]);
    assert.equal(getModelDefaultEffort(partial, role), "medium");
    assert.deepEqual(getModelUserGatedEfforts(partial, role), ["low"]);
  }
  assert.deepEqual(getEffectiveModelEfforts(partial, "advisor"), profile.supportedEfforts);
  assert.equal(getModelDefaultEffort(partial, "advisor"), undefined);
  assert.deepEqual(getModelUserGatedEfforts(partial, "advisor"), []);
  const full = validate({
    execution: { allowedEfforts: ["low", "low"] },
    advisor: { allowedEfforts: ["high", "ultra", "high"], defaultEffort: "high", userGatedEfforts: ["ultra", "ultra"] },
  });
  assert.equal(getModelDefaultEffort(full, "execution"), "low");
  assert.deepEqual(full.roleEfforts?.advisor, {
    allowedEfforts: ["high", "ultra"], defaultEffort: "high", userGatedEfforts: ["ultra"],
  });
  const copy = cloneUserConfig({ ...config, models: [full] }).models[0]!;
  assert.deepEqual(copy, full);
  copy.roleEfforts!.execution!.allowedEfforts!.push("medium");
  copy.roleEfforts!.advisor!.allowedEfforts!.pop();
  copy.roleEfforts!.advisor!.userGatedEfforts!.pop();
  assert.deepEqual(getEffectiveModelEfforts(full, "execution"), ["low"]);
  assert.deepEqual(getEffectiveModelEfforts(full, "advisor"), ["high", "ultra"]);
  assert.deepEqual(getModelUserGatedEfforts(full, "advisor"), ["ultra"]);

  for (const invalid of [null, [], "high", false, 1]) {
    assert.throws(() => validate(invalid), /roleEfforts.*expected an object/);
    assert.throws(() => validate({ execution: invalid }), /roleEfforts.execution.*expected an object/);
  }
  assert.throws(() => validate({ both: {} }), /roleEfforts.both.*unknown field/);
  for (const [entry, error] of [
    [{ supportedEfforts: [] }, /supportedEfforts.*unknown field/],
    [{ allowedEfforts: "high" }, /allowedEfforts.*array/],
    [{ allowedEfforts: ["bogus"] }, /allowedEfforts.*expected one of/],
    [{ allowedEfforts: ["max"] }, /allowedEfforts.*supportedEfforts/],
    [{ defaultEffort: 1 }, /defaultEffort.*non-empty/],
    [{ defaultEffort: "bogus" }, /defaultEffort.*expected one of/],
    [{ defaultEffort: "max" }, /defaultEffort.*supportedEfforts/],
    [{ allowedEfforts: ["low"], defaultEffort: "high" }, /defaultEffort.*allowedEfforts/],
    [{ userGatedEfforts: null }, /userGatedEfforts.*array/],
    [{ userGatedEfforts: ["bogus"] }, /userGatedEfforts.*expected one of/],
    [{ userGatedEfforts: ["max"] }, /userGatedEfforts.*supportedEfforts/],
    [{ allowedEfforts: ["low"], userGatedEfforts: ["high"] }, /userGatedEfforts.*allowedEfforts/],
  ] as const) {
    assert.throws(() => validate({ advisor: entry }), error);
  }
  const overlap = { defaultEffort: "high", userGatedEfforts: ["high", "ultra"] };
  assert.throws(() => validate({ advisor: overlap }), /roleEfforts.advisor.defaultEffort.*cannot be/);
  assert.deepEqual(validate({ advisor: overlap }, true).roleEfforts?.advisor?.userGatedEfforts, ["ultra"]);
  for (const defaultEffort of [undefined, "high"]) {
    const locked = { allowedEfforts: ["high"], defaultEffort, userGatedEfforts: ["high"] };
    assert.throws(() => validate({ execution: locked }, true), /defaultEffort cannot be/);
  }
});

test("codex-astra applies slot and explicit roles across dispatch and resume", () => {
  const env = { CODEX_CLI_PATH: process.execPath };
  const config = defaultUserConfig(env);
  const profile = config.models.find((entry) => entry.id === "codex-default")!;
  profile.id = "codex-astra";
  config.defaultExecutionProfile = config.defaultAdvisorProfile = profile.id;
  profile.roleEfforts = {
    execution: { allowedEfforts: ["low", "medium"], defaultEffort: "medium" },
    advisor: {
      allowedEfforts: ["high", "xhigh", "max", "ultra", "persistent"],
      defaultEffort: "high", userGatedEfforts: ["max", "ultra", "persistent"],
    },
  };
  const start = (args = {}) => prepareExec({ prompt: "test", ...args }, env, config);
  const model = profile.id;
  for (const target of [{}, { role: "execution" }, { model }, { model, role: "execution" }]) {
    assert.equal(start(target).reasoning_effort, "medium");
    assert.equal(start({ ...target, reasoning_effort: "low" }).reasoning_effort, "low");
    for (const reasoning_effort of ["high", "xhigh", "ultra"]) {
      assert.throws(() => start({ ...target, reasoning_effort, allow_user_gated_effort: true }), /not allowed.*for role 'execution'/);
    }
  }
  for (const target of [{ role: "advisor" }, { model, role: "advisor" }]) {
    assert.equal(start(target).reasoning_effort, "high");
    assert.equal(start({ ...target, reasoning_effort: "xhigh" }).reasoning_effort, "xhigh");
    for (const reasoning_effort of ["low", "medium"]) {
      assert.throws(() => start({ ...target, reasoning_effort }), /not allowed.*for role 'advisor'/);
    }
    for (const reasoning_effort of ["max", "ultra", "persistent"]) {
      assert.throws(() => start({ ...target, reasoning_effort }), /user-gated.*for role 'advisor'/);
      assert.equal(start({ ...target, reasoning_effort, allow_user_gated_effort: true }).reasoning_effort, reasoning_effort);
    }
  }
  profile.role = "advisor";
  assert.equal(start().role, "execution");
  assert.equal(start().reasoning_effort, "medium");
  assert.equal(start({ model }).reasoning_effort, "high");
  assert.equal(start({ model, role: "execution" }).reasoning_effort, "medium");
  const sessions = new SessionStore();
  sessions.set("s", { backend: "codex", model: profile.model, role: "execution" });
  const resume = (args = {}) => prepareResume({ prompt: "more", session_id: "s", ...args }, env, sessions, config);
  assert.equal(resume().reasoning_effort, "medium");
  assert.equal(resume({ role: "advisor" }).reasoning_effort, "high");
  profile.roleEfforts.advisor = {};
  assert.equal(start({ model }).reasoning_effort, null);
  assert.equal(start({ model, reasoning_effort: "ultra" }).reasoning_effort, "ultra");
});

test("model effort restrictions validate subsets, locks and user gates", () => {
  const config = defaultUserConfig({});
  const profile = config.models.find((model) => model.id === "pi-default")!;
  const validate = (patch: Record<string, unknown>) => validateUserConfig({
    ...config,
    models: config.models.map((entry) => entry === profile ? { ...entry, ...patch } : entry),
  }).models.find((entry) => entry.id === profile.id)!;
  assert.throws(() => validate({ allowedEfforts: "high" }), /expected an array/);
  assert.throws(() => validate({ allowedEfforts: ["bogus"] }), /expected one of/);
  assert.throws(() => validate({ allowedEfforts: ["ultra"] }), /included in supportedEfforts/);
  assert.throws(() => validate({ allowedEfforts: ["low"] }), /defaultEffort.*allowedEfforts/);
  assert.throws(() => validate({
    allowedEfforts: ["high", "medium"], userGatedEfforts: ["max"],
  }), /userGatedEfforts.*allowedEfforts/);
  assert.throws(() => validate({ userGatedEfforts: ["high"] }), /defaultEffort cannot be in userGatedEfforts/);
  assert.throws(() => validate({
    defaultEffort: undefined, allowedEfforts: ["low"], userGatedEfforts: ["low"],
  }), /defaultEffort cannot be in userGatedEfforts/);
  assert.equal(validate({ allowedEfforts: [] }).allowedEfforts, undefined);
  const restricted = validate({
    allowedEfforts: ["high", "medium", "high"], userGatedEfforts: ["medium", "medium"],
  });
  assert.deepEqual(restricted.allowedEfforts, ["high", "medium"]);
  assert.deepEqual(restricted.userGatedEfforts, ["medium"]);
});

test("task tools, ListHarnesses and session guidance use effective model efforts", async () => {
  const dir = tmpDir("harnesses-efforts-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir, PLUGIN_DATA: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const config = defaultUserConfig(env);
    const profile = config.models.find((entry) => entry.id === "codex-default")!;
    profile.supportedEfforts = ["low", "medium", "high", "xhigh", "max"];
    profile.allowedEfforts = ["medium", "high"];
    profile.userGatedEfforts = [];
    config.harnesses.codex.command = process.execPath;
    const advisor = config.models.find((entry) => entry.id === config.defaultAdvisorProfile)!;
    advisor.allowedEfforts = ["high"];
    delete advisor.defaultEffort;
    server.configStore.save(config);
    for (const reasoning_effort of ["medium", "high"]) {
      const args = { prompt: "test", model: profile.id, reasoning_effort };
      assert.equal(prepareExec(args, env, config).reasoning_effort, reasoning_effort);
    }
    const args = {
      prompt: "test", model: profile.id, reasoning_effort: "xhigh", allow_user_gated_effort: true,
    };
    for (const name of ["StartTask", "RunTask", "StartBatch", "ResumeTask"]) {
      const request = name === "StartBatch" ? { tasks: [args] }
        : name === "ResumeTask" ? { ...args, session_id: "effort-test" } : args;
      const result = await callTool(server, 1, name, request);
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, /not allowed on 'codex-default' \(allowed: medium, high\)/, name);
    }
    const listed = await callTool(server, 2, "ListHarnesses");
    const models = listed.structuredContent.models as UserConfig["models"];
    const execution = models.find((entry) => entry.id === profile.id)!;
    assert.deepEqual(execution.allowedEfforts, ["medium", "high"]);
    assert.deepEqual(execution.supportedEfforts, profile.supportedEfforts);
    assert.equal(models.find((entry) => entry.id === advisor.id)?.defaultEffort, "high");
    const message = () => handleSessionStart({}, env).injectSteps[0]!.systemMessage.systemMessage;
    assert.match(message(), /defaultExecutionProfile=codex-default \[medium\*, high\] defaultAdvisorProfile=claude-opus \[high\*\]/);
    profile.userGatedEfforts = ["high"];
    server.configStore.save(config);
    assert.match(message(), /\[medium\*, high\] \(gated: high\)/);
    for (const role of ["execution", "advisor"]) {
      const resume = {
        prompt: "resume", role, session_id: "effort-test", model: profile.id, reasoning_effort: "high",
      };
      assert.throws(() => prepareResume(resume, env, undefined, config), /user-gated/);
      const authorized = prepareResume(
        { ...resume, allow_user_gated_effort: true }, env, undefined, config,
      );
      assert.equal(authorized.reasoning_effort, "high");
    }
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy review role and defaultReviewProfile migrate to advisor", () => {
  const dir = tmpDir("harnesses-legacy-migration-");
  try {
    const base = defaultUserConfig({});
    const legacy = JSON.parse(JSON.stringify(base)) as Record<string, any>;
    legacy.policy = {
      advisorDefaultEffort: "bogus",
      advisorMaxProactiveEffort: "low",
      advisorUserGatedEfforts: ["high"],
    };
    delete legacy.defaultAdvisorProfile;
    legacy.defaultReviewProfile = "codex-default";
    legacy.models = legacy.models.map((model: Record<string, any>) =>
      model.id === "codex-default" ? { ...model, role: "review" } : model,
    );

    const normalized = validateUserConfig(legacy);
    assert.equal(normalized.defaultAdvisorProfile, "codex-default");
    assert.equal(
      Object.prototype.hasOwnProperty.call(normalized, "defaultReviewProfile"),
      false,
    );
    assert.equal(
      normalized.models.find((model) => model.id === "codex-default")?.role,
      "advisor",
    );
    assert.deepEqual(normalized.policy, base.policy);

    // Legacy JSON parsed directly must normalize the same way.
    const parsed = parseUserConfigJson(JSON.stringify(legacy));
    assert.deepEqual(parsed, normalized);

    // Saving a legacy object writes canonical role/defaultAdvisorProfile fields.
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify(legacy));
    assert.deepEqual(loadUserConfig({}, configPath), normalized);
    const saved = saveUserConfig(legacy, { configPath });
    assert.equal(saved.config.defaultAdvisorProfile, "codex-default");
    const onDisk = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.deepEqual(onDisk.policy, base.policy);
    assert.equal(onDisk.defaultAdvisorProfile, "codex-default");
    assert.equal(
      Object.prototype.hasOwnProperty.call(onDisk, "defaultReviewProfile"),
      false,
    );
    assert.equal(
      onDisk.models.find((model: Record<string, any>) => model.id === "codex-default")
        .role,
      "advisor",
    );
    assert.deepEqual(loadUserConfig({}, configPath), normalized);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DispatchPolicy defaults, strict validation, and save/reload via app_save_config", async () => {
  const base = defaultUserConfig({});
  assert.deepEqual(base.policy, {
    delegationMode: "on-demand",
    advisorReviewMode: "selective",
    agyOrchestratorMode: "hybrid",
    collabMode: "on-demand",
    auditOnly: false,
    requireAudit: false,
    executionMaxRetries: 1,
    advisorMaxRetries: 1,
    autoFallback: false,
    skipFrontend: true,
    skipPureText: true,
    skipTrivial: true,
    enableParallel: true,
  });

  // Missing policy and partial policy objects upgrade with defaults.
  const withoutPolicy: Record<string, any> = { ...base };
  delete withoutPolicy.policy;
  assert.deepEqual(validateUserConfig(withoutPolicy).policy, base.policy);
  const partial = validateUserConfig({
    ...base,
    policy: {
      advisorReviewMode: "always",
      advisorMaxRetries: 3,
      customNotes: "use advisor for architecture changes",
    },
  });
  assert.equal(partial.policy.advisorReviewMode, "always");
  assert.equal(partial.policy.advisorMaxRetries, 3);
  assert.equal(partial.policy.autoFallback, false);
  assert.equal(partial.policy.skipFrontend, true);
  assert.equal(partial.policy.skipPureText, true);
  assert.equal(partial.policy.skipTrivial, true);
  assert.equal(partial.policy.enableParallel, true);
  assert.equal(partial.policy.customNotes, "use advisor for architecture changes");

  const invalidPatches: Array<Record<string, unknown>> = [
    { advisorReviewMode: "sometimes" },
    { executionMaxRetries: -1 },
    { executionMaxRetries: 4 },
    { executionMaxRetries: 1.5 },
    { executionMaxRetries: "1" },
    { advisorMaxRetries: -1 },
    { advisorMaxRetries: 4 },
    { advisorMaxRetries: 1.5 },
    { advisorMaxRetries: "1" },
    { skipFrontend: "yes" },
    { skipPureText: 1 },
    { skipTrivial: null },
    { enableParallel: 0 },
    { customNotes: "x".repeat(2001) },
    { unknownPolicyField: true },
  ];
  for (const patch of invalidPatches) {
    assert.throws(
      () =>
        validateUserConfig({
          ...base,
          policy: { ...base.policy, ...patch },
        }),
      /Invalid user config at 'policy/,
      `expected policy patch ${JSON.stringify(Object.keys(patch))} to be rejected`,
    );
  }
  assert.equal(
    validateUserConfig({
      ...base,
      policy: { ...base.policy, customNotes: "x".repeat(2000) },
    }).policy.customNotes?.length,
    2000,
  );

  const dir = tmpDir("harnesses-policy-rpc-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const initial = await callTool(server, 1, "app_get_config");
    const initialConfig = initial.structuredContent.config as UserConfig;
    assert.equal(initialConfig.defaultAdvisorProfile, "claude-opus");
    assert.deepEqual(initialConfig.policy, base.policy);

    const edited = structuredClone(initialConfig);
    edited.defaultExecutionProfile = "claude-sonnet";
    edited.defaultAdvisorProfile = "claude-opus";
    edited.policy = {
      ...edited.policy,
      advisorReviewMode: "always",
      advisorMaxRetries: 2,
      skipFrontend: false,
      skipPureText: false,
      skipTrivial: false,
      enableParallel: false,
      customNotes: "Review carefully",
    };
    const saved = await callTool(server, 2, "app_save_config", {
      config: edited,
    });
    assert.notEqual(saved.isError, true, saved.content?.[0]?.text);
    assert.deepEqual(saved.structuredContent.config.policy, edited.policy);
    assert.equal(saved.structuredContent.config.defaultAdvisorProfile, "claude-opus");
    assert.equal(saved.structuredContent.config.defaultExecutionProfile, "claude-sonnet");

    const onDisk = JSON.parse(
      fs.readFileSync(path.join(dir, "config.json"), "utf8"),
    );
    assert.deepEqual(onDisk.policy, edited.policy);
    assert.equal(onDisk.defaultAdvisorProfile, "claude-opus");

    const fetched = await callTool(server, 3, "app_get_config");
    assert.deepEqual(fetched.structuredContent.config.policy, edited.policy);
    assert.equal(fetched.structuredContent.config.defaultAdvisorProfile, "claude-opus");

    const invalid = structuredClone(edited);
    invalid.policy.advisorMaxRetries = 4;
    const rejected = await callTool(server, 4, "app_save_config", {
      config: invalid,
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /advisorMaxRetries/);
    assert.equal(server.configStore.getConfig().policy.advisorMaxRetries, 2);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("UserConfig atomic save writes no temp file and ConfigStore hot-reloads on mtime change", () => {
  const dir = tmpDir("harnesses-config-");
  try {
    const configPath = path.join(dir, "nested", "config.json");
    const config = defaultUserConfig({});
    config.maxWorkers = 3;
    config.persistHistory = false;

    const saved = saveUserConfig(config, { configPath });
    assert.equal(saved.configPath, configPath);
    assert.deepEqual(saved.config, config);
    assert.equal(fs.existsSync(configPath), true);
    assert.equal(fs.existsSync(`${configPath}.tmp`), false);
    assert.deepEqual(loadUserConfig({}, configPath), config);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(configPath, "utf8")).maxWorkers,
      3,
    );
    assert.deepEqual(fs.readdirSync(path.dirname(configPath)), ["config.json"]);

    const store = new ConfigStore({ configPath, dataDir: dir });
    assert.equal(store.hasConfigFile(), true);
    assert.equal(store.getConfig().maxWorkers, 3);
    assert.equal(store.getConfig().persistHistory, false);
    assert.equal(store.reloadIfChanged(), false);

    // Simulate an external editor changing config.json and its mtime.
    const onDisk = store.getConfig();
    onDisk.maxWorkers = 1;
    onDisk.persistHistory = true;
    onDisk.defaultExecutionProfile = "claude-sonnet";
    atomicWriteFileSync(configPath, `${JSON.stringify(onDisk, null, 2)}\n`);
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(configPath, future, future);

    const reloaded = store.getConfig();
    assert.equal(reloaded.maxWorkers, 1);
    assert.equal(reloaded.persistHistory, true);
    assert.equal(reloaded.defaultExecutionProfile, "claude-sonnet");
    assert.equal(store.getLastError(), null);

    // Corrupt config on disk: keep last known-good config and record error.
    fs.writeFileSync(configPath, "{ broken", "utf8");
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(configPath, later, later);
    const kept = store.getConfig();
    assert.equal(kept.maxWorkers, 1);
    assert.match(store.getLastError() ?? "", /Invalid user config JSON/);

    // Saving again heals the error state.
    const healed = store.getConfig();
    healed.maxWorkers = 5;
    store.save(healed);
    assert.equal(store.getLastError(), null);
    assert.equal(store.get().maxWorkers, 5);
    assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).maxWorkers, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("app_get_config, app_save_config, and app_reset_config work through RPC", async () => {
  const dir = tmpDir("harnesses-config-rpc-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const initial = await callTool(server, 1, "app_get_config");
    assert.notEqual(initial.isError, true);
    const initialData = initial.structuredContent as Record<string, any>;
    assert.equal(initialData.config_path, path.join(dir, "config.json"));
    assert.equal(initialData.data_dir, dir);
    assert.equal(initialData.config.version, 1);
    assert.equal(
      initialData.config.defaultExecutionProfile,
      "codex-default",
    );
    assert.equal(fs.existsSync(path.join(dir, "config.json")), false);

    const edited = initialData.config as UserConfig;
    edited.maxWorkers = 2;
    edited.persistHistory = false;
    edited.harnesses.claude = {
      ...edited.harnesses.claude!,
      enabled: true,
    };
    const saved = await callTool(server, 2, "app_save_config", {
      config: edited,
    });
    assert.notEqual(saved.isError, true);
    const savedData = saved.structuredContent as Record<string, any>;
    assert.equal(savedData.ok, true);
    assert.equal(savedData.config.maxWorkers, 2);
    assert.equal(savedData.config.persistHistory, false);
    assert.equal(savedData.config.harnesses.claude.enabled, true);
    assert.equal(server.manager.semaphore.max, 2);
    assert.equal(fs.existsSync(path.join(dir, "config.json")), true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))
        .maxWorkers,
      2,
    );

    const fetched = await callTool(server, 3, "app_get_config");
    assert.equal(fetched.structuredContent.config.maxWorkers, 2);

    const invalid = structuredClone(savedData.config);
    invalid.maxWorkers = 0;
    const rejected = await callTool(server, 4, "app_save_config", {
      config: invalid,
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /maxWorkers/);
    assert.equal(server.configStore.getConfig().maxWorkers, 2);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))
        .maxWorkers,
      2,
    );

    const reset = await callTool(server, 5, "app_reset_config");
    assert.notEqual(reset.isError, true);
    const resetData = reset.structuredContent as Record<string, any>;
    assert.equal(resetData.ok, true);
    assert.equal(resetData.config.maxWorkers, getMaxWorkers(env));
    assert.equal(resetData.config.persistHistory, true);
    assert.equal(resetData.config.harnesses.claude.enabled, true);
    assert.equal(server.manager.semaphore.max, getMaxWorkers(env));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))
        .maxWorkers,
      getMaxWorkers(env),
    );
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Semaphore.setMax updates concurrency live while preserving FIFO waiters", async () => {
  const sem = new Semaphore(1);
  const r1 = await sem.acquire();
  const p2 = sem.acquire();
  const p3 = sem.acquire();
  assert.equal(sem.active, 1);
  assert.equal(sem.pending, 2);

  // Raising the limit immediately admits queued waiters.
  sem.setMax(3);
  assert.equal(sem.max, 3);
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(sem.active, 3);
  assert.equal(sem.pending, 0);

  // Lowering the limit lets active work finish naturally and admits later work
  // only once concurrency drops below the new maximum.
  sem.setMax(1);
  assert.equal(sem.max, 1);
  assert.equal(sem.active, 3);
  const p4 = sem.acquire();
  assert.equal(sem.pending, 1);
  assert.equal(sem.active, 3);

  r1();
  assert.equal(sem.active, 2);
  assert.equal(sem.pending, 1);
  r2();
  assert.equal(sem.active, 1);
  assert.equal(sem.pending, 1);
  r3();
  const r4 = await p4;
  assert.equal(sem.active, 1);
  assert.equal(sem.pending, 0);
  r4();
  assert.equal(sem.active, 0);
  assert.equal(sem.pending, 0);

  assert.throws(() => sem.setMax(0), /positive integer/);
  assert.throws(() => sem.setMax(1.5), /positive integer/);
  assert.equal(sem.max, 1);
});

// ---------------------------------------------------------------------------
// 2. Universal backend commands/args and stream parsers
// ---------------------------------------------------------------------------

test("Claude, Gemini, and OpenCode argument builders handle sandboxes, resume, and extraArgs", () => {
  assert.deepEqual(
    buildClaudeArgs({
      model: "sonnet",
      effort: "high",
      sandbox: "read-only",
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--permission-mode",
      "plan",
      "--allowedTools",
      CLAUDE_READ_ONLY_ALLOWED_TOOLS.join(","),
    ],
  );
  assert.ok(CLAUDE_READ_ONLY_ALLOWED_TOOLS.includes("Bash(git diff *)"));
  assert.ok(CLAUDE_READ_ONLY_ALLOWED_TOOLS.includes("Bash(git log *)"));
  assert.equal(
    CLAUDE_READ_ONLY_ALLOWED_TOOLS.includes("Bash(git branch *)"),
    false,
    "must not broadly allow mutating git branch flags like -D",
  );
  assert.deepEqual(
    buildClaudeArgs({
      model: "sonnet",
      sandbox: "workspace-write",
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--permission-mode",
      "acceptEdits",
    ],
  );
  assert.deepEqual(
    buildClaudeArgs({
      model: "sonnet",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "claude-sess",
      extraArgs: ["--extra", "value"],
    }),
    [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "sonnet",
      "--dangerously-skip-permissions",
      "--resume",
      "claude-sess",
      "--extra",
      "value",
    ],
  );
  assert.ok(
    buildClaudeArgs({ model: "sonnet", resume: true }).includes("--continue"),
  );

  assert.throws(
    () =>
      buildGeminiArgs({
        model: "gemini-2.5-pro",
        sandbox: "read-only",
        prompt: "do the thing",
      }),
    /Gemini CLI does not safely enforce sandbox 'read-only'/,
  );
  assert.ok(
    buildGeminiArgs({ model: "m", sandbox: "workspace-write" }).includes(
      "auto_edit",
    ),
  );
  assert.deepEqual(
    buildGeminiArgs({
      model: "m",
      sandbox: "danger-full-access",
      resume: true,
      sessionId: "gem-sess",
      extraArgs: ["--x"],
    }),
    [
      "-p",
      "",
      "--output-format",
      "stream-json",
      "-m",
      "m",
      "--approval-mode",
      "yolo",
      "--resume",
      "gem-sess",
      "--x",
    ],
  );
  assert.deepEqual(
    buildGeminiArgs({ model: "m", resume: true }),
    [
      "-p",
      "",
      "--output-format",
      "stream-json",
      "-m",
      "m",
      "--resume",
      "latest",
    ],
  );

  assert.deepEqual(
    buildOpencodeArgs({
      model: "default",
      resume: true,
      sessionId: "oc-sess",
      extraArgs: ["--flag"],
    }),
    [
      "run",
      "--format",
      "json",
      "--session",
      "oc-sess",
      "--flag",
    ],
  );
  assert.deepEqual(buildOpencodeArgs({ model: "default", resume: true }), [
    "run",
    "--format",
    "json",
    "--continue",
  ]);

  assert.equal(
    findClaudeCommand({}, { command: process.execPath })[0],
    path.resolve(process.execPath),
  );
  assert.equal(
    findGeminiCommand({}, { command: process.execPath })[0],
    path.resolve(process.execPath),
  );
  assert.equal(
    findOpencodeCommand({}, { command: process.execPath })[0],
    path.resolve(process.execPath),
  );
  assert.throws(
    () => findClaudeCommand({}, { command: path.join(os.tmpdir(), "nope-claude") }),
    /Could not locate Claude CLI/,
  );
});

test("custom argsTemplate substitutes tokens without a shell and supports resume", () => {
  const shellPrompt = `do $(rm -rf /) && echo "hi" ; 'quoted'`;

  const substituted = substituteCustomArgs(
    [
      "--model",
      "{{model}}",
      "--effort",
      "{{effort}}",
      "--prompt={{prompt}}",
      "--workdir",
      "{{workdir}}",
      "--session",
      "{{session_id}}",
      "{{sandbox}}",
    ],
    {
      prompt: shellPrompt,
      model: "custom-model",
      effort: null,
      workdir: "/tmp/work dir",
      session_id: null,
      sandbox: "read-only",
    },
  );
  assert.deepEqual(substituted, [
    "--model",
    "custom-model",
    `--prompt=${shellPrompt}`,
    "--workdir",
    "/tmp/work dir",
    "read-only",
  ]);
  assert.ok(
    substituted.includes(`--prompt=${shellPrompt}`),
    "shell metacharacters must stay inside a single argv token",
  );

  const harness: Pick<
    HarnessConfig,
    "argsTemplate" | "resumeArgsTemplate" | "extraArgs" | "promptMode"
  > = {
    argsTemplate: ["--model", "{{model}}", "--effort", "{{effort}}"],
    resumeArgsTemplate: ["resume", "{{session_id}}", "--prompt", "{{prompt}}"],
    promptMode: "arg",
    extraArgs: ["--extra", "1"],
  };
  const values = {
    prompt: "follow up",
    model: "custom-model",
    effort: null,
    workdir: "/tmp/work",
    session_id: "session-42",
    sandbox: "danger-full-access",
  };

  assert.deepEqual(buildCustomArgs(harness, values), [
    "--model",
    "custom-model",
    "--extra",
    "1",
    "follow up",
  ]);
  assert.deepEqual(buildCustomArgs(harness, values, { resume: true }), [
    "resume",
    "session-42",
    "--prompt",
    "follow up",
    "--extra",
    "1",
  ]);
  assert.deepEqual(
    buildCustomArgs({ promptMode: "arg" }, values),
    ["follow up"],
  );

  const customHarness: HarnessConfig = {
    id: "custom-echo",
    type: "custom",
    displayName: "Custom Echo",
    enabled: true,
    command: process.execPath,
    promptMode: "arg",
  };
  const command = buildCustomCommand({
    harness: customHarness,
    env: {},
    values,
  });
  assert.equal(command[0], path.resolve(process.execPath));
  assert.deepEqual(command.slice(1), ["follow up"]);

  assert.throws(
    () =>
      findCustomCommand({
        id: "missing-command",
        displayName: "Missing",
        command: "   ",
      }),
    /requires a 'command' override/,
  );
});

test("prepareExec/prepareResume wire universal harnesses with shell-free argv and reject disabled harnesses", () => {
  const config = customTestConfig();
  const workdir = tmpDir("harnesses-custom-work-");
  try {
    const claudePrep = prepareExec(
      {
        prompt: "hello claude",
        harness: "claude",
        model: "claude-sonnet",
        sandbox: "read-only",
      },
      {},
      config,
    );
    const claudeCmd = claudePrep.createCommand(null);
    assert.equal(claudeCmd[0], path.resolve(process.execPath));
    assert.ok(claudeCmd.includes("--permission-mode"));
    assert.ok(claudeCmd.includes("plan"));
    assert.ok(claudeCmd.includes("--claude-extra"));
    assert.equal(claudePrep.backend, "claude");
    assert.equal(claudePrep.model, "sonnet");

    const claudeWriteDefault = prepareExec(
      {
        prompt: "hello claude write",
        harness: "claude",
        model: "claude-sonnet",
        sandbox: "workspace-write",
      },
      {},
      config,
    );
    const claudeWriteCmd = claudeWriteDefault.createCommand(null);
    assert.equal(claudeWriteDefault.sandbox, "workspace-write");
    assert.ok(claudeWriteCmd.includes("--permission-mode"));
    assert.ok(claudeWriteCmd.includes("acceptEdits"));
    assert.equal(claudeWriteCmd.includes("--dangerously-skip-permissions"), false);

    // Full-access on Claude is disabled by default unless explicitly opted in.
    assert.throws(
      () =>
        prepareExec(
          {
            prompt: "hello claude",
            harness: "claude",
            model: "claude-sonnet",
            sandbox: "danger-full-access",
          },
          {},
          config,
        ),
      /Allow full-access mode/,
    );

    config.harnesses.claude.allowFullAccess = true;
    const claudeReadOnlyStillPlan = prepareExec(
      {
        prompt: "audit claude",
        harness: "claude",
        model: "claude-sonnet",
        sandbox: "read-only",
      },
      {},
      config,
    );
    assert.equal(claudeReadOnlyStillPlan.sandbox, "read-only");
    assert.ok(claudeReadOnlyStillPlan.createCommand(null).includes("plan"));
    assert.equal(
      claudeReadOnlyStillPlan
        .createCommand(null)
        .includes("--dangerously-skip-permissions"),
      false,
    );

    const claudeWritePromoted = prepareExec(
      {
        prompt: "hello claude promoted",
        harness: "claude",
        model: "claude-sonnet",
        sandbox: "workspace-write",
      },
      {},
      config,
    );
    assert.equal(claudeWritePromoted.sandbox, "workspace-write");
    const claudeWritePromotedCmd = claudeWritePromoted.createCommand(null);
    assert.ok(claudeWritePromotedCmd.includes("--permission-mode"));
    assert.ok(claudeWritePromotedCmd.includes("acceptEdits"));
    assert.equal(
      claudeWritePromotedCmd.includes("--dangerously-skip-permissions"),
      false,
    );

    const claudeDangerPrep = prepareExec(
      {
        prompt: "hello claude",
        harness: "claude",
        model: "claude-sonnet",
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    assert.ok(
      claudeDangerPrep
        .createCommand(null)
        .includes("--dangerously-skip-permissions"),
    );

    const geminiPrep = prepareExec(
      {
        prompt: "hello gemini",
        harness: "gemini",
        model: "gemini-2.5-pro",
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    const geminiCmd = geminiPrep.createCommand(null);
    assert.equal(geminiCmd[0], path.resolve(process.execPath));
    assert.ok(geminiCmd.includes("-p"));
    assert.ok(!geminiCmd.includes("hello gemini"));
    assert.ok(geminiCmd.includes("yolo"));
    assert.ok(geminiCmd.includes("--gemini-extra"));
    assert.equal(geminiPrep.promptMode, "stdin");

    const opencodePrep = prepareExec(
      {
        prompt: "hello opencode",
        harness: "opencode",
        model: "opencode-default",
        sandbox: "danger-full-access",
      },
      {},
      config,
    );
    const opencodeCmd = opencodePrep.createCommand(null);
    assert.equal(opencodeCmd[0], path.resolve(process.execPath));
    assert.deepEqual(opencodeCmd.slice(1, 4), [
      "run",
      "--format",
      "json",
    ]);
    assert.ok(!opencodeCmd.includes("-m"));
    assert.ok(opencodeCmd.includes("--opencode-extra"));
    assert.equal(opencodePrep.backend, "opencode");

    const customPrompt = `custom && echo "not shell" $(id)`;
    const customPrep = prepareExec(
      {
        prompt: customPrompt,
        harness: "custom-echo",
        model: "custom-profile",
        workdir,
        sandbox: "read-only",
      },
      {},
      config,
    );
    const customCmd = customPrep.createCommand(null);
    assert.equal(customCmd[0], path.resolve(process.execPath));
    assert.ok(customCmd.includes("--model"));
    assert.ok(customCmd.includes("custom-model"));
    assert.ok(customCmd.includes("--workdir"));
    assert.ok(customCmd.includes(path.resolve(workdir)));
    assert.ok(customCmd.includes("--sandbox"));
    assert.ok(customCmd.includes("read-only"));
    assert.ok(
      customCmd.includes(`--prompt=${customPrompt}`),
      "prompt must remain a single argv entry",
    );
    assert.ok(customCmd.includes("--custom-extra"));
    assert.ok(
      !customCmd.some((arg) => arg === "sh" || arg === "cmd.exe" || arg === "/bin/sh"),
      "custom commands must not be routed through a shell",
    );

    const resumed = prepareResume(
      {
        prompt: "continue custom",
        harness: "custom-echo",
        model: "custom-profile",
        session_id: "custom-session-7",
        workdir,
      },
      {},
      undefined,
      config,
    );
    const resumeCmd = resumed.createCommand(null);
    assert.equal(resumed.resumeSessionId, "custom-session-7");
    assert.deepEqual(resumeCmd.slice(1, 5), [
      "--resume",
      "custom-session-7",
      "--prompt",
      "continue custom",
    ]);
    assert.ok(resumeCmd.includes("--custom-extra"));

    const disabledConfig = defaultUserConfig({});
    disabledConfig.harnesses.claude!.enabled = false;
    assert.throws(
      () =>
        prepareExec(
          { prompt: "x", harness: "claude", model: "claude-sonnet" },
          {},
          disabledConfig,
        ),
      /disabled/,
    );
    assert.throws(
      () =>
        prepareExec(
          { prompt: "x", model: "claude-sonnet" },
          {},
          disabledConfig,
        ),
      /disabled/,
    );
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test("ClaudeStreamParser extracts session, thinking, tools, message, errors, and usage", () => {
  const sink = new FakeSink();
  const parser = new ClaudeStreamParser(sink);

  parser.feedLine(
    JSON.stringify({ type: "system", session_id: "claude-session-1" }),
  );
  assert.equal(parser.sessionId, "claude-session-1");
  assert.equal(sink.sessionId, "claude-session-1");

  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg-1",
        role: "assistant",
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          cache_read_tokens: 2,
          reasoning_tokens: 3,
          total_tokens: 23,
        },
        content: [
          { type: "thinking", thinking: "pondering claude" },
          { type: "text", text: "Claude answer" },
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Read",
            input: { file_path: "a.ts" },
          },
        ],
      },
    }),
  );
  assert.equal(parser.finalMessage, "Claude answer");
  assert.deepEqual(parser.usage, {
    input_tokens: 11,
    output_tokens: 7,
    cache_read_tokens: 2,
    reasoning_tokens: 3,
    total_tokens: 23,
  });
  assert.deepEqual(sink.usage, parser.usage);
  assert.ok(
    sink.events.some(
      (event) => event.kind === "thinking" && event.text === "pondering claude",
    ),
  );
  const toolCall = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: Read",
  );
  assert.ok(toolCall);
  assert.ok(toolCall?.text.includes("a.ts"));
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "Claude answer",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: "file data" }],
          },
        ],
      },
    }),
  );
  const toolResult = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool result: Read",
  );
  assert.ok(toolResult);
  assert.ok(toolResult?.text.includes("file data"));

  parser.feedLine(
    JSON.stringify({ type: "error", error: { message: "claude failed" } }),
  );
  assert.equal(parser.error, "claude failed");
  assert.ok(
    sink.events.some(
      (event) => event.kind === "error" && event.text === "claude failed",
    ),
  );

  // Garbage lines are ignored safely.
  assert.doesNotThrow(() => parser.feedLine("not-json"));
});

test("GeminiStreamParser extracts session, thinking, tools, message, errors, and usage", () => {
  const sink = new FakeSink();
  const parser = new GeminiStreamParser(sink);

  parser.feedLine(JSON.stringify({ type: "init", session_id: "gemini-sess-1" }));
  assert.equal(parser.sessionId, "gemini-sess-1");
  assert.equal(sink.sessionId, "gemini-sess-1");

  parser.feedLine(JSON.stringify({ type: "thinking", text: "gemini thought" }));
  assert.ok(
    sink.events.some(
      (event) => event.kind === "thinking" && event.text === "gemini thought",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      tool_name: "read_file",
      call_id: "g-tool-1",
      args: { path: "b.ts" },
    }),
  );
  const gemToolCall = sink.events.find(
    (event) =>
      event.kind === "tool_call" && event.title === "Tool call: read_file",
  );
  assert.ok(gemToolCall);
  assert.ok(gemToolCall?.text.includes("b.ts"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      tool_id: "g-tool-1",
      output: "gemini tool output",
      status: "ok",
    }),
  );
  const gemToolResult = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool result: read_file",
  );
  assert.ok(gemToolResult);
  assert.ok(gemToolResult?.text.includes("gemini tool output"));

  parser.feedLine(
    JSON.stringify({
      type: "message",
      role: "assistant",
      content: "Gemini reply",
    }),
  );
  assert.equal(parser.finalMessage, "Gemini reply");
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "Gemini reply",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "result",
      result: "Gemini final",
      usage: {
        inputTokens: 5,
        outputTokens: 6,
        reasoning_tokens: 2,
        total_tokens: 13,
      },
    }),
  );
  assert.equal(parser.finalMessage, "Gemini final");
  assert.deepEqual(parser.usage, {
    input_tokens: 5,
    output_tokens: 6,
    reasoning_tokens: 2,
    total_tokens: 13,
  });
  assert.deepEqual(sink.usage, parser.usage);

  const errorSink = new FakeSink();
  const errorParser = new GeminiStreamParser(errorSink);
  errorParser.feedLine(
    JSON.stringify({ type: "error", message: "gemini failed" }),
  );
  assert.equal(errorParser.error, "gemini failed");
  assert.ok(
    errorSink.events.some(
      (event) => event.kind === "error" && event.text === "gemini failed",
    ),
  );
});

test("OpenCodeStreamParser extracts session, thinking, tools, message, errors, and usage", () => {
  const sink = new FakeSink();
  const parser = new OpenCodeStreamParser(sink);

  parser.feedLine(
    JSON.stringify({
      type: "text",
      sessionID: "opencode-sess-1",
      part: { type: "text", text: "OpenCode working" },
    }),
  );
  assert.equal(parser.sessionId, "opencode-sess-1");
  assert.equal(sink.sessionId, "opencode-sess-1");
  assert.equal(parser.finalMessage, "OpenCode working");
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "OpenCode working",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "reasoning",
      part: { type: "reasoning", text: "opencode thoughts" },
    }),
  );
  assert.ok(
    sink.events.some(
      (event) => event.kind === "thinking" && event.text === "opencode thoughts",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "tool",
      part: {
        type: "tool",
        tool: "write",
        callID: "oc-tool-1",
        state: { status: "running", input: { path: "c.ts" } },
      },
    }),
  );
  const ocToolCall = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: write",
  );
  assert.ok(ocToolCall);
  assert.ok(ocToolCall?.text.includes("c.ts"));

  parser.feedLine(
    JSON.stringify({
      type: "tool",
      part: {
        type: "tool",
        tool: "write",
        callID: "oc-tool-1",
        state: { status: "completed", input: { path: "c.ts" }, output: "wrote file" },
      },
    }),
  );
  const ocToolResult = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool result: write",
  );
  assert.ok(ocToolResult);
  assert.ok(ocToolResult?.text.includes("wrote file"));

  parser.feedLine(
    JSON.stringify({
      type: "step_finish",
      part: {
        tokens: {
          input_tokens: 8,
          output_tokens: 4,
          reasoning_tokens: 1,
          total_tokens: 13,
        },
      },
    }),
  );
  assert.deepEqual(parser.usage, {
    input_tokens: 8,
    output_tokens: 4,
    reasoning_tokens: 1,
    total_tokens: 13,
  });
  assert.deepEqual(sink.usage, parser.usage);

  parser.feedLine(
    JSON.stringify({
      type: "result",
      part: { type: "text", text: "OpenCode final" },
    }),
  );
  assert.equal(parser.finalMessage, "OpenCode final");

  const errorSink = new FakeSink();
  const errorParser = new OpenCodeStreamParser(errorSink);
  errorParser.feedLine(
    JSON.stringify({ type: "error", message: "opencode failed" }),
  );
  assert.equal(errorParser.error, "opencode failed");
  assert.ok(
    errorSink.events.some(
      (event) => event.kind === "error" && event.text === "opencode failed",
    ),
  );
});

test("CustomStreamParser and TextStreamParser extract events, errors, and usage", () => {
  const sink = new FakeSink();
  const parser = new CustomStreamParser(sink);

  parser.feedLine(
    JSON.stringify({ type: "session", session_id: "custom-sess-1" }),
  );
  assert.equal(parser.sessionId, "custom-sess-1");
  assert.equal(sink.sessionId, "custom-sess-1");

  parser.feedLine(JSON.stringify({ type: "thinking", text: "custom thinking" }));
  assert.ok(
    sink.events.some(
      (event) => event.kind === "thinking" && event.text === "custom thinking",
    ),
  );

  parser.feedLine(
    JSON.stringify({
      type: "tool_call",
      call_id: "ct-1",
      name: "grep",
      args: { pattern: "foo" },
    }),
  );
  const customToolCall = sink.events.find(
    (event) => event.kind === "tool_call" && event.title === "Tool call: grep",
  );
  assert.ok(customToolCall);
  assert.ok(customToolCall?.text.includes("foo"));

  parser.feedLine(
    JSON.stringify({
      type: "tool_result",
      tool: "grep",
      call_id: "ct-1",
      output: "matched line",
    }),
  );
  const customToolResult = sink.events.find(
    (event) =>
      event.kind === "tool_result" && event.title === "Tool result: grep",
  );
  assert.ok(customToolResult);
  assert.ok(customToolResult?.text.includes("matched line"));

  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      text: "custom answer",
      usage: {
        input_tokens: 9,
        output_tokens: 3,
        reasoning_tokens: 2,
        total_tokens: 14,
      },
    }),
  );
  assert.equal(parser.finalMessage, "custom answer");
  assert.deepEqual(parser.usage, {
    input_tokens: 9,
    output_tokens: 3,
    reasoning_tokens: 2,
    total_tokens: 14,
  });
  assert.deepEqual(sink.usage, parser.usage);
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "custom answer",
    ),
  );

  const errorSink = new FakeSink();
  const errorParser = new CustomStreamParser(errorSink);
  errorParser.feedLine(
    JSON.stringify({ type: "error", message: "custom failed" }),
  );
  assert.equal(errorParser.error, "custom failed");
  assert.ok(
    errorSink.events.some(
      (event) => event.kind === "error" && event.text === "custom failed",
    ),
  );

  const textSink = new FakeSink();
  const textParser = new TextStreamParser(textSink);
  textParser.feedLine("line one");
  textParser.feedLine("line two");
  textParser.finalize();
  assert.equal(textParser.finalMessage, "line one\nline two");
  assert.ok(
    textSink.events.some(
      (event) =>
        event.kind === "message" &&
        event.title === "Output" &&
        event.text === "line one\nline two",
    ),
  );
});

// ---------------------------------------------------------------------------
// 3. ListHarnesses secret redaction
// ---------------------------------------------------------------------------

test("ListHarnesses lists enabled harnesses/models/defaults and never leaks env secrets", async () => {
  const dir = tmpDir("harnesses-list-");
  const configPath = path.join(dir, "config.json");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };

  const piSecret = ["local", "pi", "token", "alpha"].join("-");
  const apiSecret = ["local", "api", "key", "beta"].join("-");
  const anotherSecret = ["local", "other", "token", "gamma"].join("-");
  const config = defaultUserConfig(env);
  config.maxWorkers = 3;
  config.harnesses.claude = {
    id: "claude",
    type: "claude",
    displayName: "Claude Code",
    enabled: true,
  };
  config.harnesses.pi = {
    ...config.harnesses.pi!,
    env: { PI_SECRET_TOKEN: piSecret },
  };
  config.harnesses["custom-secret"] = {
    id: "custom-secret",
    type: "custom",
    displayName: "Custom Secret",
    enabled: true,
    command: process.execPath,
    extraArgs: ["--flag"],
    env: {
      API_KEY: apiSecret,
      ANOTHER_SECRET: anotherSecret,
    },
  };
  saveUserConfig(config, { configPath, env });

  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const result = await callTool(server, 1, "ListHarnesses");
    assert.notEqual(result.isError, true);
    const structured = result.structuredContent as Record<string, any>;
    assert.equal(structured.maxWorkers, 3);
    assert.equal(structured.defaultExecutionProfile, "codex-default");
    assert.equal(structured.defaultAdvisorProfile, "claude-opus");
    assert.equal(structured.defaultSandbox, "workspace-write");
    assert.equal(structured.policy.delegationMode, "on-demand");
    assert.equal(structured.policy.advisorReviewMode, "selective");
    assert.deepEqual(structured.policy, config.policy);
    assert.equal(structured.policy.advisorMaxRetries, 1);
    assert.equal(structured.policy.skipFrontend, true);
    assert.equal(structured.policy.enableParallel, true);

    const harnesses = structured.harnesses as Array<Record<string, any>>;
    const ids = harnesses.map((harness) => harness.id);
    assert.ok(ids.includes("pi"));
    assert.ok(ids.includes("codex"));
    assert.ok(ids.includes("claude"));
    assert.ok(ids.includes("custom-secret"));
    assert.ok(!ids.includes("gemini"));
    assert.ok(!ids.includes("opencode"));

    const custom = harnesses.find((harness) => harness.id === "custom-secret");
    assert.ok(custom);
    assert.equal(custom?.displayName, "Custom Secret");
    assert.equal(custom?.type, "custom");
    assert.equal(custom?.enabled, true);
    for (const harness of harnesses) {
      assert.deepEqual(
        Object.keys(harness).sort(),
        ["displayName", "enabled", "id", "type"],
        `harness ${harness.id} must expose only safe discovery fields`,
      );
      for (const forbidden of [
        "env",
        "command",
        "extraArgs",
        "argsTemplate",
        "resumeArgsTemplate",
        "promptMode",
        "outputMode",
      ]) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(harness, forbidden),
          false,
          `harness ${harness.id} must not expose ${forbidden}`,
        );
      }
    }

    const models = structured.models as Array<Record<string, any>>;
    const enabledSet = new Set(ids);
    const expectedEnabledModels = DEFAULT_MODELS.filter((m) =>
      enabledSet.has(m.harness),
    );
    assert.equal(models.length, expectedEnabledModels.length);
    for (const model of models) {
      assert.ok(
        enabledSet.has(model.harness),
        `ListHarnesses must not return models for disabled harness ${model.harness}`,
      );
    }
    const codexDefault = models.find((model) => model.id === "codex-default");
    assert.ok(codexDefault);
    assert.equal(codexDefault?.harness, "codex");
    assert.equal(codexDefault?.model, "gpt-5.4");
    assert.equal(codexDefault?.role, "both");
    assert.equal(codexDefault?.defaultEffort, "medium");
    assert.deepEqual(codexDefault?.allowedEfforts, codexDefault?.supportedEfforts);
    assert.deepEqual(codexDefault?.userGatedEfforts, ["max", "ultra", "persistent"]);
    assert.ok(codexDefault?.aliases.includes("gpt-5.4"));
    assert.ok(codexDefault?.supportedEfforts.includes("persistent"));

    const serialized = JSON.stringify(result);
    const text = result.content[0].text as string;
    for (const secret of [piSecret, apiSecret, anotherSecret]) {
      assert.ok(
        !serialized.includes(secret),
        `serialized response leaked secret ${secret}`,
      );
      assert.ok(!text.includes(secret), `text output leaked secret ${secret}`);
    }
    assert.equal(/"env"\s*:/.test(text), false);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. app_probe_harnesses
// ---------------------------------------------------------------------------

test("app_probe_harnesses reports configured and missing commands", async () => {
  const dir = tmpDir("harnesses-probe-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const missingCommand = path.join(dir, "definitely-missing-cli");

  const config = defaultUserConfig(env);
  config.harnesses = {
    "probe-ok": {
      id: "probe-ok",
      type: "custom",
      displayName: "Probe OK",
      enabled: true,
      command: process.execPath,
    },
    "probe-missing": {
      id: "probe-missing",
      type: "custom",
      displayName: "Probe Missing",
      enabled: false,
      command: missingCommand,
    },
  };
  config.models = [
    {
      id: "probe-model",
      label: "Probe Model",
      harness: "probe-ok",
      model: "probe-model",
      role: "both",
    },
  ];
  config.defaultExecutionProfile = "probe-model";
  config.defaultAdvisorProfile = "probe-model";
  saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });

  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const allResult = await callTool(server, 1, "app_probe_harnesses", {});
    assert.notEqual(allResult.isError, true);
    const probes = allResult.structuredContent.probes as Array<
      Record<string, any>
    >;
    assert.equal(probes.length, 1, "default probe must only include enabled harnesses");

    const ok = probes.find((probe) => probe.id === "probe-ok");
    assert.ok(ok);
    assert.equal(ok?.installed, true);
    assert.equal(ok?.enabled, true);
    assert.equal(ok?.error, null);
    assert.ok(ok?.resolvedPath);
    assert.equal(
      fs.realpathSync(ok?.resolvedPath as string),
      fs.realpathSync(process.execPath),
    );
    assert.match(String(ok?.version), /^v?\d+\./);

    const withDisabled = await callTool(server, 1, "app_probe_harnesses", {
      include_disabled: true,
    });
    const allProbes = withDisabled.structuredContent.probes as Array<
      Record<string, any>
    >;
    assert.equal(allProbes.length, 2);
    const missing = allProbes.find((probe) => probe.id === "probe-missing");
    assert.ok(missing);
    assert.equal(missing?.installed, false);
    assert.equal(missing?.enabled, false);
    assert.equal(missing?.resolvedPath, null);
    assert.equal(missing?.version, null);
    assert.match(String(missing?.error), /was not found/);

    const filtered = await callTool(server, 2, "app_probe_harnesses", {
      harness_ids: ["probe-missing", "ghost-harness"],
    });
    const filteredProbes = filtered.structuredContent.probes as Array<
      Record<string, any>
    >;
    assert.equal(filteredProbes.length, 2);
    assert.equal(filteredProbes[0]?.id, "probe-missing");
    assert.equal(filteredProbes[0]?.installed, false);
    assert.equal(filteredProbes[1]?.id, "ghost-harness");
    assert.equal(filteredProbes[1]?.installed, false);
    assert.match(
      String(filteredProbes[1]?.error),
      /Unknown harness id 'ghost-harness'/,
    );
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. app_worktree_action diff/remove and path boundary rejection
// ---------------------------------------------------------------------------

test("app_worktree_action diffs/removes tracked temp worktrees and rejects paths outside harnesses-worktrees", async (t) => {
  const gitCheck = spawnSync("git", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (gitCheck.error || gitCheck.status !== 0) {
    t.skip("git is not available");
    return;
  }

  const dir = tmpDir("harnesses-worktree-action-");
  const repo = tmpDir("harnesses-worktree-repo-");
  const outside = tmpDir("harnesses-worktree-outside-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  let worktree: string | null = null;
  try {
    const runGit = (args: string[], cwd?: string) =>
      spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });

    assert.equal(runGit(["init"], repo).status, 0);
    assert.equal(
      runGit(["config", "user.email", "test@example.com"], repo).status,
      0,
    );
    assert.equal(runGit(["config", "user.name", "Test"], repo).status, 0);
    fs.writeFileSync(path.join(repo, "src.txt"), "before\n", "utf8");
    assert.equal(runGit(["add", "src.txt"], repo).status, 0);
    assert.equal(
      runGit(["commit", "-m", "initial commit"], repo).status,
      0,
    );

    worktree = createTempWorktree(repo);
    assert.equal(isWithinWorktreeRoot(worktree), true);
    assert.equal(
      path.dirname(path.resolve(worktree)),
      path.resolve(getWorktreeRoot()),
    );
    fs.writeFileSync(path.join(worktree, "src.txt"), "after\n", "utf8");

    const job = server.manager.createJob({
      prompt: "worktree task",
      label: "worktree-job",
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: "high",
      workdir: repo,
      worktree,
    });
    job.status = "done";
    job.finished_at_ms = Date.now();

    const diff = await callTool(server, 1, "app_worktree_action", {
      job_id: job.job_id,
      action: "diff",
    });
    assert.notEqual(diff.isError, true);
    const diffData = diff.structuredContent as Record<string, any>;
    assert.equal(diffData.action, "diff");
    assert.equal(diffData.job_id, job.job_id);
    assert.equal(diffData.worktree, path.resolve(worktree));
    assert.equal(diffData.truncated, false);
    assert.match(String(diffData.status), /src\.txt/);
    assert.match(String(diffData.diff_stat), /src\.txt/);
    assert.match(String(diffData.diff), /-before/);
    assert.match(String(diffData.diff), /\+after/);

    const removed = await callTool(server, 2, "app_worktree_action", {
      job_id: job.job_id,
      action: "remove",
    });
    assert.notEqual(removed.isError, true);
    const removedData = removed.structuredContent as Record<string, any>;
    assert.equal(removedData.action, "remove");
    assert.equal(removedData.removed, true);
    assert.equal(removedData.worktree, path.resolve(worktree));
    assert.equal(fs.existsSync(worktree), false);
    assert.equal(job.worktree, null);
    assert.ok(
      job.events.some((event) => event.title === "Worktree removed"),
      "removal should be recorded in job events",
    );
    worktree = null;

    // Path strictly outside harnesses-worktrees/ must be rejected for both actions.
    const marker = path.join(outside, "marker.txt");
    fs.writeFileSync(marker, "keep me", "utf8");
    const outsideJob = server.manager.createJob({
      prompt: "outside worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: outside,
    });
    for (const action of ["diff", "remove"] as const) {
      const refused = await callTool(server, action === "diff" ? 3 : 4, "app_worktree_action", {
        job_id: outsideJob.job_id,
        action,
      });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /Refusing worktree action/);
      assert.match(refused.content[0].text, /outside/);
    }
    assert.equal(fs.existsSync(outside), true);
    assert.equal(fs.existsSync(marker), true);

    // Prefix-sibling and traversal paths must also be rejected.
    const root = getWorktreeRoot();
    const siblingJob = server.manager.createJob({
      prompt: "sibling worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: path.join(`${root}-evil`, "escape"),
    });
    const sibling = await callTool(server, 5, "app_worktree_action", {
      job_id: siblingJob.job_id,
      action: "diff",
    });
    assert.equal(sibling.isError, true);
    assert.match(sibling.content[0].text, /Refusing worktree action/);

    const traversalJob = server.manager.createJob({
      prompt: "traversal worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: path.join(root, "..", "escape-outside"),
    });
    const traversal = await callTool(server, 6, "app_worktree_action", {
      job_id: traversalJob.job_id,
      action: "remove",
    });
    assert.equal(traversal.isError, true);
    assert.match(traversal.content[0].text, /Refusing worktree action/);
    assert.equal(fs.existsSync(outside), true);

    // Job without a tracked worktree and unknown job ids are rejected.
    const noWorktreeJob = server.manager.createJob({
      prompt: "no worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    const untracked = await callTool(server, 7, "app_worktree_action", {
      job_id: noWorktreeJob.job_id,
      action: "diff",
    });
    assert.equal(untracked.isError, true);
    assert.match(untracked.content[0].text, /no tracked worktree/);

    const unknownJob = await callTool(server, 8, "app_worktree_action", {
      job_id: "missing-job",
      action: "remove",
    });
    assert.equal(unknownJob.isError, true);
    assert.match(unknownJob.content[0].text, /Job not found/);

    // Direct boundary helper checks (fail-closed when paths do not exist).
    assert.equal(isWithinWorktreeRoot(root), false);
    assert.equal(
      isWithinWorktreeRoot(path.join(root, "repo-abc123")),
      false,
    );
    fs.mkdirSync(root, { recursive: true });
    const realChild = path.join(root, `real-child-${process.pid}`);
    fs.mkdirSync(realChild, { recursive: true });
    try {
      assert.equal(isWithinWorktreeRoot(realChild), true);
      assert.equal(
        isWithinWorktreeRoot(path.join(`${root}-evil`, "repo-abc123")),
        false,
      );
      assert.equal(
        isWithinWorktreeRoot(path.join(root, "..", "repo-abc123")),
        false,
      );
    } finally {
      fs.rmSync(realChild, { recursive: true, force: true });
    }
  } finally {
    server.shutdown();
    if (worktree && fs.existsSync(worktree)) {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. History persistence and reload
// ---------------------------------------------------------------------------

test("finished jobs persist to history.json and reload on a fresh OrchestratorServer with from_history", async () => {
  const dir = tmpDir("harnesses-history-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env });
  let jobId = "";
  try {
    const job = server.manager.createJob({
      prompt: "remember this task",
      label: "history-job",
      backend: "pi",
      harness_id: "pi",
      profile_id: "history-profile",
      model: "magpie/deepseek-flash",
      reasoning_effort: "high",
      workdir: process.cwd(),
      worktree: null,
    });
    jobId = job.job_id;
    await server.manager.startJob(
      job,
      fakePiPrep(piCompletionScript("history output", "history-session-1")),
    );
    assert.equal(job.status, "done");
    assert.equal(job.final_output, "history output");
    assert.equal(server.manager.sessions.get("history-session-1")?.profile_id, "history-profile");
    assert.equal(job.session_id, "history-session-1");

    server.shutdown();
    const historyPath = path.join(dir, HISTORY_FILENAME);
    assert.equal(fs.existsSync(historyPath), true);
    const persisted = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    assert.equal(persisted.version, 1);
    assert.ok(Array.isArray(persisted.jobs));
    const savedJob = persisted.jobs.find(
      (entry: { job_id: string }) => entry.job_id === jobId,
    );
    assert.ok(savedJob, "finished job must be saved to history.json");
    assert.equal(savedJob.profile_id, "history-profile");
    assert.equal(savedJob.final_output, "history output");
    assert.equal(savedJob.prompt, "remember this task");
    assert.equal(savedJob.session_id, "history-session-1");
    assert.ok(Array.isArray(savedJob.events));
  } finally {
    server.shutdown();
  }

  const fresh = new OrchestratorServer({ env });
  try {
    const restored = fresh.manager.get(jobId);
    assert.ok(restored, "fresh server should reload history");
    assert.equal(restored?.from_history, true);
    assert.equal(restored?.profile_id, "history-profile");
    assert.equal(fresh.manager.sessions.get("history-session-1")?.profile_id, "history-profile");
    assert.equal(restored?.status, "done");
    assert.equal(restored?.final_output, "history output");
    assert.equal(restored?.prompt, "remember this task");
    assert.equal(restored?.session_id, "history-session-1");
    assert.equal(restored?.label, "history-job");
    assert.equal(restored?.summary().from_history, true);
    assert.ok((restored?.events.length ?? 0) > 0);

    const status = await callTool(fresh, 1, "CheckTasks", {
      job_ids: [jobId],
    });
    const jobs = status.structuredContent.jobs as Array<Record<string, any>>;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]?.job_id, jobId);
    assert.equal(jobs[0]?.from_history, true);

    const detail = await callTool(fresh, 2, "app_get_job", { job_id: jobId });
    assert.equal(detail.structuredContent.job.from_history, true);
    assert.equal(detail.structuredContent.job.final_output, "history output");
  } finally {
    fresh.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history persistence is bounded and respects persistHistory: false", async () => {
  // Bounded history entries.
  const boundedDir = tmpDir("harnesses-history-bounded-");
  let now = 1_000;
  const historyPath = path.join(boundedDir, HISTORY_FILENAME);
  try {
    const store = new HistoryStore({
      path: historyPath,
      maxEntries: 2,
      debounceMs: 0,
    });
    const manager = new JobManager({
      env: {},
      maxWorkers: 1,
      now: () => now,
      history: store,
      maxHistoryJobs: 2,
      isHistoryEnabled: () => true,
    });
    const ids: string[] = [];
    for (const prompt of ["one", "two", "three"]) {
      now += 100;
      const job = manager.createJob({
        prompt,
        label: null,
        backend: "pi",
        harness_id: "pi",
        model: "magpie/deepseek-flash",
        reasoning_effort: null,
        workdir: null,
        worktree: null,
      });
      now += 100;
      job.status = "done";
      job.finished_at_ms = now;
      job.final_output = `output ${prompt}`;
      ids.push(job.job_id);
    }
    manager.persistHistorySoon();
    store.flush();

    assert.equal(fs.existsSync(historyPath), true);
    const onDisk = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    assert.equal(onDisk.jobs.length, 2);
    const loaded = store.load();
    assert.equal(loaded.length, 2);
    const loadedIds = loaded.map((snapshot) => snapshot.job_id);
    assert.equal(loadedIds.includes(ids[2]!), true);
    assert.equal(loadedIds.includes(ids[1]!), true);
    assert.equal(loadedIds.includes(ids[0]!), false);

    // Fresh JobManager also loads a bounded number of entries.
    const freshStore = new HistoryStore({
      path: historyPath,
      maxEntries: 2,
    });
    const freshManager = new JobManager({
      env: {},
      maxWorkers: 1,
      maxStoredJobs: 2,
      history: freshStore,
      isHistoryEnabled: () => true,
    });
    const restoredCount = freshManager.loadHistory(freshStore.load());
    assert.equal(restoredCount, 2);
    assert.equal(freshManager.size, 2);
    for (const summary of freshManager.listSummaries()) {
      assert.equal(summary.from_history, true);
    }
  } finally {
    fs.rmSync(boundedDir, { recursive: true, force: true });
  }

  // persistHistory: false prevents both writes and reloads.
  const noPersistDir = tmpDir("harnesses-history-nopersist-");
  const env = { ...process.env, HARNESSES_DATA_DIR: noPersistDir };
  const config = defaultUserConfig(env);
  config.persistHistory = false;
  saveUserConfig(config, {
    configPath: path.join(noPersistDir, "config.json"),
    env,
  });
  const noPersistHistoryPath = path.join(noPersistDir, HISTORY_FILENAME);
  const server = new OrchestratorServer({ env });
  try {
    const job = server.manager.createJob({
      prompt: "do not persist",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: process.cwd(),
      worktree: null,
    });
    await server.manager.startJob(
      job,
      fakePiPrep(piCompletionScript("not stored")),
    );
    assert.equal(job.status, "done");
    server.manager.flushHistory();
    assert.equal(fs.existsSync(noPersistHistoryPath), false);

    const snapshot: JobSnapshot = {
      job_id: "old-history-job",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      status: "done",
      workdir: null,
      worktree: null,
      session_id: null,
      prompt_preview: "old",
      started_at_ms: 1,
      finished_at_ms: 2,
      elapsed_seconds: 0.001,
      event_count: 0,
      last_activity: "Completed",
      usage: null,
      prompt: "old prompt",
      final_output: "old output",
      error: null,
      events: [],
    };
    fs.writeFileSync(
      noPersistHistoryPath,
      `${JSON.stringify({ version: 1, updated_at_ms: Date.now(), jobs: [snapshot] })}\n`,
      "utf8",
    );
    const serializedBefore = fs.readFileSync(noPersistHistoryPath, "utf8");

    const fresh = new OrchestratorServer({ env });
    try {
      assert.equal(fresh.manager.get("old-history-job"), undefined);
      assert.equal(fresh.manager.size, 0);
      const another = fresh.manager.createJob({
        prompt: "still no persist",
        label: null,
        backend: "pi",
        harness_id: "pi",
        model: "magpie/deepseek-flash",
        reasoning_effort: null,
        workdir: process.cwd(),
        worktree: null,
      });
      await fresh.manager.startJob(
        another,
        fakePiPrep(piCompletionScript("ignored")),
      );
      fresh.shutdown();
      assert.equal(
        fs.readFileSync(noPersistHistoryPath, "utf8"),
        serializedBefore,
        "persistHistory: false must not overwrite existing history.json",
      );
    } finally {
      fresh.shutdown();
    }
  } finally {
    server.shutdown();
    fs.rmSync(noPersistDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Security & correctness review regressions (P1/P2 fixes)
// ---------------------------------------------------------------------------

function makeHistorySnapshot(
  jobId: string,
  time: number,
  patch: Partial<JobSnapshot> = {},
): JobSnapshot {
  return {
    job_id: jobId,
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    status: "done",
    workdir: null,
    worktree: null,
    session_id: null,
    prompt_preview: `prompt ${jobId}`,
    started_at_ms: time - 1,
    finished_at_ms: time,
    elapsed_seconds: 0.001,
    event_count: 0,
    last_activity: "Completed",
    usage: null,
    prompt: `prompt ${jobId}`,
    final_output: `output ${jobId}`,
    error: null,
    events: [],
    ...patch,
  };
}

test("Windows unresolved .cmd/.bat shims are rejected instead of invoking cmd.exe", { skip: process.platform !== "win32" }, () => {
  const dir = tmpDir("harnesses-unresolved-shim-");
  try {
    const rawShim = path.join(dir, "unsafe.cmd");
    fs.writeFileSync(rawShim, "@echo off\r\necho %1\r\n", "utf8");
    assert.equal(resolveWindowsShim(rawShim, [], process.env), null);
    assert.throws(
      () =>
        spawnProcess([rawShim, "a&b"], {
          stdio: "ignore",
          env: process.env,
          windowsHide: true,
        }),
      /Refusing to execute Windows command shim|native binary|JS entrypoint/i,
    );
    const harness: HarnessConfig = {
      id: "custom-shim",
      type: "custom",
      displayName: "Custom Shim",
      enabled: true,
      command: rawShim,
      argsTemplate: ["{{prompt}}"],
    };
    assert.throws(
      () => findCustomCommand(harness, process.env),
      /Refusing to execute Windows command shim|native binary|JS entrypoint/i,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode and Gemini reject unsupported sandbox modes honestly", () => {
  const config = customTestConfig();
  for (const sandbox of ["read-only", "workspace-write"] as const) {
    assert.throws(
      () => buildOpencodeArgs({ model: "m", sandbox }),
      /OpenCode CLI does not support or enforce sandbox/,
    );
    assert.throws(
      () =>
        prepareExec(
          {
            prompt: "x",
            harness: "opencode",
            model: "opencode-default",
            sandbox,
          },
          {},
          config,
        ),
      /OpenCode CLI does not support or enforce sandbox/,
    );
  }
  assert.throws(
    () => buildGeminiArgs({ model: "m", sandbox: "read-only" }),
    /Gemini CLI does not safely enforce sandbox 'read-only'/,
  );
  assert.throws(
    () =>
      prepareExec(
        {
          prompt: "x",
          harness: "gemini",
          model: "gemini-pro",
          sandbox: "read-only",
        },
        {},
        config,
      ),
    /Gemini CLI does not safely enforce sandbox 'read-only'/,
  );
  assert.throws(
    () => buildGeminiArgs({ model: "m", sandbox: "unknown-mode" }),
    /Gemini CLI does not support sandbox/,
  );
});

test("app_worktree_action fails closed when realpath cannot resolve or escapes the root", async () => {
  const dir = tmpDir("harnesses-worktree-realpath-");
  const outside = tmpDir("harnesses-worktree-realpath-out-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  const root = getWorktreeRoot();
  const link = path.join(root, `escape-link-${process.pid}-${Date.now()}`);
  let linkCreated = false;
  try {
    const missing = path.join(root, `missing-${process.pid}-${Date.now()}`);
    assert.equal(isWithinWorktreeRoot(missing, root), false);
    const missingJob = server.manager.createJob({
      prompt: "missing worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: missing,
    });
    const missingResult = await callTool(server, 1, "app_worktree_action", {
      job_id: missingJob.job_id,
      action: "diff",
    });
    assert.equal(missingResult.isError, true);
    assert.match(missingResult.content[0].text, /Refusing worktree action/);

    fs.mkdirSync(root, { recursive: true });
    try {
      fs.symlinkSync(
        outside,
        link,
        process.platform === "win32" ? "junction" : "dir",
      );
      linkCreated = true;
    } catch {
      // Symlink creation may require privileges on Windows; fail-closed missing
      // coverage above still exercises the realpath failure path.
    }
    if (linkCreated) {
      assert.equal(isWithinWorktreeRoot(link, root), false);
      const linkJob = server.manager.createJob({
        prompt: "symlink worktree",
        label: null,
        backend: "pi",
        model: "magpie/deepseek-flash",
        reasoning_effort: null,
        workdir: outside,
        worktree: link,
      });
      const linkResult = await callTool(server, 2, "app_worktree_action", {
        job_id: linkJob.job_id,
        action: "remove",
      });
      assert.equal(linkResult.isError, true);
      assert.match(linkResult.content[0].text, /Refusing worktree action/);
    }
  } finally {
    server.shutdown();
    if (linkCreated) {
      try {
        fs.unlinkSync(link);
      } catch {
        try {
          fs.rmdirSync(link);
        } catch {
          // ignore cleanup failure
        }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("config and history writes use private permissions where supported", () => {
  const baseDir = tmpDir("harnesses-perms-");
  try {
    const dataDir = path.join(baseDir, "data");
    const configPath = path.join(dataDir, "config.json");
    saveUserConfig(defaultUserConfig({}), { configPath });
    const historyPath = path.join(dataDir, HISTORY_FILENAME);
    const store = new HistoryStore({ path: historyPath, debounceMs: 0 });
    store.schedule([makeHistorySnapshot("perm-job", 100)]);
    store.flush();
    assert.equal(fs.existsSync(configPath), true);
    assert.equal(fs.existsSync(historyPath), true);
    assert.deepEqual(
      fs.readdirSync(dataDir).sort(),
      ["config.json", "history.json"],
    );
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(historyPath).mode & 0o777, 0o600);
    }
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("history snapshots redact harness.env secrets before persistence", async () => {
  const dir = tmpDir("harnesses-history-redact-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const secret = ["very", "secret", "token", "value"].join("-");
  const config = defaultUserConfig(env);
  config.harnesses.pi = {
    ...config.harnesses.pi!,
    env: { API_TOKEN: secret },
  };
  saveUserConfig(config, {
    configPath: path.join(dir, "config.json"),
    env,
  });
  const server = new OrchestratorServer({ env });
  try {
    const job = server.manager.createJob({
      prompt: `prompt contains ${secret}`,
      label: "redaction-job",
      backend: "pi",
      harness_id: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: process.cwd(),
      worktree: null,
    });
    await server.manager.startJob(
      job,
      fakePiPrep(piCompletionScript(`output contains ${secret}`)),
    );
    assert.equal(job.status, "done");
    server.shutdown();
    const historyPath = path.join(dir, HISTORY_FILENAME);
    assert.equal(fs.existsSync(historyPath), true);
    const raw = fs.readFileSync(historyPath, "utf8");
    assert.equal(raw.includes(secret), false);
    assert.ok(raw.includes("[REDACTED]"));
    const parsed = JSON.parse(raw);
    const saved = parsed.jobs.find(
      (entry: { job_id: string }) => entry.job_id === job.job_id,
    );
    assert.ok(saved);
    assert.equal(saved.prompt.includes(secret), false);
    assert.equal(saved.final_output.includes(secret), false);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("queued history flush is dropped if persistence is disabled before flush", () => {
  const dir = tmpDir("harnesses-history-flush-guard-");
  const historyPath = path.join(dir, HISTORY_FILENAME);
  try {
    let enabled = true;
    const store = new HistoryStore({
      path: historyPath,
      debounceMs: 60_000,
      isEnabled: () => enabled,
    });
    store.schedule([makeHistorySnapshot("guarded-job", 100)]);
    enabled = false;
    store.flush();
    assert.equal(fs.existsSync(historyPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history flush merges other instances, updates/removes cleared jobs, sorts newest-first, and caps at 50", () => {
  const dir = tmpDir("harnesses-history-merge-");
  const historyPath = path.join(dir, HISTORY_FILENAME);
  try {
    fs.writeFileSync(
      historyPath,
      `${JSON.stringify({
        version: 1,
        updated_at_ms: 1,
        jobs: [
          makeHistorySnapshot("other-a", 100),
          makeHistorySnapshot("shared", 200, { final_output: "stale" }),
          makeHistorySnapshot("other-b", 300),
        ],
      })}\n`,
      "utf8",
    );
    const store = new HistoryStore({ path: historyPath, debounceMs: 0 });
    store.schedule([
      makeHistorySnapshot("shared", 250, { final_output: "fresh" }),
      makeHistorySnapshot("local-new", 400),
    ]);
    store.flush();
    const merged = JSON.parse(fs.readFileSync(historyPath, "utf8")).jobs as JobSnapshot[];
    assert.deepEqual(
      merged.map((job) => job.job_id),
      ["local-new", "other-b", "shared", "other-a"],
    );
    assert.equal(
      merged.find((job) => job.job_id === "shared")?.final_output,
      "fresh",
    );

    store.schedule([makeHistorySnapshot("local-new", 400)], ["shared"]);
    store.flush();
    const afterClear = JSON.parse(fs.readFileSync(historyPath, "utf8")).jobs as JobSnapshot[];
    assert.deepEqual(
      afterClear.map((job) => job.job_id),
      ["local-new", "other-b", "other-a"],
    );

    const capPath = path.join(dir, "cap-history.json");
    const capStore = new HistoryStore({
      path: capPath,
      maxEntries: 50,
      debounceMs: 0,
    });
    capStore.schedule(
      Array.from({ length: 60 }, (_entry, index) =>
        makeHistorySnapshot(`cap-${index}`, 1_000 + index),
      ),
    );
    capStore.flush();
    const capped = JSON.parse(fs.readFileSync(capPath, "utf8")).jobs as JobSnapshot[];
    assert.equal(capped.length, 50);
    assert.equal(capped[0]?.job_id, "cap-59");
    assert.equal(capped[49]?.job_id, "cap-10");

    const managerPath = path.join(dir, "manager-history.json");
    const managerStore = new HistoryStore({
      path: managerPath,
      debounceMs: 0,
    });
    const manager = new JobManager({
      env: {},
      maxWorkers: 1,
      history: managerStore,
      isHistoryEnabled: () => true,
    });
    const job = manager.createJob({
      prompt: "clear me",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    job.status = "done";
    job.finished_at_ms = Date.now();
    manager.persistHistorySoon();
    manager.flushHistory();
    assert.equal(
      (JSON.parse(fs.readFileSync(managerPath, "utf8")).jobs as JobSnapshot[])
        .length,
      1,
    );
    assert.equal(manager.clearFinished(), 1);
    manager.flushHistory();
    assert.equal(
      (JSON.parse(fs.readFileSync(managerPath, "utf8")).jobs as JobSnapshot[])
        .length,
      0,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic writes use unique temp files and ConfigStore.save re-reads a consistent snapshot", () => {
  const dir = tmpDir("harnesses-atomic-unique-");
  try {
    const configPath = path.join(dir, "config.json");
    const staleTmp = `${configPath}.tmp`;
    fs.writeFileSync(staleTmp, "stale", "utf8");
    const store = new ConfigStore({ configPath, dataDir: dir });
    const base = defaultUserConfig({});
    base.maxWorkers = 2;
    const originalRename = fs.renameSync;
    let injected = false;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      originalRename(from, to);
      if (!injected && String(to) === configPath) {
        injected = true;
        const other = defaultUserConfig({});
        other.maxWorkers = 4;
        fs.writeFileSync(
          configPath,
          `${JSON.stringify(other, null, 2)}\n`,
          "utf8",
        );
      }
    }) as typeof fs.renameSync;
    let returned: UserConfig;
    try {
      returned = store.save(base);
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(injected, true);
    assert.equal(returned.maxWorkers, 4);
    assert.equal(store.getConfig().maxWorkers, 4);
    assert.equal(store.reloadIfChanged(), false);
    assert.equal(
      JSON.parse(fs.readFileSync(configPath, "utf8")).maxWorkers,
      4,
    );
    assert.equal(fs.readFileSync(staleTmp, "utf8"), "stale");
    const leftoverUniqueTemp = fs
      .readdirSync(dir)
      .filter((name) => name !== "config.json.tmp" && /\.tmp$/.test(name));
    assert.deepEqual(leftoverUniqueTemp, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OrchestratorServer preserves explicit constructor maxWorkers until app_save_config", async () => {
  const dir = tmpDir("harnesses-maxworkers-pin-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const config = defaultUserConfig(env);
  config.maxWorkers = 4;
  saveUserConfig(config, {
    configPath: path.join(dir, "config.json"),
    env,
  });
  const server = new OrchestratorServer({
    env,
    disableHistory: true,
    maxWorkers: 2,
  });
  try {
    assert.equal(server.manager.semaphore.max, 2);
    await callTool(server, 1, "ListHarnesses");
    assert.equal(server.manager.semaphore.max, 2);
    const fetched = await callTool(server, 2, "app_get_config");
    const edited = fetched.structuredContent.config as UserConfig;
    edited.maxWorkers = 3;
    const saved = await callTool(server, 3, "app_save_config", {
      config: edited,
    });
    assert.notEqual(saved.isError, true);
    assert.equal(server.manager.semaphore.max, 3);
  } finally {
    server.shutdown();
  }

  const manager = new JobManager({ env: {}, maxWorkers: 2 });
  const managed = new OrchestratorServer({
    env,
    manager,
    disableHistory: true,
  });
  try {
    assert.equal(managed.manager.semaphore.max, 2);
    await callTool(managed, 1, "app_get_config");
    assert.equal(managed.manager.semaphore.max, 2);
  } finally {
    managed.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit harness without model resolves its own profile before defaultExecutionProfile", () => {
  const config = customTestConfig();
  const prep = prepareExec(
    { prompt: "hello claude", harness: "claude" },
    {},
    config,
  );
  assert.equal(prep.backend, "claude");
  assert.equal(prep.harness_id, "claude");
  assert.equal(prep.model, "sonnet");
  assert.ok(prep.createCommand(null).includes("sonnet"));

  const noProfileConfig = customTestConfig();
  noProfileConfig.models = noProfileConfig.models.filter(
    (profile) => profile.harness !== "custom-echo",
  );
  const direct = prepareExec(
    { prompt: "hello custom", harness: "custom-echo" },
    {},
    noProfileConfig,
  );
  assert.equal(direct.backend, "custom");
  assert.equal(direct.harness_id, "custom-echo");
  assert.equal(direct.model, "");
});

test("execution and advisor roles route RunTask/StartTask and honor dynamic config switches", async () => {
  const dir = tmpDir("harnesses-role-dispatch-");
  const configPath = path.join(dir, "config.json");
  const scriptPath = path.join(dir, "worker-ok.mjs");
  fs.writeFileSync(scriptPath, "process.stdout.write('ok\\n');\n", "utf8");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const config = defaultUserConfig(env);
  config.harnesses["role-exec"] = {
    id: "role-exec",
    type: "custom",
    displayName: "Role Exec",
    enabled: true,
    command: process.execPath,
    argsTemplate: [scriptPath, "{{prompt}}"],
    promptMode: "arg",
    outputMode: "text",
  };
  config.harnesses["role-advisor"] = {
    id: "role-advisor",
    type: "custom",
    displayName: "Role Advisor",
    enabled: true,
    command: process.execPath,
    argsTemplate: [scriptPath, "{{prompt}}"],
    promptMode: "arg",
    outputMode: "text",
  };
  config.models = [
    {
      id: "exec-profile",
      label: "Execution Profile",
      harness: "role-exec",
      model: "exec-model",
      role: "execution",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "high",
    },
    {
      id: "advisor-profile",
      label: "Advisor Profile",
      harness: "role-advisor",
      model: "advisor-model",
      role: "advisor",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
      defaultEffort: "xhigh",
    },
  ];
  config.defaultExecutionProfile = "exec-profile";
  config.defaultAdvisorProfile = "advisor-profile";
  saveUserConfig(config, { configPath, env });
  const loaded = loadUserConfig({}, configPath);

  // prepareExec priority: explicit model > explicit harness > role default.
  const execPrep = prepareExec({ prompt: "p", role: "execution" }, {}, loaded);
  assert.equal(execPrep.harness_id, "role-exec");
  assert.equal(execPrep.model, "exec-model");
  assert.equal(execPrep.reasoning_effort, "high");

  const advisorPrep = prepareExec({ prompt: "p", role: "advisor" }, {}, loaded);
  assert.equal(advisorPrep.harness_id, "role-advisor");
  assert.equal(advisorPrep.model, "advisor-model");
  assert.equal(advisorPrep.reasoning_effort, "xhigh");

  const omittedPrep = prepareExec({ prompt: "p" }, {}, loaded);
  assert.equal(omittedPrep.harness_id, "role-exec");
  assert.equal(omittedPrep.model, "exec-model");

  const explicitModelPrep = prepareExec(
    { prompt: "p", role: "execution", model: "advisor-profile" },
    {},
    loaded,
  );
  assert.equal(explicitModelPrep.harness_id, "role-advisor");
  assert.equal(explicitModelPrep.model, "advisor-model");
  assert.equal(explicitModelPrep.reasoning_effort, "xhigh");

  const explicitHarnessPrep = prepareExec(
    { prompt: "p", role: "advisor", harness: "role-exec" },
    {},
    loaded,
  );
  assert.equal(explicitHarnessPrep.harness_id, "role-exec");
  assert.equal(explicitHarnessPrep.model, "exec-model");
  assert.equal(explicitHarnessPrep.reasoning_effort, "high");

  const narrowConfig = structuredClone(loaded);
  narrowConfig.models.push({
    id: "narrow-advisor",
    label: "Narrow Advisor",
    harness: "role-advisor",
    model: "narrow-model",
    role: "advisor",
    supportedEfforts: ["low", "high"],
    allowedEfforts: ["high"],
  });
  narrowConfig.defaultAdvisorProfile = "narrow-advisor";
  for (const role of ["execution", "advisor"]) {
    const args = { prompt: "p", model: "narrow-advisor", role };
    assert.equal(prepareExec(args, {}, narrowConfig).reasoning_effort, "high");
    assert.throws(
      () => prepareExec({ ...args, reasoning_effort: "medium" }, {}, narrowConfig),
      /not allowed on 'narrow-advisor' \(allowed: high\)/,
    );
  }

  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const execResult = await callTool(server, 1, "RunTask", {
      prompt: "hello execution",
      role: "execution",
      workdir: dir,
    });
    assert.notEqual(execResult.isError, true, execResult.content?.[0]?.text);
    const execJob = execResult.structuredContent.job as Record<string, any>;
    assert.equal(execJob.harness_id, "role-exec");
    assert.equal(execJob.model, "exec-model");
    assert.equal(execJob.reasoning_effort, "high");

    const advisorResult = await callTool(server, 2, "RunTask", {
      prompt: "hello advisor",
      role: "advisor",
      workdir: dir,
    });
    assert.notEqual(advisorResult.isError, true, advisorResult.content?.[0]?.text);
    const advisorJob = advisorResult.structuredContent.job as Record<string, any>;
    assert.equal(advisorJob.harness_id, "role-advisor");
    assert.equal(advisorJob.model, "advisor-model");
    assert.equal(advisorJob.reasoning_effort, "xhigh");

    const defaultResult = await callTool(server, 3, "RunTask", {
      prompt: "hello default",
      workdir: dir,
    });
    assert.notEqual(defaultResult.isError, true, defaultResult.content?.[0]?.text);
    const defaultJob = defaultResult.structuredContent.job as Record<string, any>;
    assert.equal(defaultJob.harness_id, "role-exec");
    assert.equal(defaultJob.model, "exec-model");
    assert.equal(defaultJob.reasoning_effort, "high");

    const started = await callTool(server, 4, "StartTask", {
      prompt: "hello advisor async",
      role: "advisor",
      workdir: dir,
    });
    assert.notEqual(started.isError, true, started.content?.[0]?.text);
    const startedJob = started.structuredContent.job as Record<string, any>;
    assert.equal(startedJob.harness_id, "role-advisor");
    assert.equal(startedJob.model, "advisor-model");
    assert.equal(startedJob.reasoning_effort, "xhigh");
    await callTool(server, 5, "WaitTasks", {
      job_ids: [started.structuredContent.job_id],
      timeout_seconds: 10,
    });

    // Dynamically swap the execution and advisor defaults at runtime.
    const fetched = await callTool(server, 6, "app_get_config");
    const next = structuredClone(fetched.structuredContent.config) as UserConfig;
    next.defaultExecutionProfile = "advisor-profile";
    next.defaultAdvisorProfile = "exec-profile";
    next.models.find((model) => model.id === "exec-profile")!.defaultEffort = "low";
    next.models.find((model) => model.id === "advisor-profile")!.defaultEffort = "medium";
    const saved = await callTool(server, 7, "app_save_config", { config: next });
    assert.notEqual(saved.isError, true, saved.content?.[0]?.text);

    const switchedExec = await callTool(server, 8, "RunTask", {
      prompt: "hello switched execution",
      role: "execution",
      workdir: dir,
    });
    assert.notEqual(switchedExec.isError, true, switchedExec.content?.[0]?.text);
    const switchedExecJob = switchedExec.structuredContent.job as Record<string, any>;
    assert.equal(switchedExecJob.harness_id, "role-advisor");
    assert.equal(switchedExecJob.model, "advisor-model");
    assert.equal(switchedExecJob.reasoning_effort, "medium");

    const switchedAdvisor = await callTool(server, 9, "RunTask", {
      prompt: "hello switched advisor",
      role: "advisor",
      workdir: dir,
    });
    assert.notEqual(switchedAdvisor.isError, true, switchedAdvisor.content?.[0]?.text);
    const switchedAdvisorJob = switchedAdvisor.structuredContent.job as Record<string, any>;
    assert.equal(switchedAdvisorJob.harness_id, "role-exec");
    assert.equal(switchedAdvisorJob.model, "exec-model");
    assert.equal(switchedAdvisorJob.reasoning_effort, "low");

    const switchedStarted = await callTool(server, 10, "StartTask", {
      prompt: "hello switched advisor async",
      role: "advisor",
      workdir: dir,
    });
    assert.notEqual(switchedStarted.isError, true, switchedStarted.content?.[0]?.text);
    const switchedStartedJob = switchedStarted.structuredContent.job as Record<string, any>;
    assert.equal(switchedStartedJob.harness_id, "role-exec");
    assert.equal(switchedStartedJob.model, "exec-model");
    assert.equal(switchedStartedJob.reasoning_effort, "low");
    await callTool(server, 11, "WaitTasks", {
      job_ids: [switchedStarted.structuredContent.job_id],
      timeout_seconds: 10,
    });

    const invalidRole = await callTool(server, 12, "RunTask", {
      prompt: "hello invalid",
      role: "review",
      workdir: dir,
    });
    assert.equal(invalidRole.isError, true);
    assert.match(invalidRole.content[0].text, /role/i);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode omits -m for empty or default models and keeps it for real models", () => {
  for (const model of ["", "default", "DEFAULT"]) {
    const args = buildOpencodeArgs({
      model,
      sandbox: "danger-full-access",
    });
    assert.deepEqual(args.slice(0, 3), ["run", "--format", "json"]);
    assert.equal(args.includes("-m"), false);
  }
  const withModel = buildOpencodeArgs({
    model: "anthropic/claude-sonnet",
    sandbox: "danger-full-access",
  });
  const modelIndex = withModel.indexOf("-m");
  assert.ok(modelIndex >= 0);
  assert.equal(withModel[modelIndex + 1], "anthropic/claude-sonnet");
  const config = customTestConfig();
  const prep = prepareExec(
    {
      prompt: "hello opencode",
      harness: "opencode",
      sandbox: "danger-full-access",
    },
    {},
    config,
  );
  assert.equal(prep.createCommand(null).includes("-m"), false);
});

test("promptMode 'arg' is only accepted for custom harnesses", () => {
  const base = defaultUserConfig({});
  for (const type of ["pi", "codex", "claude", "gemini", "opencode"] as const) {
    const harness = {
      ...base.harnesses[type]!,
      promptMode: "arg" as const,
    };
    assert.throws(
      () =>
        validateUserConfig({
          ...base,
          harnesses: { ...base.harnesses, [type]: harness },
        }),
      /'arg' is only supported for custom harnesses/,
    );
  }
  const withCustom = validateUserConfig({
    ...base,
    harnesses: {
      ...base.harnesses,
      custom: {
        id: "custom",
        type: "custom",
        displayName: "Custom",
        enabled: true,
        command: "node",
        promptMode: "arg",
      },
    },
  });
  assert.equal(withCustom.harnesses.custom?.promptMode, "arg");
});

test("Gemini warning errors are nonfatal and custom result errors take precedence", () => {
  const geminiSink = new FakeSink();
  const gemini = new GeminiStreamParser(geminiSink);
  gemini.feedLine(
    JSON.stringify({
      type: "error",
      severity: "warning",
      message: "heads up warning",
    }),
  );
  assert.equal(gemini.error, "");
  assert.equal(
    geminiSink.events.some((event) => event.kind === "error"),
    false,
  );
  assert.ok(
    geminiSink.events.some((event) => event.text.includes("heads up warning")),
  );
  gemini.feedLine(JSON.stringify({ type: "result", result: "ok" }));
  assert.equal(gemini.error, "");
  assert.equal(gemini.finalMessage, "ok");

  const customSink = new FakeSink();
  const custom = new CustomStreamParser(customSink);
  custom.feedLine(
    JSON.stringify({ type: "result", text: "looks ok", error: "boom" }),
  );
  assert.equal(custom.error, "boom");
  assert.ok(
    customSink.events.some(
      (event) => event.kind === "error" && event.text === "boom",
    ),
  );
  const okSink = new FakeSink();
  const okParser = new CustomStreamParser(okSink);
  okParser.feedLine(JSON.stringify({ type: "result", text: "good" }));
  assert.equal(okParser.error, "");
  assert.equal(okParser.finalMessage, "good");
});
