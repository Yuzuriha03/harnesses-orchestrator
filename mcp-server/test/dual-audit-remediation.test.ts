import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  OrchestratorServer,
  verifyWorktreeGitPointer,
} from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import {
  HistoryStore,
  redactSnapshotSecrets,
  redactTextSecrets,
  type JobSnapshot,
} from "../src/history.ts";
import {
  prepareExec,
  prepareResume,
  resolveHarnessTarget,
} from "../src/exec.ts";
import { runPreparedJob } from "../src/runner.ts";
import { ClaudeStreamParser } from "../src/backends/claude.ts";
import {
  AcpSessionDriver,
  chooseAcpPermissionOption,
  type AcpDriverResult,
} from "../src/backends/acp.ts";
import {
  computePromptTokens,
  computeUsageAnalytics,
} from "../src/usage-analytics.ts";
import {
  collectHarnessEnvSecrets,
  defaultUserConfig,
  MASKED_ENV_VALUE,
  restoreMaskedEnvSecrets,
  saveUserConfig,
} from "../src/user-config.ts";
import {
  createTempWorktree,
  removeTempWorktree,
} from "../src/worktree.ts";
import type {
  EventKind,
  JsonRpcResponse,
  PreparedRun,
  StreamSink,
  TokenUsage,
} from "../src/types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WAIT_SCRIPT = path.resolve(__dirname, "..", "dist", "wait.mjs");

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

function makePrep(
  backend: PreparedRun["backend"],
  model: string,
  script: string,
  sandbox: PreparedRun["sandbox"],
  workdir: string,
): PreparedRun {
  return {
    backend,
    harness_id: backend,
    model,
    reasoning_effort: null,
    prompt: "test",
    label: null,
    workdir,
    worktree: null,
    cwd: workdir,
    sandbox,
    resumeSessionId: null,
    createCommand: () => [process.execPath, "-e", script],
  };
}

