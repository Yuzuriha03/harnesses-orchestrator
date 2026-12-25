import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MASKED_ENV_VALUE,
  collectHarnessEnvSecrets,
  defaultUserConfig,
  maskConfigEnvSecrets,
  restoreMaskedEnvSecrets,
  saveUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type UserConfig,
} from "../src/user-config.ts";
import {
  buildDshOverlayYaml,
  type DshOverlayOptions,
} from "../src/backends/dsh.ts";
import {
  CARD_RESOURCE_META,
  MONITOR_RESOURCE_META,
  monitorResourceDescriptor,
  workerCardResourceDescriptor,
} from "../src/html.ts";
import { TOOL_DEFINITIONS, getToolDefinition } from "../src/tool-definitions.ts";
import {
  HistoryStore,
  redactTextSecrets,
  redactSnapshotSecrets,
  type JobSnapshot,
} from "../src/history.ts";
import { JobManager } from "../src/jobs.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { SessionStore } from "../src/sessions.ts";
import { OrchestratorServer } from "../src/server.ts";
import { Job } from "../src/jobs.ts";
import { runPreparedJob } from "../src/runner.ts";
import type {
  JsonRpcResponse,
  PreparedRun,
  SandboxMode,
} from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

async function initServer(
  server: OrchestratorServer,
  capabilities: Record<string, unknown>,
  id = 1,
): Promise<JsonRpcResponse> {
  return asSingle(
    await server.handleMessage({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities,
        clientInfo: { name: "test-client", version: "1.0" },
      },
    }),
  );
}

function makeCodexConfig(env: NodeJS.ProcessEnv): UserConfig {
  const config = defaultUserConfig(env);
  config.harnesses.codex!.command = process.execPath;
  config.harnesses.claude!.command = process.execPath;
  return validateUserConfig(config);
}

function isolatedEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dir,
    ...extra,
  };
  delete env.HARNESSES_CONFIG_PATH;
  return env;
}

// ---------------------------------------------------------------------------
// B-1 & M-4: safe default sandbox and visibility
// ---------------------------------------------------------------------------

test("B-1: default sandbox is workspace-write and advisor defaults read-only with explicit overrides", () => {
  const env = {};
  const defaults = defaultUserConfig(env);
  assert.equal(defaults.defaultSandbox, "workspace-write");
  assert.ok(defaults.defaultExecutionProfile);
  assert.ok(defaults.defaultAdvisorProfile);
  assert.equal(defaults.harnesses.codex?.enabled, true);
  assert.equal(defaults.harnesses.claude?.enabled, true);

  const config = makeCodexConfig(env);
  const execPrep = prepareExec(
    { prompt: "do work", harness: "codex", model: "codex-default" },
    env,
    config,
  );
  assert.equal(execPrep.sandbox, "workspace-write");

  const advisorPrep = prepareExec(
    { prompt: "review", harness: "codex", model: "codex-default", role: "advisor" },
    env,
    config,
  );
  assert.equal(advisorPrep.sandbox, "read-only");

  const explicitPrep = prepareExec(
    {
      prompt: "review",
      harness: "codex",
      model: "codex-default",
      role: "advisor",
      sandbox: "danger-full-access",
    },
    env,
    config,
  );
  assert.equal(explicitPrep.sandbox, "danger-full-access");

  const configReadOnly = validateUserConfig({
    ...config,
    defaultSandbox: "read-only",
  });
  const configuredPrep = prepareExec(
    { prompt: "do work", harness: "codex", model: "codex-default" },
    env,
    configReadOnly,
  );
  assert.equal(configuredPrep.sandbox, "read-only");

  const profileOverride = structuredClone(config) as UserConfig;
  profileOverride.models.find((m) => m.id === "codex-default")!.defaultSandbox =
    "danger-full-access";
  const profilePrep = prepareExec(
    { prompt: "do work", harness: "codex", model: "codex-default" },
    env,
    profileOverride,
  );
  assert.equal(profilePrep.sandbox, "danger-full-access");

  for (const bad of ["allow-all", "", 1, null]) {
    assert.throws(
      () => validateUserConfig({ ...config, defaultSandbox: bad }),
      /defaultSandbox/,
    );
  }
});

test("B-1: prepareResume and steer fallback never escalate to danger-full-access", () => {
  const env = {};
  const config = makeCodexConfig(env);
  config.defaultSandbox = "read-only";
  const sessions = new SessionStore();
  const resumed = prepareResume(
    {
      prompt: "continue",
      harness: "codex",
      model: "codex-default",
      session_id: "session-without-sandbox",
    },
    env,
    sessions,
    config,
  );
  assert.equal(resumed.sandbox, "read-only");

  sessions.set("session-ro", {
    backend: "codex",
    harness_id: "codex",
    model: "codex-default",
    sandbox: "read-only",
  });
  const resumedRecorded = prepareResume(
    {
      prompt: "continue",
      session_id: "session-ro",
    },
    env,
    sessions,
    config,
  );
  assert.equal(resumedRecorded.sandbox, "read-only");

  // Even if config omits defaultSandbox, fallback is workspace-write, not danger.
  const noDefault = structuredClone(config) as UserConfig;
  delete noDefault.defaultSandbox;
  const fallbackPrep = prepareResume(
    {
      prompt: "continue",
      harness: "codex",
      model: "codex-default",
      session_id: "new-session",
    },
    env,
    sessions,
    noDefault,
  );
  assert.equal(fallbackPrep.sandbox, "workspace-write");
});

