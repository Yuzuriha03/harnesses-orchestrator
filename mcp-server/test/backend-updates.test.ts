import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cloneUserConfig,
  defaultUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type ModelProfile,
} from "../src/user-config.ts";
import {
  TOOL_DEFINITIONS,
  getToolDefinition,
} from "../src/tool-definitions.ts";
import { validateToolArguments } from "../src/validation.ts";
import { discoverModels } from "../src/model-discovery.ts";
import { prepareExec, prepareResume } from "../src/exec.ts";
import { SessionStore } from "../src/sessions.ts";
import { OrchestratorServer } from "../src/server.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 5000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function asSingle(
  response: JsonRpcResponse | JsonRpcResponse[] | null,
): JsonRpcResponse {
  assert.ok(response, "expected a response");
  assert.ok(!Array.isArray(response), "expected a single response");
  return response;
}

const MOCK_PI_SCRIPT = `
import fs from "node:fs";

let prompt = "";
try {
  prompt = fs.readFileSync(0, "utf8");
} catch {}
const emit = (payload) => process.stdout.write(JSON.stringify(payload) + "\\n");
emit({ type: "session", id: "sess-" + process.pid });
const finishWith = (text) => {
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
    },
  });
  setTimeout(() => process.exit(0), 10);
};
const holdForRelease = (text) => {
  const release = process.env.MOCK_RELEASE;
  const tick = () => {
    if (release && fs.existsSync(release)) {
      finishWith(text);
      return;
    }
    setTimeout(tick, 20);
  };
  tick();
};
if (prompt.includes("[HOLD]")) {
  holdForRelease("held done");
} else {
  finishWith("done:" + prompt.trim());
}
`;

function makeMockEnv(): {
  dir: string;
  env: NodeJS.ProcessEnv;
  releasePath: string;
  cleanup: () => void;
} {
  const dir = tmpDir("harnesses-updates-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const cliPath = path.join(dir, "mock-pi.mjs");
  fs.writeFileSync(cliPath, MOCK_PI_SCRIPT, "utf8");
  const releasePath = path.join(dir, "release.flag");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: cliPath,
    MOCK_RELEASE: releasePath,
  };
  return {
    dir,
    env,
    releasePath,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failures
      }
    },
  };
}

test("userAdded is preserved and validated on HarnessConfig and ModelProfile", () => {
  const defaults = defaultUserConfig({});
  assert.equal(
    Object.prototype.hasOwnProperty.call(defaults.harnesses.pi, "userAdded"),
    false,
  );
  assert.equal(
    defaults.models.some((profile) =>
      Object.prototype.hasOwnProperty.call(profile, "userAdded"),
    ),
    false,
  );

  const config = cloneUserConfig(defaults);
  const customHarness: HarnessConfig = {
    id: "custom-local",
    type: "custom",
    displayName: "Custom Local",
    enabled: true,
    command: process.execPath,
    userAdded: true,
  };
  const customModel: ModelProfile = {
    id: "custom-local-model",
    label: "Custom Local Model",
    harness: "custom-local",
    model: "custom-model",
    role: "both",
    userAdded: false,
  };
  config.harnesses["custom-local"] = customHarness;
  config.models.push(customModel);

  const validated = validateUserConfig(JSON.parse(JSON.stringify(config)));
  assert.equal(validated.harnesses["custom-local"]?.userAdded, true);
  assert.equal(validated.models.at(-1)?.userAdded, false);

  const cloned = cloneUserConfig(validated);
  assert.equal(cloned.harnesses["custom-local"]?.userAdded, true);
  assert.equal(cloned.models.at(-1)?.userAdded, false);

  const badHarness = JSON.parse(JSON.stringify(config));
  badHarness.harnesses["custom-local"].userAdded = "yes";
  assert.throws(() => validateUserConfig(badHarness), /userAdded.*boolean/);

  const badModel = JSON.parse(JSON.stringify(config));
  badModel.models.at(-1).userAdded = 1;
  assert.throws(() => validateUserConfig(badModel), /userAdded.*boolean/);
});