function hasGit(t: test.TestContext): boolean {
  const check = spawnSync("git", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (check.error || check.status !== 0) {
    t.skip("git is not available");
    return false;
  }
  return true;
}

function initGitRepo(repo: string): void {
  const run = (args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(
      result.status,
      0,
      `git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
    );
  };
  run(["init"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "before\n", "utf8");
  run(["add", "a.txt"]);
  run(["commit", "-m", "initial commit"]);
}

async function getDeadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid;
  assert.ok(typeof pid === "number" && pid > 0);
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return pid;
    }
    await delay(10);
  }
  return pid;
}

function runWaitCli(
  script: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Codex Resume Sandbox (H1)
// ---------------------------------------------------------------------------

test("H1: prepareResume for Codex passes sandbox_mode=read-only to buildCodexResumeArgs", () => {
  const dir = tmpDir("dual-h1-");
  try {
    const config = defaultUserConfig({});
    config.harnesses.codex = {
      ...config.harnesses.codex,
      enabled: true,
      command: process.execPath,
    };
    const prep = prepareResume(
      {
        prompt: "resume codex",
        session_id: "sess-codex-1",
        harness: "codex",
        model: "codex-default",
        sandbox: "read-only",
        workdir: dir,
      },
      {},
      undefined,
      config,
    );
    assert.equal(prep.backend, "codex");
    assert.equal(prep.sandbox, "read-only");
    const argv = prep.createCommand(path.join(dir, "last-message.txt"));
    assert.deepEqual(argv.slice(1, 3), ["exec", "resume"]);
    const configIndex = argv.indexOf('sandbox_mode="read-only"');
    assert.ok(configIndex > 0, `expected sandbox_mode override in ${argv.join(" ")}`);
    assert.equal(argv[configIndex - 1], "-c");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Advisor Fallback Sandbox Preservation (H2)
// ---------------------------------------------------------------------------

test("H2: advisor fallback preserves read-only sandbox and updates job.originSandbox", async () => {
  const dir = tmpDir("dual-h2-");
  try {
    const config = defaultUserConfig({});
    config.harnesses.claude = {
      ...config.harnesses.claude,
      enabled: true,
      command: process.execPath,
    };
    config.harnesses.codex = {
      ...config.harnesses.codex,
      enabled: true,
      command: process.execPath,
    };
    config.policy.autoFallback = true;
    config.fallbackAdvisorProfile = "codex-default";
    const advisorPrep = prepareExec(
      { prompt: "advisor audit", role: "advisor", workdir: dir },
      {},
      config,
    );
    assert.equal(advisorPrep.sandbox, "read-only");
    assert.ok(advisorPrep.fallbackPrep);
    const fallbackPrep = advisorPrep.fallbackPrep();
    assert.ok(fallbackPrep);
    assert.equal(fallbackPrep.harness_id, "codex");
    assert.equal(fallbackPrep.sandbox, "read-only");

    const manager = new JobManager({ env: {}, maxWorkers: 1 });
    const job = manager.createJob({
      prompt: "advisor fallback job",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "primary-model",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
      originSandbox: "workspace-write",
      role: "advisor",
    });
    const piSuccess = `process.stdout.write(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"fallback ok"}],stopReason:"stop"}})+"\\n");`;
    const primary = makePrep(
      "pi",
      "primary-model",
      "process.exit(1);",
      "workspace-write",
      dir,
    );
    primary.maxRetries = 1;
    primary.fallbackPrep = () =>
      makePrep("pi", "pi-default", piSuccess, "read-only", dir);
    await manager.startJob(job, primary);
    assert.equal(job.status, "done");
    assert.equal(job.fallback_used, true);
    assert.equal(job.originSandbox, "read-only");
    assert.equal(job.summary().sandbox, "read-only");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. ACP allow_once & Move Path Containment (H3)
// ---------------------------------------------------------------------------

test("H3: ACP permissions prefer allow_once over allow_always and reject out-of-cwd move destinations", () => {
  const cwd = tmpDir("dual-h3-");
  try {
    const options = [
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "reject-once", kind: "reject_once" },
    ];
    const inside = path.join(cwd, "inside.ts");

    assert.deepEqual(
      chooseAcpPermissionOption(
        { options, toolCall: { kind: "read" } },
        "read-only",
        cwd,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options, toolCall: { kind: "read" } },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      chooseAcpPermissionOption(
        {
          options,
          toolCall: { kind: "edit", locations: [{ path: inside }] },
        },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );

    const onlyAlways = [
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-once", kind: "reject_once" },
    ];
    assert.deepEqual(
      chooseAcpPermissionOption(
        { options: onlyAlways, toolCall: { kind: "read" } },
        "read-only",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    assert.deepEqual(
      chooseAcpPermissionOption(
        {
          options: onlyAlways,
          toolCall: { kind: "edit", locations: [{ path: inside }] },
        },
        "workspace-write",
        cwd,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    assert.deepEqual(
      chooseAcpPermissionOption(
        {
          options: [{ optionId: "allow-always", kind: "allow_always" }],
          toolCall: { kind: "read" },
        },
        "read-only",
        cwd,
      ),
      { outcome: "cancelled" },
    );

    const outside = path.join(path.dirname(cwd), "escape.txt");
    for (const destination of [outside, "../escape.txt"]) {
      assert.deepEqual(
        chooseAcpPermissionOption(
          {
            options,
            toolCall: {
              kind: "move",
              locations: [{ path: inside }],
              rawInput: { destination },
            },
          },
          "workspace-write",
          cwd,
        ),
        { outcome: "selected", optionId: "reject-once" },
        `move destination ${destination} must be rejected`,
      );
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Worktree .git Pointer Tampering Guard (H4)
// ---------------------------------------------------------------------------

test("H4: app_worktree_action rejects a tracked worktree with a tampered .git pointer", async (t) => {
  if (!hasGit(t)) return;
  const dir = tmpDir("dual-h4-data-");
  const repo = tmpDir("dual-h4-repo-");
  const outside = tmpDir("dual-h4-outside-");
  let worktree: string | null = null;
  const server = new OrchestratorServer({
    env: { ...process.env, HARNESSES_DATA_DIR: dir },
    disableHistory: true,
  });
  try {
    initGitRepo(repo);
    worktree = createTempWorktree(repo);
    assert.equal(verifyWorktreeGitPointer(worktree, repo), true);

    const fakeTarget = path.join(outside, "fake-gitdir");
    fs.mkdirSync(fakeTarget, { recursive: true });
    const pointerPath = path.join(worktree, ".git");
    try {
      fs.chmodSync(pointerPath, 0o666);
    } catch {
      // best effort on Windows
    }
    fs.rmSync(pointerPath, { force: true });
    fs.writeFileSync(pointerPath, `gitdir: ${fakeTarget}\n`, "utf8");
    assert.equal(verifyWorktreeGitPointer(worktree, repo), false);

    const job = server.manager.createJob({
      prompt: "tampered pointer",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: repo,
      worktree,
    });
    job.status = "done";
    job.finished_at_ms = Date.now();

    for (const [index, action] of (["diff", "apply"] as const).entries()) {
      const result = await callTool(server, index + 1, "app_worktree_action", {
        job_id: job.job_id,
        action,
      });
      assert.equal(
        result.isError,
        true,
        `${action} must reject tampered .git pointer`,
      );
      assert.match(
        String(result.content?.[0]?.text ?? ""),
        /Refusing worktree (action|apply)/,
      );
    }
  } finally {
    server.shutdown();
    if (worktree && fs.existsSync(worktree)) {
      try {
        removeTempWorktree(worktree);
      } catch {
        // best effort
      }
      if (fs.existsSync(worktree)) {
        fs.rmSync(worktree, { recursive: true, force: true });
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Redaction Precision & Completeness (H5, H6, L4, L5, L10)
// ---------------------------------------------------------------------------

test("H5: short non-secret harness.env values do not redact job IDs or outputs", () => {
  const config = defaultUserConfig({});
  config.harnesses.pi.env = { NO_COLOR: "1", CI: "true" };
  const secrets = collectHarnessEnvSecrets(config, {});
  assert.equal(secrets.includes("1"), false);
  assert.equal(secrets.includes("true"), false);

  const text = "job id job1true output 1 true";
  assert.equal(redactTextSecrets(text, secrets), text);

  const snapshot = {
    job_id: "job1true001",
    label: "output 1 true",
  } as unknown as JobSnapshot;
  const redacted = redactSnapshotSecrets(snapshot, secrets);
  assert.equal(redacted.job_id, "job1true001");
  assert.equal(redacted.label, "output 1 true");
});

test("H6: secret patterns keep source paths and service names while redacting real sk tokens", () => {
  const skAnt = "sk-ant-" + "abcdefghijklmnopqrstuvwx";
  const skPlain = "sk-" + "abcdefghijklmnopqrstuvwx1234";
  const text = [
    "edit src/components/task-editor-panel-long-name.tsx",
    "and disk-cache-service-123456",
    `with ${skAnt}`,
    `and ${skPlain}`,
  ].join(" ");
  const redacted = redactTextSecrets(text, []);
  assert.ok(
    redacted.includes("src/components/task-editor-panel-long-name.tsx"),
    redacted,
  );
  assert.ok(redacted.includes("disk-cache-service-123456"), redacted);
  assert.equal(redacted.includes(skAnt), false);
  assert.equal(redacted.includes(skPlain), false);
  assert.ok(redacted.includes("[REDACTED]"));
});

test("L4: JSON-escaped secrets are redacted from serialized JSON strings", () => {
  const secret = 'line one\nline two "quoted"';
  const serialized = JSON.stringify({ output: `before ${secret} after` });
  assert.equal(serialized.includes(secret), false);
  const redacted = redactTextSecrets(serialized, [secret]);
  assert.equal(redacted.includes("line one"), false);
  assert.equal(
    redacted.includes(JSON.stringify(secret).slice(1, -1)),
    false,
  );
  assert.ok(redacted.includes("[REDACTED]"));
});

test("L5: rotated secrets stay redacted for already-captured in-memory job events", async () => {
  const dir = tmpDir("dual-l5-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const oldSecret = "old-secret-value-1234567890";
  const newSecret = "new-secret-value-0987654321";
  const initial = defaultUserConfig(env);
  initial.harnesses.pi.env = { API_KEY: oldSecret };
  saveUserConfig(initial, { env });
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const job = server.manager.createJob({
      prompt: "secret test",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
    });
    job.addEvent("message", "Assistant message", `captured ${oldSecret}`);
    job.final_output = `final ${oldSecret}`;
    job.status = "done";
    job.finished_at_ms = Date.now();

    const rotated = defaultUserConfig(env);
    rotated.harnesses.pi.env = { API_KEY: newSecret };
    const saved = await callTool(server, 1, "app_save_config", {
      config: rotated,
    });
    assert.notEqual(saved.isError, true, JSON.stringify(saved));

    const got = await callTool(server, 2, "app_get_job", {
      job_id: job.job_id,
    });
    const serialized =
      JSON.stringify(got.content) + JSON.stringify(got.structuredContent);
    assert.equal(serialized.includes(oldSecret), false);
    assert.ok(serialized.includes("[REDACTED]"));
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L10: restoreMaskedEnvSecrets throws for unresolved MASKED_ENV_VALUE", () => {
  const existing = defaultUserConfig({});
  const raw = {
    ...existing,
    harnesses: {
      ...existing.harnesses,
      pi: {
        ...existing.harnesses.pi,
        env: { API_KEY: MASKED_ENV_VALUE },
      },
    },
  };
  assert.throws(
    () => restoreMaskedEnvSecrets(raw, existing),
    /Cannot save unresolved masked placeholder/,
  );

  const withSecret = defaultUserConfig({});
  withSecret.harnesses.pi.env = { API_KEY: "resolved-secret-123456" };
  const restored = restoreMaskedEnvSecrets(raw, withSecret) as Record<string, any>;
  assert.equal(
    restored.harnesses.pi.env.API_KEY,
    "resolved-secret-123456",
  );
});

// ---------------------------------------------------------------------------
// 6. Dirty Worktree Protection (H7) & Removed-Worktree Resume Guard (M4)
// ---------------------------------------------------------------------------

test("H7: clearFinished skips dirty worktrees while deleting clean worktrees", (t) => {
  if (!hasGit(t)) return;
  const dir = tmpDir("dual-h7-data-");
  const repo = tmpDir("dual-h7-repo-");
  let dirty: string | null = null;
  let clean: string | null = null;
  const manager = new JobManager({ env: {}, maxWorkers: 2 });
  try {
    initGitRepo(repo);
    dirty = createTempWorktree(repo);
    clean = createTempWorktree(repo);
    fs.writeFileSync(path.join(dirty, "a.txt"), "uncommitted change\n", "utf8");

    const dirtyJob = manager.createJob({
      prompt: "dirty",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: repo,
      worktree: dirty,
    });
    dirtyJob.status = "done";
    dirtyJob.finished_at_ms = Date.now();
    const cleanJob = manager.createJob({
      prompt: "clean",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: repo,
      worktree: clean,
    });
    cleanJob.status = "done";
    cleanJob.finished_at_ms = Date.now();

    const removed = manager.clearFinished();
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(dirty), true, "dirty worktree must be preserved");
    assert.equal(fs.existsSync(clean), false, "clean worktree must be removed");
  } finally {
    for (const wt of [dirty, clean]) {
      if (!wt || !fs.existsSync(wt)) continue;
      try {
        removeTempWorktree(wt);
      } catch {
        // best effort
      }
      if (fs.existsSync(wt)) {
        fs.rmSync(wt, { recursive: true, force: true });
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("M4: resuming a job whose isolated worktree was removed refuses silent main-repo fallback", async () => {
  const dir = tmpDir("dual-m4-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const job = server.manager.createJob({
      prompt: "isolated task",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
      originSandbox: "read-only",
      originWorktreeFlag: true,
    });
    job.session_id = "sess-removed-worktree";
    job.status = "done";
    job.finished_at_ms = Date.now();

    const resumed = await callTool(server, 1, "ResumeTask", {
      session_id: "sess-removed-worktree",
      prompt: "continue after removal",
    });
    assert.equal(resumed.isError, true);
    assert.match(
      String(resumed.content?.[0]?.text ?? ""),
      /isolated worktree was removed/,
    );
    assert.equal(server.manager.size, 1);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. ACP Replay Ignore (M1) & Incomplete Stream Guard (M2)
// ---------------------------------------------------------------------------

test("M1: AcpSessionDriver ignores replayed session/update chunks and tool calls during session/load", () => {
  const sink = new FakeSink();
  const sent: Array<Record<string, unknown>> = [];
  const results: AcpDriverResult[] = [];
  const driver = new AcpSessionDriver({
    sink,
    prompt: "continue session",
    cwd: os.tmpdir(),
    sandbox: "read-only",
    resumeSessionId: "sess-replay",
    sendMessage: (msg) => sent.push(msg),
    onDone: (result) => results.push(result),
  });
  driver.start();
  driver.feedMessage({
    jsonrpc: "2.0",
    id: 1,
    result: { agentCapabilities: { loadSession: true } },
  });
  assert.equal(sent.at(-1)?.method, "session/load");

  // Replayed history events arriving during session/load must be ignored.
  driver.feedMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "old replayed transcript" },
      },
    },
  });
  driver.feedMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "old-tool",
        kind: "read",
        title: "Replayed tool",
      },
    },
  });
  assert.equal(sink.events.length, 0);
  assert.equal(driver.finalMessage, "");

  driver.feedMessage({
    jsonrpc: "2.0",
    id: 2,
    result: { sessionId: "sess-replay" },
  });
  assert.equal(sent.at(-1)?.method, "session/prompt");

  driver.feedMessage({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "fresh reply" },
      },
    },
  });
  driver.feedMessage({
    jsonrpc: "2.0",
    id: 4,
    result: { stopReason: "end_turn" },
  });

  assert.equal(results.length, 1);
  assert.equal(results[0]?.finalMessage, "fresh reply");
  assert.ok(
    sink.events.some(
      (event) => event.kind === "message" && event.text === "fresh reply",
    ),
  );
  assert.equal(
    sink.events.some((event) => event.text.includes("old replayed transcript")),
    false,
  );
  assert.equal(
    sink.events.some(
      (event) => event.kind === "tool_call" && event.text.includes("Replayed tool"),
    ),
    false,
  );
});

test("M2: strict-terminal backends fail incomplete streams on clean exit without terminal events", async () => {
  const manager = new JobManager({ env: {}, maxWorkers: 2 });
  const makeRunning = (backend: PreparedRun["backend"], model: string) => {
    const job = manager.createJob({
      prompt: "partial stream",
      label: null,
      backend,
      harness_id: backend,
      model,
      reasoning_effort: null,
      workdir: process.cwd(),
      worktree: null,
    });
    job.status = "running";
    return job;
  };

  const claudeJob = makeRunning("claude", "claude-sonnet");
  const claudeScript = `process.stdout.write(JSON.stringify({type:"assistant",message:{id:"m1",role:"assistant",content:[{type:"text",text:"partial claude"}],usage:{input_tokens:5,output_tokens:2}}})+"\\n"); process.exit(0);`;
  const claudeOutcome = await runPreparedJob(
    claudeJob,
    makePrep("claude", "claude-sonnet", claudeScript, "read-only", process.cwd()),
    {},
  );
  assert.equal(claudeOutcome.isError, true);
  assert.match(String(claudeOutcome.error), /incomplete stream/);
  assert.equal(claudeOutcome.finalOutput, "partial claude");

  const codexJob = makeRunning("codex", "gpt-5.4");
  const codexScript = `process.stdout.write(JSON.stringify({type:"item.completed",item:{id:"m1",type:"agent_message",text:"partial codex"}})+"\\n"); process.exit(0);`;
  const codexOutcome = await runPreparedJob(
    codexJob,
    makePrep("codex", "gpt-5.4", codexScript, "read-only", process.cwd()),
    {},
  );
  assert.equal(codexOutcome.isError, true);
  assert.match(String(codexOutcome.error), /incomplete stream/);
  assert.equal(codexOutcome.finalOutput, "partial codex");
});

// ---------------------------------------------------------------------------
// 8. Per-Attempt Fallback Usage & TPS (M3)
// ---------------------------------------------------------------------------

test("M3: usage analytics attributes failed primary tokens to primary model and computes fallback TPS from final attempt only", () => {
  const analytics = computeUsageAnalytics(
    [
      {
        job_id: "fallback-job",
        backend: "claude",
        harness_id: "claude",
        model: "fallback-model",
        status: "done",
        started_at_ms: 1_000_000,
        run_started_at_ms: 1_002_000,
        finished_at_ms: 1_005_000,
        generation_ms: 2_000,
        usage: {
          input_tokens: 1_100,
          output_tokens: 520,
          total_tokens: 1_620,
        },
        final_attempt_usage: {
          input_tokens: 100,
          output_tokens: 20,
          total_tokens: 120,
        },
        prior_attempts: [
          {
            backend: "claude",
            harness_id: "claude",
            model: "primary-model",
            usage: {
              input_tokens: 1_000,
              output_tokens: 500,
              total_tokens: 1_500,
            },
          },
        ],
      },
    ],
    { now_ms: 2_000_000 },
  );

  const primary = analytics.by_model.find(
    (entry) => entry.model === "primary-model",
  );
  const fallback = analytics.by_model.find(
    (entry) => entry.model === "fallback-model",
  );
  assert.ok(primary, "primary model bucket missing");
  assert.ok(fallback, "fallback model bucket missing");

  assert.equal(primary.total_tokens, 1_500);
  assert.equal(primary.output_tokens, 500);
  assert.equal(primary.input_tokens, 1_000);
  assert.equal(primary.avg_tps, null);

  assert.equal(fallback.total_tokens, 120);
  assert.equal(fallback.output_tokens, 20);
  assert.equal(fallback.input_tokens, 100);
  assert.equal(
    fallback.avg_tps,
    10,
    "TPS must use final attempt output (20) over 2s, not cumulative 520",
  );
  assert.equal(analytics.totals.avg_tps, 10);
});

// ---------------------------------------------------------------------------
// 9. Dead-Server wait.mjs Detection (M5)
// ---------------------------------------------------------------------------

test("M5: wait.mjs reports lost promptly when a non-terminal signal references a dead server_pid", async (t) => {
  if (!fs.existsSync(WAIT_SCRIPT)) {
    t.skip(`wait.mjs not built at ${WAIT_SCRIPT}`);
    return;
  }
  const dir = tmpDir("dual-m5-");
  try {
    const deadPid = await getDeadPid();
    const jobId = "deadjob0001";
    const record = {
      job_id: jobId,
      status: "running",
      terminal: false,
      agent_name: "Dead Worker",
      label: null,
      backend: "pi",
      model: "pi-default",
      session_id: "sess-dead",
      worktree: null,
      elapsed_seconds: 3,
      started_at_ms: Date.now() - 3000,
      finished_at_ms: null,
      updated_at_ms: Date.now(),
      last_activity: "Running",
      error: null,
      server_pid: deadPid,
    };
    fs.writeFileSync(
      path.join(dir, `${jobId}.json`),
      `${JSON.stringify(record)}\n`,
      "utf8",
    );
    const started = Date.now();
    const result = await runWaitCli(WAIT_SCRIPT, [
      "--dir",
      dir,
      "--mode",
      "all",
      "--timeout",
      "10",
      jobId,
    ]);
    const elapsed = Date.now() - started;
    assert.equal(result.code, 0, result.stderr);
    assert.ok(elapsed < 3000, `wait.mjs should exit promptly, took ${elapsed}ms`);
    assert.match(result.stdout, new RegExp(`${jobId}.*\\[lost\\]`));
    assert.match(result.stdout, /Owning MCP server process exited unexpectedly/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Config Error Surfacing & Backup (M7) + Disabled Default Fallback (M8)
// ---------------------------------------------------------------------------

test("M7: broken config.json surfaces config_error and backs up to config.json.bak on save", async () => {
  const dir = tmpDir("dual-m7-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const configPath = path.join(dir, "config.json");
  const broken = "{ definitely not valid json\n";
  fs.writeFileSync(configPath, broken, "utf8");
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const before = await callTool(server, 1, "app_get_config", {});
    const beforeSc = before.structuredContent as Record<string, any>;
    assert.equal(typeof beforeSc.config_error, "string");
    assert.ok(beforeSc.config_error.length > 0);

    const saved = await callTool(server, 2, "app_save_config", {
      config: defaultUserConfig(env),
    });
    assert.notEqual(saved.isError, true, JSON.stringify(saved));
    const backupPath = `${configPath}.bak`;
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(fs.readFileSync(backupPath, "utf8"), broken);

    const after = await callTool(server, 3, "app_get_config", {});
    assert.equal(
      (after.structuredContent as Record<string, any>).config_error,
      null,
    );
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("M8: disabling the default execution profile harness falls through to an enabled profile", async () => {
  const dir = tmpDir("dual-m8-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const config = defaultUserConfig(env);
  config.harnesses.codex.enabled = false;
  saveUserConfig(config, { env });

  const target = resolveHarnessTarget(config, "", "", { role: "execution" });
  assert.equal(target.harness.id, "pi");
  assert.equal(target.profile?.id, "pi-default");

  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const listed = await callTool(server, 1, "ListHarnesses", {});
    const sc = listed.structuredContent as Record<string, any>;
    assert.equal(sc.defaultExecutionProfile, "pi-default");
    assert.equal(
      (sc.harnesses as Array<Record<string, any>>).some((h) => h.id === "codex"),
      false,
    );
    assert.equal(
      (sc.models as Array<Record<string, any>>).some((m) => m.harness === "codex"),
      false,
    );
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. Claude Multi-Turn Usage & System Activity (L3 + Side Question #5)
// ---------------------------------------------------------------------------

test("L3: Claude cache_creation_input_tokens is parsed and included in computePromptTokens", () => {
  const sink = new FakeSink();
  const parser = new ClaudeStreamParser(sink);
  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg-cache",
        role: "assistant",
        usage: {
          input_tokens: 100,
          output_tokens: 5,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 30,
        },
        content: [{ type: "text", text: "cached reply" }],
      },
    }),
  );
  assert.equal(parser.usage?.cache_creation_tokens, 30);
  assert.equal(parser.usage?.cache_read_tokens, 20);
  assert.equal(
    computePromptTokens("claude", {
      input_tokens: 100,
      cache_read_tokens: 20,
      cache_creation_tokens: 30,
    }),
    150,
  );
  assert.equal(computePromptTokens("claude", parser.usage), 150);
});

test("Side Q5: ClaudeStreamParser accumulates distinct message.id output tokens and ignores non-init system subtypes", () => {
  const sink = new FakeSink();
  const parser = new ClaudeStreamParser(sink);

  parser.feedLine(
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-c1" }),
  );
  assert.equal(sink.activities.at(-1), "Claude session initialized");

  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg-a",
        role: "assistant",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "text", text: "turn A" }],
      },
    }),
  );
  assert.equal(parser.usage?.output_tokens, 5);

  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg-b",
        role: "assistant",
        usage: { input_tokens: 20, output_tokens: 7 },
        content: [{ type: "text", text: "turn B" }],
      },
    }),
  );
  assert.equal(parser.usage?.output_tokens, 12);
  assert.equal(parser.usage?.input_tokens, 30);

  // Duplicate delivery of the same message id must not double-count.
  parser.feedLine(
    JSON.stringify({
      type: "assistant",
      message: {
        id: "msg-a",
        role: "assistant",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "text", text: "turn A" }],
      },
    }),
  );
  assert.equal(parser.usage?.output_tokens, 12);

  const activityBefore = sink.activities.at(-1);
  assert.match(String(activityBefore), /^Message:/);
  parser.feedLine(
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      session_id: "sess-c1",
    }),
  );
  assert.equal(sink.activities.at(-1), activityBefore);
  assert.equal(
    sink.activities.filter((entry) => entry === "Claude session initialized")
      .length,
    1,
  );
});

// ---------------------------------------------------------------------------
// 12. Side Question #1, #2, #3: clear_queue, preserve_queue, Crash Checkpointing
// ---------------------------------------------------------------------------

test("Side Q1: SteerTask(mode=clear_queue) clears queued follow-ups without cancelling a running job", async () => {
  const dir = tmpDir("dual-q1-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const job = server.manager.createJob({
      prompt: "running task",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "pi-default",
      reasoning_effort: null,
      workdir: dir,
      worktree: null,
      originSandbox: "read-only",
    });
    job.status = "running";
    server.manager.queueFollowup(job, {
      prompt: "queued one",
      requested_at_ms: Date.now(),
    });
    server.manager.queueFollowup(job, {
      prompt: "queued two",
      requested_at_ms: Date.now(),
    });
    assert.equal(job.pendingFollowups.length, 2);

    const cleared = await callTool(server, 1, "SteerTask", {
      job_id: job.job_id,
      mode: "clear_queue",
    });
    assert.notEqual(cleared.isError, true, JSON.stringify(cleared));
    const sc = cleared.structuredContent as Record<string, any>;
    assert.equal(sc.status, "queue_cleared");
    assert.equal(sc.mode, "clear_queue");
    assert.equal(sc.cleared_count, 2);
    assert.equal(sc.queued_count, 0);
    assert.equal(job.pendingFollowups.length, 0);
    assert.equal(job.status, "running");
    assert.equal(job.cancelled, false);
    assert.ok(job.events.some((event) => event.title === "Follow-up queue cleared"));
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Side Q2: SteerTask(mode=interrupt) clears queued follow-ups by default and preserves them with preserve_queue=true", async () => {
  const dir = tmpDir("dual-q2-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const cliPath = path.join(dir, "mock-pi-hold.mjs");
  fs.writeFileSync(
    cliPath,
    `