test("M-4: ListHarnesses exposes defaultSandbox and JobSummary exposes sandbox", async () => {
  const dir = tmpDir("harnesses-compliance-b1-");
  const env = isolatedEnv(dir);
  try {
    const config = defaultUserConfig(env);
    config.defaultSandbox = "read-only";
    saveUserConfig(config, {
      configPath: path.join(dir, "config.json"),
      env,
    });
    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const listed = await callTool(server, 1, "ListHarnesses");
      assert.equal(listed.structuredContent.defaultSandbox, "read-only");

      const manager = server.manager;
      const jobWithSandbox = manager.createJob({
        prompt: "with sandbox",
        label: null,
        backend: "codex",
        model: "codex-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
        originSandbox: "workspace-write",
      });
      assert.equal(jobWithSandbox.summary().sandbox, "workspace-write");
      const jobWithout = manager.createJob({
        prompt: "without sandbox",
        label: null,
        backend: "codex",
        model: "codex-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
      });
      assert.equal(jobWithout.summary().sandbox, null);
    } finally {
      server.shutdown();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// H-1: thinking persistence + full-pipeline secret redaction
// ---------------------------------------------------------------------------

test("H-1: thinking events are omitted from history snapshots by default and opt-in via persistThinking", () => {
  const dir = tmpDir("harnesses-compliance-thinking-");
  const historyPath = path.join(dir, "history.json");
  try {
    let now = 1000;
    const store = new HistoryStore({ path: historyPath, debounceMs: 0 });
    const manager = new JobManager({
      env: {},
      maxWorkers: 1,
      now: () => now,
      history: store,
      isHistoryEnabled: () => true,
      persistThinking: () => false,
    });
    const job = manager.createJob({
      prompt: "solve",
      label: null,
      backend: "pi",
      model: "default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
    });
    now += 50;
    job.addEvent("thinking", "Thinking", "RAW CHAIN OF THOUGHT SECRET");
    job.addEvent("message", "Message", "final answer");
    job.status = "done";
    job.finished_at_ms = now;
    manager.persistHistorySoon();
    store.flush();

    const disk = JSON.parse(fs.readFileSync(historyPath, "utf8"));
    const saved = disk.jobs.find((j: any) => j.job_id === job.job_id);
    assert.ok(saved);
    assert.equal(
      (saved.events as any[]).some((event) => event.kind === "thinking"),
      false,
    );
    assert.equal(
      JSON.stringify(disk).includes("RAW CHAIN OF THOUGHT SECRET"),
      false,
    );
    assert.equal(job.historySnapshot().events?.some((e) => e.kind === "thinking"), false);
    assert.equal(
      job.historySnapshot({ persistThinking: true }).events?.some(
        (e) => e.kind === "thinking" && e.text.includes("RAW CHAIN"),
      ),
      true,
    );

    const defaults = defaultUserConfig({});
    assert.equal(defaults.persistThinking, false);
    assert.throws(
      () => validateUserConfig({ ...defaults, persistThinking: "yes" }),
      /persistThinking/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H-1: secret collection includes harness.env and sensitive process.env but excludes PUBLIC_*", () => {
  const config = defaultUserConfig({});
  config.harnesses.pi!.env = { MY_API_KEY: "harness-secret-value" };
  const oldToken = process.env.HARNESSES_TEST_PRIVATE_TOKEN;
  const oldPublic = process.env.PUBLIC_HARNESSES_TEST_TOKEN;
  process.env.HARNESSES_TEST_PRIVATE_TOKEN = "process-secret-value-123";
  process.env.PUBLIC_HARNESSES_TEST_TOKEN = "public-non-secret-value";
  try {
    const secrets = collectHarnessEnvSecrets(config, {});
    assert.ok(secrets.includes("harness-secret-value"));
    assert.ok(secrets.includes("process-secret-value-123"));
    assert.equal(secrets.includes("public-non-secret-value"), false);
  } finally {
    if (oldToken === undefined) delete process.env.HARNESSES_TEST_PRIVATE_TOKEN;
    else process.env.HARNESSES_TEST_PRIVATE_TOKEN = oldToken;
    if (oldPublic === undefined) delete process.env.PUBLIC_HARNESSES_TEST_TOKEN;
    else process.env.PUBLIC_HARNESSES_TEST_TOKEN = oldPublic;
  }
});

test("H-1: pattern-based redaction and history snapshot redaction cover common credentials", async () => {
  const patterns = [
    "sk-abcdefghijklmnop1234",
    "sk-ant-abcdefghijklmnop1234",
    "ghp_abcdefghijklmnopqrstuvwxyz",
    "github_pat_abcdefghijklmnopqrstuvwxyz",
    "AIzaABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
    "Bearer abcdefghijklmnop.qrst_1234",
  ];
  for (const secret of patterns) {
    const redacted = redactTextSecrets(`token is ${secret} end`, []);
    assert.equal(redacted.includes(secret), false, `pattern leaked: ${secret}`);
    assert.ok(redacted.includes("[REDACTED]"));
  }

  const snapshot: JobSnapshot = {
    job_id: "job-1",
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "default",
    reasoning_effort: null,
    status: "done",
    workdir: null,
    worktree: null,
    session_id: null,
    prompt_preview: "preview sk-abcdefghijklmnop1234",
    started_at_ms: 1,
    finished_at_ms: 2,
    elapsed_seconds: 0.001,
    event_count: 1,
    last_activity: "done",
    usage: null,
    prompt: "use harness-secret-value and sk-ant-abcdefghijklmnop1234",
    final_output: "output ghp_abcdefghijklmnopqrstuvwxyz",
    error: "failed Bearer abcdefghijklmnop.qrst_1234",
    events: [
      {
        seq: 1,
        ts_ms: 1,
        kind: "message",
        title: "github_pat_abcdefghijklmnopqrstuvwxyz",
        text: "AIzaABCDEFGHIJKLMNOPQRSTUVWXYZ1234",
      },
    ],
  };
  const redacted = redactSnapshotSecrets(snapshot, ["harness-secret-value"]);
  const serialized = JSON.stringify(redacted);
  for (const secret of [...patterns, "harness-secret-value"]) {
    assert.equal(serialized.includes(secret), false, `snapshot leaked: ${secret}`);
  }
  assert.ok(serialized.includes("[REDACTED]"));

  const dir = tmpDir("harnesses-compliance-history-redact-");
  try {
    const historyPath = path.join(dir, "history.json");
    const store = new HistoryStore({ path: historyPath, debounceMs: 0 });
    const manager = new JobManager({
      env: {},
      maxWorkers: 1,
      history: store,
      isHistoryEnabled: () => true,
      redactSecrets: () => ["harness-secret-value"],
    });
    const job = manager.createJob({
      prompt: "prompt harness-secret-value sk-abcdefghijklmnop1234",
      label: null,
      backend: "pi",
      model: "default",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
    });
    job.addEvent("message", "Message", "ghp_abcdefghijklmnopqrstuvwxyz");
    job.status = "done";
    job.finished_at_ms = Date.now();
    manager.persistHistorySoon();
    store.flush();
    const serializedDisk = fs.readFileSync(historyPath, "utf8");
    assert.equal(serializedDisk.includes("harness-secret-value"), false);
    assert.equal(serializedDisk.includes("sk-abcdefghijklmnop1234"), false);
    assert.equal(serializedDisk.includes("ghp_abcdefghijklmnopqrstuvwxyz"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H-1: app_get_job, WaitTasks, CheckTasks, RunTask, and ResumeTask redact secrets", async () => {
  const dir = tmpDir("harnesses-compliance-redact-tools-");
  const secret = "harness-secret-value-xyz";
  const patternSecret = "sk-abcdefghijklmnop1234";
  const env = isolatedEnv(dir, { CUSTOM_PROCESS_TOKEN: "process-token-secret-xyz" });
  const oldEnv = process.env.CUSTOM_PROCESS_TOKEN;
  process.env.CUSTOM_PROCESS_TOKEN = "process-token-secret-xyz";
  try {
    const script = path.join(dir, "echo-worker.mjs");
    const scriptFor = (label: string) => `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  process.stdout.write(${JSON.stringify(label)} + " ${secret} ${patternSecret} process-token-secret-xyz");
});
`;
    const runScript = path.join(dir, "run-worker.mjs");
    const resumeScript = path.join(dir, "resume-worker.mjs");
    fs.writeFileSync(runScript, scriptFor("run-output"), "utf8");
    fs.writeFileSync(resumeScript, scriptFor("resume-output"), "utf8");
    fs.writeFileSync(script, scriptFor("unused"), "utf8");

    const config = defaultUserConfig(env);
    config.harnesses.pi!.env = { CUSTOM_API_KEY: secret };
    config.harnesses["secret-runner"] = {
      id: "secret-runner",
      type: "custom",
      displayName: "Secret Runner",
      enabled: true,
      command: process.execPath,
      argsTemplate: [runScript],
      resumeArgsTemplate: [resumeScript],
      promptMode: "stdin",
      outputMode: "text",
    };
    config.models.push({
      id: "secret-profile",
      label: "Secret Profile",
      harness: "secret-runner",
      model: "secret-model",
      role: "both",
    });
    saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      // RunTask / ResumeTask results
      const runResult = await callTool(server, 1, "RunTask", {
        prompt: "run with my prompt",
        harness: "secret-runner",
        model: "secret-profile",
        workdir: dir,
      });
      assert.notEqual(runResult.isError, true, runResult.content?.[0]?.text);
      const runSerialized = JSON.stringify(runResult);
      assert.equal(runSerialized.includes(secret), false);
      assert.equal(runSerialized.includes(patternSecret), false);
      assert.equal(runSerialized.includes("process-token-secret-xyz"), false);
      assert.ok(runSerialized.includes("[REDACTED]"));

      const resumeResult = await callTool(server, 2, "ResumeTask", {
        prompt: "resume with my prompt",
        harness: "secret-runner",
        model: "secret-profile",
        session_id: "session-secret-1",
        workdir: dir,
      });
      assert.notEqual(resumeResult.isError, true, resumeResult.content?.[0]?.text);
      assert.equal(JSON.stringify(resumeResult).includes(secret), false);
      assert.equal(JSON.stringify(resumeResult).includes(patternSecret), false);

      // Synthetic tracked jobs for app_get_job, WaitTasks, CheckTasks.
      const job = server.manager.createJob({
        prompt: `prompt ${secret} ${patternSecret} process-token-secret-xyz`,
        label: "redact-job",
        backend: "pi",
        model: "pi-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
      });
      job.status = "done";
      job.finished_at_ms = Date.now();
      job.session_id = "session-redact-1";
      job.final_output = `final ${secret} ${patternSecret}`;
      job.error = `error ${secret} ghp_abcdefghijklmnopqrstuvwxyz`;
      job.addEvent("message", "Message", `event ${secret} Bearer abcdefghijklmnop.qrst_1234`);
      job.updateActivity(`activity ${secret}`);

      const detail = await callTool(server, 3, "app_get_job", {
        job_id: job.job_id,
      });
      const detailSerialized = JSON.stringify(detail);
      for (const leak of [
        secret,
        patternSecret,
        "process-token-secret-xyz",
        "ghp_abcdefghijklmnopqrstuvwxyz",
        "abcdefghijklmnop.qrst_1234",
      ]) {
        assert.equal(detailSerialized.includes(leak), false, `app_get_job leaked ${leak}`);
      }
      assert.ok(String(detail.content[0].text).includes("[REDACTED]"));

      const waited = await callTool(server, 4, "WaitTasks", {
        job_ids: [job.job_id],
        timeout_seconds: 5,
      });
      assert.notEqual(waited.isError, true);
      assert.equal(JSON.stringify(waited).includes(secret), false);
      assert.equal(JSON.stringify(waited).includes(patternSecret), false);
      assert.ok(String(waited.content[0].text).includes("[REDACTED]"));

      const checked = await callTool(server, 5, "CheckTasks", {
        job_ids: [job.job_id],
        tail_events: 5,
      });
      assert.equal(JSON.stringify(checked).includes(secret), false);
      assert.equal(JSON.stringify(checked).includes(patternSecret), false);
      assert.equal(JSON.stringify(checked).includes("process-token-secret-xyz"), false);
      assert.ok(JSON.stringify(checked).includes("[REDACTED]"));

      const checkedSummaryOnly = await callTool(server, 6, "CheckTasks", {
        job_ids: [job.job_id],
      });
      assert.equal(JSON.stringify(checkedSummaryOnly).includes(secret), false);
      assert.equal(JSON.stringify(checkedSummaryOnly).includes("process-token-secret-xyz"), false);
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    if (oldEnv === undefined) delete process.env.CUSTOM_PROCESS_TOKEN;
    else process.env.CUSTOM_PROCESS_TOKEN = oldEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H-1: WaitTasks redacts harness and pattern secrets in tool results and emits no notifications/progress", async () => {
  const dir = tmpDir("harnesses-compliance-progress-");
  const env = isolatedEnv(dir);
  const secret = "progress-secret-value-xyz";
  const pattern = "sk-abcdefghijklmnop1234";
  try {
    const config = defaultUserConfig(env);
    config.harnesses.pi!.env = { PROGRESS_API_KEY: secret };
    saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });
    const server = new OrchestratorServer({ env, disableHistory: true });
    const notifications: Array<Record<string, any>> = [];
    server.setNotificationSink((n) => notifications.push(n as Record<string, any>));
    try {
      const job = server.manager.createJob({
        prompt: "hold",
        label: null,
        backend: "pi",
        model: "pi-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
      });
      job.status = "running";
      job.updateActivity(`running with ${secret} ${pattern}`);
      const waitPromise = server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "WaitTasks",
          arguments: { job_ids: [job.job_id], timeout_seconds: 1 },
          _meta: { progressToken: "tok-secret" },
        },
      });
      job.status = "done";
      job.finished_at_ms = Date.now();
      job.resolveDone();
      const res = asSingle(await waitPromise);
      assert.equal(res.error, undefined);
      assert.equal(JSON.stringify(res).includes(secret), false);
      assert.equal(JSON.stringify(res).includes(pattern), false);
      assert.equal(
        notifications.filter((n) => n.method === "notifications/progress").length,
        0,
      );

      const checked = await callTool(server, 2, "CheckTasks", {
        job_ids: [job.job_id],
        tail_events: 5,
      });
      const summary = checked.structuredContent.jobs[0];
      assert.equal(summary.last_activity.includes(secret), false);
      assert.equal(summary.last_activity.includes(pattern), false);
      assert.equal(JSON.stringify(checked).includes(secret), false);
      assert.equal(JSON.stringify(checked).includes(pattern), false);
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// H-2: opt-in DSH credentials and desktop provider inheritance
// ---------------------------------------------------------------------------

test("H-2: HarnessConfig validates inherit flags and buildDshOverlayYaml defaults off", () => {
  const dir = tmpDir("harnesses-compliance-dsh-");
  try {
    const dshHome = path.join(dir, "dsh");
    const desktop = path.join(dshHome, "profiles", "desktop");
    fs.mkdirSync(desktop, { recursive: true });
    fs.writeFileSync(
      path.join(desktop, "cordis.patch.yml"),
      ["- id: llm-pi-ai", "  config:", "    providers:", "      - id: demo"].join("\n"),
      "utf8",
    );
    const env = { DSH_HOME: dshHome };
    const baseOptions: DshOverlayOptions = {
      model: "deepseek-official/deepseek-chat",
      env,
    };
    const off = buildDshOverlayYaml(baseOptions);
    assert.equal(off.includes("- id: credentials"), false);
    assert.equal(off.includes("llm-pi-ai"), false);

    const credsOnly = buildDshOverlayYaml({
      ...baseOptions,
      inheritLocalCredentials: true,
    });
    assert.ok(credsOnly.includes("- id: credentials\n  disabled: false"));
    assert.equal(credsOnly.includes("llm-pi-ai"), false);

    const providersOnly = buildDshOverlayYaml({
      ...baseOptions,
      inheritDesktopProviders: true,
    });
    assert.equal(providersOnly.includes("- id: credentials"), false);
    assert.ok(providersOnly.includes("llm-pi-ai"));

    const envOptIn = buildDshOverlayYaml({
      ...baseOptions,
      env: {
        ...env,
        DSH_HEADLESS_LOCAL_CREDENTIALS: "1",
        DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS: "1",
      },
    });
    assert.ok(envOptIn.includes("- id: credentials"));
    assert.ok(envOptIn.includes("llm-pi-ai"));

    const base = defaultUserConfig({});
    const harnessWithFlags: HarnessConfig = {
      ...base.harnesses.dsh!,
      enabled: true,
      command: process.execPath,
      inheritLocalCredentials: true,
      inheritDesktopProviders: true,
    };
    const config = validateUserConfig({
      ...base,
      harnesses: { ...base.harnesses, dsh: harnessWithFlags },
    });
    assert.equal(config.harnesses.dsh?.inheritLocalCredentials, true);
    assert.equal(config.harnesses.dsh?.inheritDesktopProviders, true);
    assert.throws(
      () =>
        validateUserConfig({
          ...base,
          harnesses: {
            ...base.harnesses,
            dsh: { ...harnessWithFlags, inheritLocalCredentials: "yes" },
          },
        }),
      /inheritLocalCredentials/,
    );
    assert.throws(
      () =>
        validateUserConfig({
          ...base,
          harnesses: {
            ...base.harnesses,
            dsh: { ...harnessWithFlags, inheritDesktopProviders: 1 },
          },
        }),
      /inheritDesktopProviders/,
    );
    const prep = prepareExec(
      { prompt: "dsh", harness: "dsh", sandbox: "workspace-write" },
      {},
      config,
    );
    assert.equal(prep.inheritLocalCredentials, true);
    assert.equal(prep.inheritDesktopProviders, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("H-2: runner forwards DSH inheritance flags to the overlay builder", async () => {
  const dir = tmpDir("harnesses-compliance-dsh-runner-");
  try {
    const dshHome = path.join(dir, "dsh");
    const desktop = path.join(dshHome, "profiles", "desktop");
    fs.mkdirSync(desktop, { recursive: true });
    fs.writeFileSync(
      path.join(desktop, "cordis.patch.yml"),
      ["- id: llm-pi-ai", "  config:", "    providers:", "      - id: demo"].join("\n"),
      "utf8",
    );
    const capturePath = path.join(dir, "captured.yml");
    let captured = "";
    const prep: PreparedRun = {
      backend: "dsh",
      harness_id: "dsh",
      model: "deepseek-official/deepseek-chat",
      reasoning_effort: null,
      prompt: "dsh prompt",
      label: null,
      workdir: dir,
      worktree: null,
      cwd: dir,
      sandbox: "workspace-write",
      resumeSessionId: null,
      promptMode: "stdin",
      outputMode: "jsonl",
      envOverrides: { DSH_HOME: dshHome },
      inheritLocalCredentials: true,
      inheritDesktopProviders: true,
      createCommand: (outFile) => {
        assert.ok(outFile);
        captured = fs.readFileSync(outFile, "utf8");
        fs.writeFileSync(capturePath, captured, "utf8");
        const script = `
let input=""; process.stdin.on("data",(c)=>input+=c); process.stdin.on("end",()=>{
 process.stdout.write(JSON.stringify({type:"session",sessionId:"dsh-sess"})+"\\n");
 process.stdout.write(JSON.stringify({type:"final",sessionId:"dsh-sess",reason:{kind:"completed"},text:"ok"})+"\\n");
});`;
        return [process.execPath, "-e", script];
      },
    };
    const manager = new JobManager({ env: {}, maxWorkers: 1 });
    const job = manager.createJob({
      prompt: "dsh prompt",
      label: null,
      backend: "dsh",
      model: prep.model,
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
    });
    job.status = "running";
    const outcome = await runPreparedJob(job, prep, {});
    assert.equal(outcome.isError, false, outcome.error ?? "");
    assert.ok(captured.includes("- id: credentials\n  disabled: false"));
    assert.ok(captured.includes("- id: llm-pi-ai"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// H-3: enabled-only auto-probe and discovery by default
// ---------------------------------------------------------------------------

test("H-3: app_probe_harnesses and app_discover_models are enabled-only by default and include_disabled opts in", async () => {
  const dir = tmpDir("harnesses-compliance-h3-");
  const marker = path.join(dir, "disabled-probed.txt");
  const env = isolatedEnv(dir);
  try {
    const markerScript = path.join(dir, "disabled-cli.mjs");
    fs.writeFileSync(
      markerScript,
      `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "probed", "utf8");\nprocess.stdout.write("disabled-cli 1.0.0\\n");\n`,
      "utf8",
    );
    const config = defaultUserConfig(env);
    config.harnesses = {
      enabled: {
        id: "enabled",
        type: "custom",
        displayName: "Enabled",
        enabled: true,
        command: process.execPath,
      },
      disabled: {
        id: "disabled",
        type: "custom",
        displayName: "Disabled",
        enabled: false,
        command: process.execPath,
        argsTemplate: [markerScript],
      },
    };
    config.models = [
      {
        id: "enabled-model",
        label: "Enabled Model",
        harness: "enabled",
        model: "enabled-model",
        role: "both",
      },
    ];
    config.defaultExecutionProfile = "enabled-model";
    config.defaultAdvisorProfile = "enabled-model";
    saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });

    const probeDef = getToolDefinition("app_probe_harnesses")!;
    const discoverDef = getToolDefinition("app_discover_models")!;
    for (const def of [probeDef, discoverDef]) {
      const props = def.inputSchema.properties as Record<string, any>;
      assert.equal(props.include_disabled?.type, "boolean");
      assert.equal(props.include_disabled?.default, false);
    }

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const defaultProbe = await callTool(server, 1, "app_probe_harnesses", {});
      const defaultProbes = defaultProbe.structuredContent.probes as any[];
      assert.deepEqual(defaultProbes.map((p) => p.id), ["enabled"]);
      assert.equal(fs.existsSync(marker), false);

      const allProbe = await callTool(server, 2, "app_probe_harnesses", {
        include_disabled: true,
      });
      const allProbes = allProbe.structuredContent.probes as any[];
      assert.deepEqual(allProbes.map((p) => p.id).sort(), ["disabled", "enabled"]);

      const defaultDiscover = await callTool(server, 3, "app_discover_models", {});
      const defaultHarnesses = (defaultDiscover.structuredContent as any).harnesses as any[];
      assert.deepEqual(defaultHarnesses.map((h) => h.harness), ["enabled"]);

      const allDiscover = await callTool(server, 4, "app_discover_models", {
        include_disabled: true,
      });
      const allHarnesses = (allDiscover.structuredContent as any).harnesses as any[];
      assert.deepEqual(
        allHarnesses.map((h) => h.harness).sort(),
        ["disabled", "enabled"],
      );

      const explicitDiscover = await callTool(server, 5, "app_discover_models", {
        harness_ids: ["disabled"],
      });
      const explicitHarnesses = (explicitDiscover.structuredContent as any).harnesses as any[];
      assert.deepEqual(explicitHarnesses.map((h) => h.harness), ["disabled"]);
    } finally {
      server.shutdown();
    }

    // prewarmSettingsCaches must not spawn disabled harness probes either.
    fs.rmSync(marker, { force: true });
    const prewarmServer = new OrchestratorServer({ env, disableHistory: true });
    try {
      await callTool(prewarmServer, 1, "app_get_config", { prewarm: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(marker), false);
    } finally {
      prewarmServer.shutdown();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// H-4: block app-only tools on non-UI hosts
// ---------------------------------------------------------------------------

test("H-4: app-only tools are hidden and rejected after non-UI initialize, allowed before init and on UI hosts", async () => {
  const dir = tmpDir("harnesses-compliance-h4-");
  const env = isolatedEnv(dir);
  try {
    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      // Before initialize, direct unit tests keep working.
      const preInitList = asSingle(
        await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      );
      const preTools = (preInitList.result as { tools: any[] }).tools;
      assert.ok(preTools.some((t) => t.name === "app_list_jobs"));
      const preCall = await callTool(server, 2, "app_list_jobs");
      assert.notEqual(preCall.isError, true);
    } finally {
      server.shutdown();
    }

    const nonUi = new OrchestratorServer({ env, disableHistory: true });
    try {
      await initServer(nonUi, {});
      const list = asSingle(
        await nonUi.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      );
      const tools = (list.result as { tools: any[] }).tools;
      assert.equal(tools.some((t) => t.name === "app_list_jobs"), false);
      assert.equal(tools.some((t) => t.name === "RunTask"), true);

      const call = await callTool(nonUi, 3, "app_list_jobs");
      assert.equal(call.isError, true);
      assert.equal(
        call.content[0].text,
        "Tool 'app_list_jobs' is restricted to MCP App UI hosts.",
      );
    } finally {
      nonUi.shutdown();
    }

    for (const extensionId of [
      "io.modelcontextprotocol/ui",
      "com.google.antigravity/ui",
    ]) {
      const uiServer = new OrchestratorServer({ env, disableHistory: true });
      try {
        await initServer(uiServer, { extensions: { [extensionId]: {} } });
        const list = asSingle(
          await uiServer.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        );
        const tools = (list.result as { tools: any[] }).tools;
        assert.equal(tools.some((t) => t.name === "app_list_jobs"), true);
        const call = await callTool(uiServer, 3, "app_list_jobs");
        assert.notEqual(call.isError, true);
      } finally {
        uiServer.shutdown();
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// H-5: public clean default models
// ---------------------------------------------------------------------------

test("H-5: built-in defaults contain no private model codenames and custom slugs remain valid", () => {
  const forbidden = ["magpie/", "gpt-6.3-astra", "gpt-6.2-sol"];
  const srcDir = path.resolve(import.meta.dirname, "..", "src");
  const walk = (dir: string): string[] => {
    const files: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...walk(full));
      else if (entry.isFile() && full.endsWith(".ts")) files.push(full);
    }
    return files;
  };
  for (const file of walk(srcDir)) {
    const text = fs.readFileSync(file, "utf8");
    for (const token of forbidden) {
      assert.equal(
        text.includes(token),
        false,
        `${path.basename(file)} must not contain private token ${token}`,
      );
    }
  }

  const defaults = defaultUserConfig({});
  const serialized = JSON.stringify(defaults);
  for (const token of forbidden) {
    assert.equal(serialized.includes(token), false);
  }
  assert.equal(defaults.defaultExecutionProfile, "codex-default");
  assert.equal(defaults.defaultAdvisorProfile, "claude-opus");
  const execProfile = defaults.models.find(
    (m) => m.id === defaults.defaultExecutionProfile,
  );
  const advisorProfile = defaults.models.find(
    (m) => m.id === defaults.defaultAdvisorProfile,
  );
  assert.ok(execProfile);
  assert.ok(advisorProfile);
  assert.equal(defaults.harnesses[execProfile!.harness]?.enabled, true);
  assert.equal(defaults.harnesses[advisorProfile!.harness]?.enabled, true);
  assert.ok(defaults.models.some((m) => m.id === "claude-sonnet" && m.model === "sonnet"));
  assert.ok(defaults.models.some((m) => m.id === "pi-default" && m.model === "default"));
  assert.ok(
    defaults.models.some(
      (m) => m.id === "dsh-default" && m.model === "deepseek-official/deepseek-chat",
    ),
  );

  // Existing config files with arbitrary custom model slugs still validate verbatim.
  const custom = structuredClone(defaults) as UserConfig;
  custom.models.push({
    id: "legacy-custom",
    label: "Legacy Custom",
    harness: "codex",
    model: "custom/any-model-slug@v2",
    aliases: ["custom-alias"],
    role: "both",
  });
  const validated = validateUserConfig(custom);
  assert.equal(
    validated.models.find((m) => m.id === "legacy-custom")?.model,
    "custom/any-model-slug@v2",
  );
});

// ---------------------------------------------------------------------------
// M-1: mask harness.env secrets in app config tools
// ---------------------------------------------------------------------------

test("M-1: app_get_config, app_save_config, and app_reset_config mask env secrets and preserve stored values", async () => {
  const dir = tmpDir("harnesses-compliance-m1-");
  const env = isolatedEnv(dir);
  const secret = "m1-super-secret-value";
  try {
    const config = defaultUserConfig(env);
    config.harnesses.pi!.env = { PI_API_KEY: secret, EMPTY_VALUE: "" };
    saveUserConfig(config, { configPath: path.join(dir, "config.json"), env });
    assert.equal(MASKED_ENV_VALUE, "••••••••");

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const fetched = await callTool(server, 1, "app_get_config");
      const fetchedConfig = fetched.structuredContent.config as UserConfig;
      assert.equal(fetchedConfig.harnesses.pi?.env?.PI_API_KEY, MASKED_ENV_VALUE);
      assert.equal(fetchedConfig.harnesses.pi?.env?.EMPTY_VALUE, "");
      assert.equal(JSON.stringify(fetched).includes(secret), false);

      const edited = structuredClone(fetchedConfig) as UserConfig;
      edited.maxWorkers = 2;
      edited.harnesses.pi!.env!.NEW_TOKEN = "new-token-value";
      const saved = await callTool(server, 2, "app_save_config", {
        config: edited,
      });
      assert.notEqual(saved.isError, true, saved.content?.[0]?.text);
      assert.equal(
        saved.structuredContent.config.harnesses.pi.env.PI_API_KEY,
        MASKED_ENV_VALUE,
      );
      assert.equal(JSON.stringify(saved).includes(secret), false);

      const onDisk = JSON.parse(
        fs.readFileSync(path.join(dir, "config.json"), "utf8"),
      ) as UserConfig;
      assert.equal(onDisk.harnesses.pi?.env?.PI_API_KEY, secret);
      assert.equal(onDisk.harnesses.pi?.env?.NEW_TOKEN, "new-token-value");

      const reset = await callTool(server, 3, "app_reset_config");
      assert.notEqual(reset.isError, true);
      assert.equal(
        JSON.stringify(reset.structuredContent.config).includes(secret),
        false,
      );
    } finally {
      server.shutdown();
    }

    // Direct helper checks.
    const masked = maskConfigEnvSecrets(config);
    assert.equal(masked.harnesses.pi?.env?.PI_API_KEY, MASKED_ENV_VALUE);
    const restored = restoreMaskedEnvSecrets(masked, config) as UserConfig;
    assert.equal(restored.harnesses.pi?.env?.PI_API_KEY, secret);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M-2: strict default-deny CSP metadata
// ---------------------------------------------------------------------------

test("M-2: monitor and worker card resources declare strict default-deny CSP", async () => {
  const expectedCsp = {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
  };
  assert.deepEqual((MONITOR_RESOURCE_META.ui as any).csp, expectedCsp);
  assert.deepEqual((CARD_RESOURCE_META.ui as any).csp, expectedCsp);
  assert.deepEqual(
    ((monitorResourceDescriptor()._meta as any).ui as any).csp,
    expectedCsp,
  );
  assert.deepEqual(
    ((workerCardResourceDescriptor()._meta as any).ui as any).csp,
    expectedCsp,
  );

  const dir = tmpDir("harnesses-compliance-m2-");
  const env = isolatedEnv(dir);
  try {
    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      const list = asSingle(
        await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/list" }),
      );
      const resources = (list.result as any).resources as any[];
      for (const resource of resources) {
        assert.deepEqual(resource._meta.ui.csp, expectedCsp);
      }
      for (const resource of resources) {
        const read = asSingle(
          await server.handleMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "resources/read",
            params: { uri: resource.uri },
          }),
        );
        const contents = (read.result as any).contents as any[];
        assert.deepEqual(contents[0]._meta.ui.csp, expectedCsp);
      }
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M-3 + L-1/L-3: annotations and build/package hygiene
// ---------------------------------------------------------------------------

test("M-3: every tool declares complete and accurate annotations", () => {
  for (const tool of TOOL_DEFINITIONS) {
    const annotations = tool.annotations;
    assert.ok(annotations, `${tool.name} missing annotations`);
    for (const key of [
      "readOnlyHint",
      "destructiveHint",
      "idempotentHint",
      "openWorldHint",
    ] as const) {
      assert.equal(
        typeof annotations![key],
        "boolean",
        `${tool.name}.annotations.${key} must be explicit`,
      );
    }
  }

  const expected = {
    RunTask: [false, true, false, true],
    StartTask: [false, true, false, true],
    ResumeTask: [false, true, false, true],
    SteerTask: [false, true, false, true],
    CheckTasks: [true, false, true, false],
    WaitTasks: [true, false, true, false],
    ListHarnesses: [true, false, true, false],
    OpenMonitor: [true, false, true, false],
    CancelTask: [false, true, true, false],
    app_list_jobs: [true, false, true, false],
    app_get_job: [true, false, true, false],
    app_save_config: [false, true, true, false],
    app_reset_config: [false, true, true, false],
    app_probe_harnesses: [true, false, true, true],
    app_discover_models: [true, false, true, true],
    app_worktree_action: [false, true, false, false],
    app_usage_analytics: [true, false, true, false],
  } as const;
  for (const [name, hints] of Object.entries(expected)) {
    const tool = getToolDefinition(name);
    assert.ok(tool, `missing tool ${name}`);
    const a = tool!.annotations!;
    assert.equal(a.readOnlyHint, hints[0], `${name}.readOnlyHint`);
    assert.equal(a.destructiveHint, hints[1], `${name}.destructiveHint`);
    assert.equal(a.idempotentHint, hints[2], `${name}.idempotentHint`);
    assert.equal(a.openWorldHint, hints[3], `${name}.openWorldHint`);
  }
});

test("L-1/L-3: build script leaves installed plugin directories alone and engines match >=20", () => {
  const mcpRoot = path.resolve(import.meta.dirname, "..");
  const buildScript = fs.readFileSync(path.join(mcpRoot, "build.mjs"), "utf8");
  assert.equal(buildScript.includes(".gemini"), false);
  assert.equal(buildScript.includes("plugins"), false);
  assert.ok(buildScript.includes("plugin', 'bin") || buildScript.includes("plugin\", \"bin\""));
  const pkg = JSON.parse(
    fs.readFileSync(path.join(mcpRoot, "package.json"), "utf8"),
  );
  assert.equal(pkg.engines.node, ">=20");
});