test("legacy worker_* and open_monitor names are rejected as unknown tools", async () => {
  const legacyNames = [
    "worker_exec",
    "worker_start",
    "worker_wait",
    "worker_status",
    "worker_resume",
    "worker_steer",
    "worker_cancel",
    "worker_list_harnesses",
    "open_monitor",
  ];
  for (const legacy of legacyNames) {
    assert.equal(getToolDefinition(legacy), undefined);
    assert.equal(
      TOOL_DEFINITIONS.some((tool) => tool.name === legacy),
      false,
    );
    assert.throws(() => validateToolArguments(legacy, {}), /Unknown tool/);
  }

  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    disableHistory: true,
  });
  try {
    for (let i = 0; i < legacyNames.length; i += 1) {
      const legacy = legacyNames[i];
      const res = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: i + 1,
          method: "tools/call",
          params: { name: legacy, arguments: {} },
        }),
      );
      assert.equal(res.error?.code, -32602, `expected -32602 for ${legacy}`);
    }

    const canonicalExec = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 100,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "canonical call",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
          },
        },
      }),
    );
    assert.equal(canonicalExec.error, undefined);
    const canonicalResult = canonicalExec.result as Record<string, any>;
    assert.match(String(canonicalResult.content[0].text), /done:canonical call/);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("RunTask emits progress notifications with _meta.progressToken and clears timers on completion", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    disableHistory: true,
  });
  const notifications: Array<Record<string, any>> = [];
  server.setNotificationSink((notification) => {
    notifications.push(notification as Record<string, any>);
  });
  try {
    const callPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "RunTask",
        arguments: {
          prompt: "[HOLD] progress task",
          harness: "pi",
          model: "pi-default",
            sandbox: "read-only",
          workdir: mock.dir,
        },
        _meta: { progressToken: "tok-1" },
      },
    });
    await waitFor(() => notifications.length >= 1);
    await delay(650);
    fs.writeFileSync(mock.releasePath, "go", "utf8");
    const response = asSingle(await callPromise);
    assert.equal(response.error, undefined);

    assert.ok(notifications.length >= 3, `expected periodic progress, got ${notifications.length}`);
    for (const notification of notifications) {
      assert.equal(notification.jsonrpc, "2.0");
      assert.equal(notification.method, "notifications/progress");
      assert.equal(notification.params.progressToken, "tok-1");
      assert.equal(typeof notification.params.progress, "number");
      assert.match(String(notification.params.message), /—/);
    }
    const finalMessage = String(notifications.at(-1)?.params.message);
    assert.match(finalMessage, /Pi · Default/);

    const countAfterCompletion = notifications.length;
    await delay(650);
    assert.equal(notifications.length, countAfterCompletion);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("WaitTasks emits progress for active/completed jobs and clears timers on cancellation", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    disableHistory: true,
  });
  const notifications: Array<Record<string, any>> = [];
  server.setNotificationSink((notification) => {
    notifications.push(notification as Record<string, any>);
  });
  try {
    const started = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "StartTask",
          arguments: {
            prompt: "[HOLD] wait progress",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
          },
        },
      }),
    );
    const jobId = (started.result as Record<string, any>).structuredContent
      .job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(() => job.status === "running");

    const waitPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "WaitTasks",
        arguments: { job_ids: [jobId], timeout_seconds: 30 },
        _meta: { progressToken: 42 },
      },
    });
    await waitFor(() => notifications.length >= 1);
    await delay(650);
    fs.writeFileSync(mock.releasePath, "go", "utf8");
    const waited = asSingle(await waitPromise);
    assert.equal(waited.error, undefined);

    assert.ok(
      notifications.some(
        (notification) =>
          notification.params.progressToken === 42 &&
          notification.params.total === 1 &&
          notification.params.progress === 1 &&
          /1\/1 done/.test(String(notification.params.message)),
      ),
      "expected a completed WaitTasks progress notification",
    );
    const countAfterCompletion = notifications.length;
    await delay(650);
    assert.equal(notifications.length, countAfterCompletion);

    // Cancellation cleanup for a new waiting call.
    const next = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "StartTask",
          arguments: {
            prompt: "[HOLD] wait cancel",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
          },
        },
      }),
    );
    const nextId = (next.result as Record<string, any>).structuredContent
      .job_id as string;
    const nextJob = server.manager.get(nextId);
    assert.ok(nextJob);
    await waitFor(() => nextJob.status === "running");

    const cancelledWait = server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "WaitTasks",
        arguments: { job_ids: [nextId], timeout_seconds: 30 },
        _meta: { progressToken: "wait-cancel" },
      },
    });
    await waitFor(() =>
      notifications.some(
        (notification) =>
          notification.params.progressToken === "wait-cancel",
      ),
    );
    await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 4, reason: "test cancellation" },
    });
    const cancelledResponse = asSingle(await cancelledWait);
    assert.equal(cancelledResponse.error, undefined);
    assert.equal(
      (cancelledResponse.result as Record<string, any>).structuredContent
        .cancelled,
      true,
    );
    const countAfterCancel = notifications.length;
    await delay(650);
    assert.equal(notifications.length, countAfterCancel);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("Copilot stub shim does not trigger phantom preset discovery", async () => {
  const dir = tmpDir("harnesses-copilot-stub-");
  try {
    const home = path.join(dir, "home");
    const emptyBin = path.join(home, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "appdata"),
      LOCALAPPDATA: path.join(home, "localappdata"),
      PATH: emptyBin,
      Path: emptyBin,
      path: emptyBin,
      HARNESSES_DATA_DIR: path.join(home, "data"),
    };
    const copilotDir = path.join(home, ".copilot");
    fs.mkdirSync(copilotDir, { recursive: true });
    fs.writeFileSync(path.join(copilotDir, "config.json"), "{}", "utf8");

    const stubDir = path.join(home, "copilot-shim");
    fs.mkdirSync(stubDir, { recursive: true });
    const stubPath = path.join(stubDir, "copilot");
    fs.writeFileSync(
      stubPath,
      'console.error("GitHub Copilot CLI was not found. Run copilot in a terminal to install it."); process.exit(1);\n',
      "utf8",
    );
    const config = defaultUserConfig(env);
    config.harnesses.copilot = {
      id: "copilot",
      type: "copilot",
      displayName: "GitHub Copilot CLI",
      enabled: true,
      command: stubPath,
    };
    const stubResult = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.deepEqual(stubResult.models, []);
    assert.ok(!stubResult.harnesses[0]?.sources.includes("copilot presets"));

    // A genuinely installed CLI with the same empty config still exposes presets.
    const realCli = path.join(home, "bin", "copilot-real");
    fs.mkdirSync(path.dirname(realCli), { recursive: true });
    fs.writeFileSync(realCli, 'console.log("copilot 1.0.0");\n', "utf8");
    config.harnesses.copilot.command = realCli;
    const realResult = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.ok(
      realResult.models.some((model) => model.model === "default"),
      "genuinely installed CLI should still get its preset",
    );

    // A legitimate wrapper inside a generic "shim" directory mentioning
    // "was not found" in error handling must NOT be falsely classified as a stub.
    const genericShimDir = path.join(home, "shim");
    fs.mkdirSync(genericShimDir, { recursive: true });
    const wrapperCli = path.join(genericShimDir, "copilot-wrapper");
    fs.writeFileSync(
      wrapperCli,
      'if (!process.env.FOO) console.error("optional config was not found");\n',
      "utf8",
    );
    config.harnesses.copilot.command = wrapperCli;
    const wrapperResult = await discoverModels(config, {
      harnessIds: ["copilot"],
      env,
    });
    assert.ok(
      wrapperResult.models.some((model) => model.model === "default"),
      "legitimate wrapper script in generic shim/ dir should not be misclassified as a stub",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("notifications/progress redacts configured harness env secrets and WaitTasks excludes missing IDs from total", async () => {
  const mock = makeMockEnv();
  const secretToken = "sk-super-secret-progress-token-987654";
  const cfg = defaultUserConfig(mock.env);
  cfg.harnesses.pi.env = { CUSTOM_API_KEY: secretToken };
  const server = new OrchestratorServer({
    env: mock.env,
    disableHistory: true,
  });
  const notifications: Array<Record<string, any>> = [];
  server.setNotificationSink((notification) => {
    notifications.push(notification as Record<string, any>);
  });
  try {
    await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "app_save_config", arguments: { config: cfg } },
    });

    const startRes = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "StartTask",
          arguments: {
            prompt: "[HOLD] progress secret test",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
          },
        },
      }),
    );
    const jobId = (startRes.result as Record<string, any>).structuredContent
      .job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(() => job.status === "running");
    job.addEvent("status", "Step", `Using token ${secretToken} in command`);

    const waitPromise = server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "WaitTasks",
        arguments: { job_ids: [jobId, "nonexistent-job-id"], timeout_seconds: 15 },
        _meta: { progressToken: "redact-and-total" },
      },
    });

    await waitFor(() =>
      notifications.some(
        (n) => n.params?.progressToken === "redact-and-total",
      ),
    );
    fs.writeFileSync(mock.releasePath, "go", "utf8");
    const waitRes = asSingle(await waitPromise);
    assert.equal(waitRes.error, undefined);

    const matching = notifications.filter(
      (n) => n.params?.progressToken === "redact-and-total",
    );
    assert.ok(matching.length >= 2, "expected initial and completion progress");
    for (const n of matching) {
      assert.equal(n.params.total, 1, "missing job IDs must not inflate progress total");
      assert.ok(
        !String(n.params.message).includes(secretToken),
        `secret leaked in progress message: ${n.params.message}`,
      );
    }
    const last = matching.at(-1)!;
    assert.equal(last.params.progress, 1);
    assert.match(String(last.params.message), /1\/1 done/);
    assert.match(String(last.params.message), /1 not found/);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("conversation_id, conversation_title, and role persist across history and inherit on ResumeTask", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({ env: mock.env });
  try {
    const first = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "initial conversation task",
            label: "initial-task",
            role: "execution",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
            conversation_id: "conv-main-1111",
            conversation_title: "Orchestrator Org Tree",
          },
        },
      }),
    );
    assert.equal(first.error, undefined);
    const firstJob = (first.result as Record<string, any>).structuredContent.job;
    assert.equal(firstJob.conversation_id, "conv-main-1111");
    assert.equal(firstJob.conversation_title, "Orchestrator Org Tree");
    assert.equal(firstJob.role, "execution");
    assert.ok(firstJob.session_id, "expected session_id from mock pi");

    const resumed = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "ResumeTask",
          arguments: {
            prompt: "follow-up turn",
            session_id: firstJob.session_id,
            workdir: mock.dir,
          },
        },
      }),
    );
    assert.equal(resumed.error, undefined);
    const resumedJob = (resumed.result as Record<string, any>).structuredContent.job;
    assert.equal(resumedJob.conversation_id, "conv-main-1111");
    assert.equal(resumedJob.conversation_title, "Orchestrator Org Tree");
    assert.equal(resumedJob.role, "execution");

    await server.shutdownAndWait(2500);

    const reloaded = new OrchestratorServer({ env: mock.env });
    try {
      const list = asSingle(
        await reloaded.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "app_list_jobs", arguments: {} },
        }),
      );
      const jobs = (list.result as Record<string, any>).structuredContent.jobs as Array<
        Record<string, any>
      >;
      assert.ok(jobs.length >= 2);
      for (const entry of jobs) {
        assert.equal(entry.conversation_id, "conv-main-1111");
        assert.equal(entry.conversation_title, "Orchestrator Org Tree");
        assert.equal(entry.role, "execution");
      }
    } finally {
      await reloaded.shutdownAndWait(2500);
    }
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("AGY-style agent_name assigns, deduplicates, inherits on ResumeTask, and populates WaitTasks/CheckTasks", async () => {
  const mock = makeMockEnv();
  const server = new OrchestratorServer({ env: mock.env, disableHistory: true });
  try {
    const first = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "audit dispatch logic",
            agent_name: "Dispatch Auditor",
            role: "execution",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
            conversation_id: "conv-naming-1",
          },
        },
      }),
    );
    const job1 = (first.result as Record<string, any>).structuredContent.job;
    assert.equal(job1.agent_name, "Dispatch Auditor");

    const second = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "audit dispatch logic again",
            agent_name: "Dispatch Auditor",
            role: "execution",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
            conversation_id: "conv-naming-1",
          },
        },
      }),
    );
    const job2 = (second.result as Record<string, any>).structuredContent.job;
    assert.equal(job2.agent_name, "Dispatch Auditor 2");

    // Inherit exact agent_name on ResumeTask instead of appending a suffix.
    const resumed = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "ResumeTask",
          arguments: {
            prompt: "continue auditing",
            session_id: job1.session_id,
            workdir: mock.dir,
          },
        },
      }),
    );
    const resumedJob = (resumed.result as Record<string, any>).structuredContent.job;
    assert.equal(resumedJob.agent_name, "Dispatch Auditor");

    // WaitTasks and CheckTasks expose action metadata & agent_names for compact inline UI.
    const waited = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "WaitTasks",
          arguments: { job_ids: [job1.job_id, job2.job_id], timeout_seconds: 10 },
        },
      }),
    );
    const waitSc = (waited.result as Record<string, any>).structuredContent;
    assert.equal(waitSc.action, "wait");
    assert.deepEqual(waitSc.agent_names, ["Dispatch Auditor", "Dispatch Auditor 2"]);

    const checked = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "CheckTasks",
          arguments: { job_ids: [job1.job_id] },
        },
      }),
    );
    const checkSc = (checked.result as Record<string, any>).structuredContent;
    assert.equal(checkSc.action, "check");
    assert.deepEqual(checkSc.agent_names, ["Dispatch Auditor"]);

    // L1: WaitTasks with all-missing IDs returns explicit error with no_matches.
    const missingWait = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "WaitTasks",
          arguments: { job_ids: ["does-not-exist"], timeout_seconds: 5 },
        },
      }),
    );
    const missingRes = missingWait.result as Record<string, any>;
    assert.equal(missingRes.isError, true);
    assert.equal(missingRes.structuredContent.no_matches, true);
  } finally {
    await server.shutdownAndWait(2500);
    mock.cleanup();
  }
});

