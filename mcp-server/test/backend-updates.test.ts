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
  LEGACY_TOOL_ALIASES,
  TOOL_DEFINITIONS,
  getToolDefinition,
  resolveCanonicalToolName,
} from "../src/tool-definitions.ts";
import { validateToolArguments } from "../src/validation.ts";
import { discoverModels } from "../src/model-discovery.ts";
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

test("legacy worker_* and open_monitor aliases resolve to canonical tools and execute via RPC", async () => {
  assert.deepEqual(LEGACY_TOOL_ALIASES, {
    worker_exec: "RunTask",
    worker_start: "StartTask",
    worker_wait: "WaitTasks",
    worker_status: "CheckTasks",
    worker_resume: "ResumeTask",
    worker_steer: "SteerTask",
    worker_cancel: "CancelTask",
    worker_list_harnesses: "ListHarnesses",
    open_monitor: "OpenMonitor",
  });
  for (const [legacy, canonical] of Object.entries(LEGACY_TOOL_ALIASES)) {
    assert.equal(resolveCanonicalToolName(legacy), canonical);
    assert.equal(resolveCanonicalToolName(canonical), canonical);
    assert.equal(getToolDefinition(legacy)?.name, canonical);
  }
  assert.equal(
    TOOL_DEFINITIONS.some((tool) =>
      Object.prototype.hasOwnProperty.call(LEGACY_TOOL_ALIASES, tool.name),
    ),
    false,
  );
  assert.doesNotThrow(() => validateToolArguments("worker_exec", { prompt: "x" }));
  assert.throws(
    () => validateToolArguments("worker_wait", { job_ids: [] }),
    /non-empty array/,
  );

  const mock = makeMockEnv();
  const server = new OrchestratorServer({
    env: mock.env,
    disableHistory: true,
  });
  try {
    const legacyExec = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "worker_exec",
          arguments: {
            prompt: "legacy alias",
            harness: "pi",
            model: "magpie/deepseek-flash",
            workdir: mock.dir,
          },
        },
      }),
    );
    assert.equal(legacyExec.error, undefined);
    const legacyResult = legacyExec.result as Record<string, any>;
    assert.match(String(legacyResult.content[0].text), /done:legacy alias/);

    const canonicalExec = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "RunTask",
          arguments: {
            prompt: "canonical alias",
            harness: "pi",
            model: "magpie/deepseek-flash",
            workdir: mock.dir,
          },
        },
      }),
    );
    assert.equal(canonicalExec.error, undefined);
    const canonicalResult = canonicalExec.result as Record<string, any>;
    assert.match(String(canonicalResult.content[0].text), /done:canonical alias/);

    const legacyMonitor = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "open_monitor", arguments: {} },
      }),
    );
    const canonicalMonitor = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "OpenMonitor", arguments: {} },
      }),
    );
    assert.equal(legacyMonitor.error, undefined);
    assert.equal(canonicalMonitor.error, undefined);
    assert.equal(
      typeof (legacyMonitor.result as Record<string, any>).structuredContent,
      "object",
    );
    assert.equal(
      typeof (canonicalMonitor.result as Record<string, any>).structuredContent,
      "object",
    );

    const legacyStatus = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "worker_status", arguments: {} },
      }),
    );
    const canonicalStatus = asSingle(
      await server.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "CheckTasks", arguments: {} },
      }),
    );
    assert.deepEqual(
      (legacyStatus.result as Record<string, any>).structuredContent.jobs.map(
        (job: Record<string, any>) => job.job_id,
      ),
      (canonicalStatus.result as Record<string, any>).structuredContent.jobs.map(
        (job: Record<string, any>) => job.job_id,
      ),
    );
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
          model: "magpie/deepseek-flash",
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
    assert.match(finalMessage, /Pi · DeepSeek Flash/);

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
            model: "magpie/deepseek-flash",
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
            model: "magpie/deepseek-flash",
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
        name: "worker_wait",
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