process.stdin.resume();
process.stdin.on("data", () => {});
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "session", id: "mock-steer-session" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } }) + "\\n");
  process.exit(0);
}, 1200);
`,
    "utf8",
  );
  const env = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: cliPath,
  };
  const server = new OrchestratorServer({
    env,
    maxWorkers: 3,
    disableHistory: true,
  });
  try {
    const makeRunningParent = (sessionId: string, prompts: string[]) => {
      const job = server.manager.createJob({
        prompt: "original turn",
        label: null,
        backend: "pi",
        harness_id: "pi",
        model: "pi-default",
        reasoning_effort: null,
        workdir: dir,
        worktree: null,
        originSandbox: "read-only",
      });
      job.session_id = sessionId;
      job.status = "running";
      for (const prompt of prompts) {
        server.manager.queueFollowup(job, {
          prompt,
          requested_at_ms: Date.now(),
        });
      }
      return job;
    };

    const parentCleared = makeRunningParent("sess-int-cleared", [
      "old queued A",
      "old queued B",
    ]);
    const clearedResult = await callTool(server, 1, "SteerTask", {
      job_id: parentCleared.job_id,
      prompt: "new direction",
      mode: "interrupt",
    });
    assert.notEqual(clearedResult.isError, true, JSON.stringify(clearedResult));
    const clearedSc = clearedResult.structuredContent as Record<string, any>;
    const clearedNext = server.manager.get(clearedSc.job_id as string);
    assert.ok(clearedNext);
    assert.equal(parentCleared.status, "cancelled");
    assert.equal(clearedNext.pendingFollowups.length, 0);

    const parentPreserved = makeRunningParent("sess-int-preserved", [
      "keep queued A",
      "keep queued B",
    ]);
    const preservedResult = await callTool(server, 2, "SteerTask", {
      job_id: parentPreserved.job_id,
      prompt: "new direction with queue",
      mode: "interrupt",
      preserve_queue: true,
    });
    assert.notEqual(
      preservedResult.isError,
      true,
      JSON.stringify(preservedResult),
    );
    const preservedSc = preservedResult.structuredContent as Record<string, any>;
    const preservedNext = server.manager.get(preservedSc.job_id as string);
    assert.ok(preservedNext);
    assert.equal(parentPreserved.status, "cancelled");
    assert.deepEqual(
      preservedNext.pendingFollowups.map((entry) => entry.prompt),
      ["keep queued A", "keep queued B"],
    );
  } finally {
    await server.shutdownAndWait(2500);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Side Q3: active job checkpoint recovers as crash error and populates SessionStore metadata", () => {
  const dir = tmpDir("dual-q3-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const manager = new JobManager({ env, maxWorkers: 1 });
  try {
    const job = manager.createJob({
      prompt: "active checkpoint job",
      label: "crash-test",
      backend: "claude",
      harness_id: "claude",
      model: "sonnet",
      reasoning_effort: "high",
      workdir: dir,
      worktree: null,
      originSandbox: "read-only",
      originWorktreeFlag: true,
      role: "advisor",
      agent_name: "Auditor",
      conversation_id: "conv-crash",
      conversation_title: "Crash conversation",
    });
    job.session_id = "sess-crash-1";
    job.status = "running";

    const snapshots = manager.exportHistorySnapshots();
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0]?.checkpoint, true);
    const store = new HistoryStore({
      path: path.join(dir, "history.json"),
      debounceMs: 0,
    });
    store.schedule(snapshots);
    store.flush();

    const raw = JSON.parse(
      fs.readFileSync(path.join(dir, "history.json"), "utf8"),
    ) as { jobs: Array<Record<string, any>> };
    assert.equal(raw.jobs[0]?.status, "running");
    assert.equal(raw.jobs[0]?.checkpoint, true);

    const server = new OrchestratorServer({ env });
    try {
      const recovered = server.manager.get(job.job_id);
      assert.ok(recovered, "recovered job missing");
      assert.equal(recovered.status, "error");
      assert.equal(recovered.from_history, true);
      assert.ok(
        recovered.events.some((event) => event.title === "Crash recovered"),
      );
      assert.match(String(recovered.error), /crash|restart/i);

      const session = server.manager.sessions.get("sess-crash-1");
      assert.ok(session, "SessionStore metadata missing");
      assert.equal(session.role, "advisor");
      assert.equal(session.reasoning_effort, "high");
      assert.equal(session.sandbox, "read-only");
      assert.equal(session.origin_worktree, true);
    } finally {
      server.shutdown();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