test("Dispatch audit fixes: H1 sandbox preservation, H3 codex worktree, H5 single-flight resume, H7 advisor guardrails, M2/M4", async () => {
  const mock = makeMockEnv();
  try {
    // H1: prepareResume preserves original read-only sandbox from SessionStore.
    const sessions = new SessionStore();
    sessions.set("sess-ro-1", {
      backend: "pi",
      model: "pi-default",
            sandbox: "read-only",
      harness_id: "pi",
      sandbox: "read-only",
      role: "execution",
      agent_name: "Security Auditor",
    });
    const config = defaultUserConfig(mock.env);
    config.harnesses.pi.command = mock.env.PI_CLI_PATH;
    const roPrep = prepareResume(
      { prompt: "inspect again", session_id: "sess-ro-1", workdir: mock.dir },
      mock.env,
      sessions,
      config,
    );
    assert.equal(roPrep.sandbox, "read-only");
    assert.equal(roPrep.agent_name, "Security Auditor");
    const roCmd = roPrep.createCommand(null);
    assert.ok(roCmd.includes("--tools"));

    // H3: Codex worktree=true uses orchestrator prepareWorkspace instead of --worktree.
    const codexCfg = cloneUserConfig(config);
    codexCfg.harnesses.codex.command = process.execPath;
    const codexWtPrep = prepareExec(
      {
        prompt: "isolated codex work",
        harness: "codex",
        model: "gpt-5.4",
        workdir: mock.dir,
        worktree: true,
      },
      mock.env,
      codexCfg,
    );
    assert.equal(typeof codexWtPrep.prepareWorkspace, "function");
    const codexCmd = codexWtPrep.createCommand(path.join(mock.dir, "out.txt"));
    assert.ok(!codexCmd.includes("--worktree"));

    // H7: Advisor user-gated efforts and proactive ceiling are enforced at runtime.
    assert.throws(
      () =>
        prepareExec(
          {
            prompt: "audit",
            role: "advisor",
            reasoning_effort: "max",
            workdir: mock.dir,
          },
          mock.env,
          codexCfg,
        ),
      /user-gated/i,
    );
    const allowedGated = prepareExec(
      {
        prompt: "audit",
        role: "advisor",
        reasoning_effort: "max",
        allow_user_gated_effort: true,
        workdir: mock.dir,
      },
      mock.env,
      codexCfg,
    );
    assert.equal(allowedGated.reasoning_effort, "max");

    // H7: advisorMaxRetries=0 disables automatic advisor fallback.
    const noRetryCfg = cloneUserConfig(codexCfg);
    noRetryCfg.fallbackAdvisorProfile = "codex-default";
    noRetryCfg.policy.advisorMaxRetries = 0;
    const noRetryPrep = prepareExec(
      { prompt: "audit", role: "advisor", workdir: mock.dir },
      mock.env,
      noRetryCfg,
    );
    assert.equal(noRetryPrep.fallbackPrep, undefined);

    // M4: Out-of-range timeouts rejected directly by prepareExec.
    assert.throws(
      () =>
        prepareExec(
          {
            prompt: "bad timeout",
            harness: "pi",
            model: "pi-default",
            sandbox: "read-only",
            workdir: mock.dir,
            timeout_seconds: 99999999,
          },
          mock.env,
          config,
        ),
      /timeout_seconds/,
    );

    // H5 + M2: Single-flight session resume & enableParallel=false concurrency cap.
    const server = new OrchestratorServer({ env: mock.env, disableHistory: true });
    try {
      const cfg = cloneUserConfig(server.configStore.getConfig());
      cfg.harnesses.pi.command = mock.env.PI_CLI_PATH;
      cfg.maxWorkers = 4;
      cfg.policy.enableParallel = false;
      server.configStore.save(cfg);
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "ListHarnesses", arguments: {} },
      });
      assert.equal(server.manager.semaphore.max, 1);

      const started = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "StartTask",
            arguments: {
              prompt: "[HOLD] active session",
              harness: "pi",
              model: "pi-default",
            sandbox: "read-only",
              workdir: mock.dir,
            },
          },
        }),
      );
      const activeId = (started.result as Record<string, any>).structuredContent
        .job_id as string;
      const activeJob = server.manager.get(activeId);
      assert.ok(activeJob);
      await waitFor(() => activeJob.status === "running" && activeJob.session_id !== null);

      const dupResume = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "ResumeTask",
            arguments: {
              prompt: "concurrent resume must fail",
              session_id: activeJob.session_id,
              workdir: mock.dir,
              async: true,
            },
          },
        }),
      );
      assert.equal((dupResume.result as Record<string, any>).isError, true);
      assert.match(
        String((dupResume.result as Record<string, any>).content?.[0]?.text),
        /already has an active job/i,
      );
      fs.writeFileSync(mock.releasePath, "go", "utf8");
      await waitFor(() => activeJob.status === "done");
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    mock.cleanup();
  }
});

test("executionMaxRetries controls automatic execution retry and fallback budget (0 disables, 1-3 retries bounded)", async () => {
  const dir = tmpDir("harnesses-exec-retries-");
  try {
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const countFile = path.join(dir, "attempts.txt");
    const flakyScript = path.join(dir, "flaky-worker.mjs");
    fs.writeFileSync(
      flakyScript,
      `import fs from "node:fs";
const countFile = ${JSON.stringify(countFile)};
const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0;
const next = prev + 1;
fs.writeFileSync(countFile, String(next), "utf8");
if (next < 2) {
  process.stderr.write("transient 429 rate limit\\n");
  process.exit(1);
}
process.stdout.write("succeeded on attempt " + next + "\\n");
process.exit(0);
`,
      "utf8",
    );

    const env: NodeJS.ProcessEnv = { ...process.env, HARNESSES_DATA_DIR: dataDir };
    const cfg = defaultUserConfig(env);
    cfg.harnesses["flaky"] = {
      id: "flaky",
      type: "custom",
      displayName: "Flaky CLI",
      enabled: true,
      command: process.execPath,
      argsTemplate: [flakyScript],
      promptMode: "stdin",
      outputMode: "text",
    };
    cfg.models.push({
      id: "flaky-exec",
      label: "Flaky Exec",
      harness: "flaky",
      model: "flaky-1",
      role: "execution",
    });
    cfg.defaultExecutionProfile = "flaky-exec";

    // executionMaxRetries = 0: fails immediately on first error without retry or fallback.
    cfg.policy.executionMaxRetries = 0;
    cfg.fallbackExecutionProfile = "codex-default";
    const prepZero = prepareExec(
      { prompt: "no retries", role: "execution", workdir: dir },
      env,
      cfg,
    );
    assert.equal(prepZero.maxRetries, 0);
    assert.equal(prepZero.fallbackPrep, undefined);

    const server = new OrchestratorServer({ env, disableHistory: true });
    try {
      server.configStore.save(cfg);
      const r0 = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "RunTask",
            arguments: { prompt: "fail once with 0 retries", role: "execution", workdir: dir },
          },
        }),
      );
      assert.equal((r0.result as Record<string, any>).isError, true);
      assert.equal(fs.readFileSync(countFile, "utf8"), "1");

      // Reset counter and set executionMaxRetries = 2 (no fallback): recovers on attempt 2.
      fs.unlinkSync(countFile);
      const cfg2 = cloneUserConfig(cfg);
      cfg2.fallbackExecutionProfile = undefined;
      cfg2.policy.executionMaxRetries = 2;
      server.configStore.save(cfg2);

      const r1 = asSingle(
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "RunTask",
            arguments: { prompt: "recover on retry", role: "execution", workdir: dir },
          },
        }),
      );
      const res1 = r1.result as Record<string, any>;
      assert.notEqual(res1.isError, true);
      assert.equal(fs.readFileSync(countFile, "utf8"), "2");
      const job1 = server.manager.get(res1.structuredContent.job_id);
      assert.ok(job1);
      assert.ok(
        job1.events.some((ev) => ev.title === "Retry 1/2"),
        "expected Retry 1/2 timeline event",
      );
    } finally {
      await server.shutdownAndWait(2500);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
