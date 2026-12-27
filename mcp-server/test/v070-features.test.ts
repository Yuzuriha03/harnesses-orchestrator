import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { OrchestratorServer } from "../src/server.ts";
import {
  isNonRetryableWorkerError,
  JobManager,
  type Job,
} from "../src/jobs.ts";
import { runPreparedJob } from "../src/runner.ts";
import {
  MAX_CONTEXT_FILES,
  prepareExec,
  prepareResume,
  resolveContextFiles,
} from "../src/exec.ts";
import { createTempWorktree } from "../src/worktree.ts";
import {
  defaultUserConfig,
  saveUserConfig,
  validateUserConfig,
  type HarnessConfig,
  type UserConfig,
} from "../src/user-config.ts";
import { getToolDefinition } from "../src/tool-definitions.ts";
import type { PreparedRun } from "../src/types.ts";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 4000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(intervalMs);
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(response && !Array.isArray(response));
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

function gitRun(args: string[], cwd?: string) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
}

function gitAvailable(): boolean {
  const check = spawnSync("git", ["--version"], {
    encoding: "utf8",
    windowsHide: true,
  });
  return !check.error && check.status === 0;
}

function initRepo(): string {
  const repo = tmpDir("v070-repo-");
  assert.equal(gitRun(["init"], repo).status, 0);
  assert.equal(
    gitRun(["config", "user.email", "test@example.com"], repo).status,
    0,
  );
  assert.equal(gitRun(["config", "user.name", "Test"], repo).status, 0);
  assert.equal(gitRun(["config", "core.autocrlf", "false"], repo).status, 0);
  return repo;
}

function commitAll(repo: string, message: string): void {
  assert.equal(gitRun(["add", "-A"], repo).status, 0);
  const commit = gitRun(["commit", "-m", message], repo);
  assert.equal(commit.status, 0, commit.stderr || commit.stdout);
}

function cleanupPaths(...paths: string[]): void {
  for (const target of paths) {
    if (!target) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function makeGitBackedJob(
  server: OrchestratorServer,
  repo: string,
  worktree: string,
  status: Job["status"] = "done",
): Job {
  const job = server.manager.createJob({
    prompt: "worktree task",
    label: "worktree-job",
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: "high",
    workdir: repo,
    worktree,
  });
  job.status = status;
  if (status === "done") job.finished_at_ms = Date.now();
  return job;
}

function fakePrep(
  script: string,
  backend: "pi" | "codex" = "pi",
): PreparedRun {
  return {
    backend,
    harness_id: backend,
    model: backend === "pi" ? "magpie/deepseek-flash" : "gpt-6.3-astra",
    reasoning_effort: null,
    prompt: "test",
    label: null,
    workdir: process.cwd(),
    worktree: null,
    cwd: process.cwd(),
    sandbox: "danger-full-access",
    resumeSessionId: null,
    createCommand: () => [process.execPath, "-e", script],
  };
}

function createRunningJob(
  manager: JobManager,
  backend: "pi" | "codex" = "pi",
): Job {
  const job = manager.createJob({
    prompt: "test",
    label: null,
    backend,
    model: backend === "pi" ? "magpie/deepseek-flash" : "gpt-6.3-astra",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  job.status = "running";
  return job;
}

interface FallbackEnvSetup {
  dir: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  logPath: string;
  config: UserConfig;
  cleanup: () => void;
}

function customHarness(
  id: string,
  scriptPath: string,
  displayName: string,
): HarnessConfig {
  return {
    id,
    type: "custom",
    displayName,
    enabled: true,
    command: process.execPath,
    argsTemplate: [scriptPath],
    outputMode: "text",
  };
}

function setupFallbackEnv(options: {
  primaryScript: string;
  fallbackScript: string;
  configure?: (config: UserConfig) => void;
}): FallbackEnvSetup {
  const dir = tmpDir("v070-fallback-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const primaryPath = path.join(dir, "primary.cjs");
  const fallbackPath = path.join(dir, "fallback.cjs");
  const logPath = path.join(dir, "invocations.log");
  const renderScript = (script: string): string =>
    script.replaceAll('"__LOG__"', JSON.stringify(logPath));
  fs.writeFileSync(primaryPath, renderScript(options.primaryScript), "utf8");
  fs.writeFileSync(fallbackPath, renderScript(options.fallbackScript), "utf8");

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
  };
  const config = defaultUserConfig({});
  config.harnesses["primary-custom"] = customHarness(
    "primary-custom",
    primaryPath,
    "Primary Custom",
  );
  config.harnesses["fallback-custom"] = customHarness(
    "fallback-custom",
    fallbackPath,
    "Fallback Custom",
  );
  config.models = [
    {
      id: "primary-model",
      label: "Primary Model",
      harness: "primary-custom",
      model: "primary-model-slug",
      role: "both",
    },
    {
      id: "fallback-model",
      label: "Fallback Model",
      harness: "fallback-custom",
      model: "fallback-model-slug",
      role: "both",
    },
  ];
  config.defaultExecutionProfile = "primary-model";
  config.defaultAdvisorProfile = "fallback-model";
  options.configure?.(config);
  const validated = validateUserConfig(config);
  saveUserConfig(validated, {
    configPath: path.join(dataDir, "config.json"),
    env: baseEnv,
  });
  return {
    dir,
    dataDir,
    env: baseEnv,
    logPath,
    config: validated,
    cleanup: () => cleanupPaths(dir),
  };
}

function readLogLines(logPath: string): string[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

// ---------------------------------------------------------------------------
// Feature 1: Safe Worktree Apply
// ---------------------------------------------------------------------------

test("app_worktree_action(apply) cleanly applies tracked edits and untracked files", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-data-");
  const repo = initRepo();
  let worktree: string | null = null;
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    fs.writeFileSync(path.join(repo, "src.txt"), "before\n", "utf8");
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "keep.txt"), "keep\n", "utf8");
    commitAll(repo, "initial commit");

    worktree = createTempWorktree(repo);
    fs.writeFileSync(path.join(worktree, "src.txt"), "after\n", "utf8");
    fs.writeFileSync(path.join(worktree, "src", "keep.txt"), "changed\n", "utf8");
    fs.mkdirSync(path.join(worktree, "nested"), { recursive: true });
    fs.writeFileSync(
      path.join(worktree, "nested", "new.txt"),
      "brand new\n",
      "utf8",
    );

    const job = makeGitBackedJob(server, repo, worktree, "done");
    const result = await callTool(server, 1, "app_worktree_action", {
      job_id: job.job_id,
      action: "apply",
    });
    assert.notEqual(result.isError, true);
    const data = result.structuredContent as Record<string, any>;
    assert.equal(data.ok, true);
    assert.equal(data.applied, true);
    assert.equal(data.action, "apply");
    assert.equal(data.job_id, job.job_id);
    assert.equal(path.resolve(data.target), path.resolve(repo));
    assert.equal(path.resolve(data.worktree), path.resolve(worktree));
    assert.deepEqual(
      [...(data.files_changed as string[])].sort(),
      ["src.txt", "src/keep.txt"].sort(),
    );
    assert.deepEqual(data.untracked_copied, ["nested/new.txt"]);

    assert.equal(
      fs.readFileSync(path.join(repo, "src.txt"), "utf8"),
      "after\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "src", "keep.txt"), "utf8"),
      "changed\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "nested", "new.txt"), "utf8"),
      "brand new\n",
    );
    assert.ok(
      job.events.some(
        (event) =>
          event.kind === "status" &&
          event.title === "Worktree applied" &&
          /Applied changes cleanly to/.test(event.text),
      ),
    );
  } finally {
    server.shutdown();
    cleanupPaths(worktree ?? "", repo, dir);
  }
});

test("app_worktree_action(apply) reports no changes without touching the main repo", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-empty-data-");
  const repo = initRepo();
  let worktree: string | null = null;
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    fs.writeFileSync(path.join(repo, "src.txt"), "same\n", "utf8");
    commitAll(repo, "initial commit");

    worktree = createTempWorktree(repo);
    const job = makeGitBackedJob(server, repo, worktree, "done");
    const result = await callTool(server, 1, "app_worktree_action", {
      job_id: job.job_id,
      action: "apply",
    });
    assert.notEqual(result.isError, true);
    const data = result.structuredContent as Record<string, any>;
    assert.equal(data.ok, true);
    assert.equal(data.applied, false);
    assert.equal(data.action, "apply");
    assert.equal(data.job_id, job.job_id);
    assert.equal(data.message, "Worktree has no changes to apply.");
    assert.deepEqual(data.files_changed, []);
    assert.deepEqual(data.untracked_copied, []);
    assert.equal(
      fs.readFileSync(path.join(repo, "src.txt"), "utf8"),
      "same\n",
    );
    assert.ok(
      !job.events.some((event) => event.title === "Worktree applied"),
    );
  } finally {
    server.shutdown();
    cleanupPaths(worktree ?? "", repo, dir);
  }
});

test("app_worktree_action(apply) detects tracked conflicts and untracked collisions without modifying the main repo", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-conflict-data-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  const cleanup: string[] = [];
  try {
    // Case A: tracked patch conflict. An untracked file in the worktree must
    // also NOT be copied because dry-run pre-check fails first.
    const repoA = initRepo();
    cleanup.push(repoA);
    fs.writeFileSync(path.join(repoA, "src.txt"), "before\n", "utf8");
    commitAll(repoA, "initial commit");
    const wtA = createTempWorktree(repoA);
    cleanup.push(wtA);
    fs.writeFileSync(path.join(wtA, "src.txt"), "worktree edit\n", "utf8");
    fs.writeFileSync(path.join(wtA, "new.txt"), "new from worktree\n", "utf8");
    fs.writeFileSync(path.join(repoA, "src.txt"), "main local edit\n", "utf8");

    const jobA = makeGitBackedJob(server, repoA, wtA, "done");
    const conflict = await callTool(server, 1, "app_worktree_action", {
      job_id: jobA.job_id,
      action: "apply",
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /Cannot apply worktree cleanly/);
    assert.match(conflict.content[0].text, /conflict/i);
    assert.equal(
      fs.readFileSync(path.join(repoA, "src.txt"), "utf8"),
      "main local edit\n",
    );
    assert.equal(fs.existsSync(path.join(repoA, "new.txt")), false);
    assert.equal(jobA.worktree, wtA);

    // Case B: untracked file collision. The tracked change is clean and must
    // still not be applied because the pre-check aborts everything.
    const repoB = initRepo();
    cleanup.push(repoB);
    fs.writeFileSync(path.join(repoB, "src.txt"), "before\n", "utf8");
    commitAll(repoB, "initial commit");
    const wtB = createTempWorktree(repoB);
    cleanup.push(wtB);
    fs.writeFileSync(path.join(repoB, "notes.txt"), "workspace notes\n", "utf8");
    fs.writeFileSync(path.join(wtB, "src.txt"), "worktree src edit\n", "utf8");
    fs.writeFileSync(path.join(wtB, "notes.txt"), "worktree notes\n", "utf8");

    const jobB = makeGitBackedJob(server, repoB, wtB, "done");
    const collision = await callTool(server, 2, "app_worktree_action", {
      job_id: jobB.job_id,
      action: "apply",
    });
    assert.equal(collision.isError, true);
    assert.match(collision.content[0].text, /Cannot apply worktree cleanly/);
    assert.match(
      collision.content[0].text,
      /Untracked file already exists in workspace: notes\.txt/,
    );
    assert.equal(
      fs.readFileSync(path.join(repoB, "notes.txt"), "utf8"),
      "workspace notes\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repoB, "src.txt"), "utf8"),
      "before\n",
    );
    assert.ok(
      !jobB.events.some((event) => event.title === "Worktree applied"),
    );
  } finally {
    server.shutdown();
    cleanupPaths(...cleanup, dir);
  }
});

test("app_worktree_action(apply) rejects running jobs, paths outside harnesses-worktrees, and missing worktrees", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-reject-data-");
  const repo = initRepo();
  const outside = tmpDir("v070-apply-outside-");
  let worktree: string | null = null;
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    fs.writeFileSync(path.join(repo, "src.txt"), "before\n", "utf8");
    commitAll(repo, "initial commit");
    worktree = createTempWorktree(repo);
    fs.writeFileSync(path.join(worktree, "src.txt"), "after\n", "utf8");

    const runningJob = makeGitBackedJob(server, repo, worktree, "running");
    const runningResult = await callTool(server, 1, "app_worktree_action", {
      job_id: runningJob.job_id,
      action: "apply",
    });
    assert.equal(runningResult.isError, true);
    assert.equal(
      runningResult.content[0].text,
      "Cannot apply worktree while job is still running; wait or cancel first.",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "src.txt"), "utf8"),
      "before\n",
    );

    const marker = path.join(outside, "marker.txt");
    fs.writeFileSync(marker, "keep me\n", "utf8");
    const outsideJob = server.manager.createJob({
      prompt: "outside worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: outside,
    });
    outsideJob.status = "done";
    outsideJob.finished_at_ms = Date.now();
    const outsideResult = await callTool(server, 2, "app_worktree_action", {
      job_id: outsideJob.job_id,
      action: "apply",
    });
    assert.equal(outsideResult.isError, true);
    assert.match(outsideResult.content[0].text, /Refusing worktree action/);
    assert.match(outsideResult.content[0].text, /outside/);
    assert.equal(fs.readFileSync(marker, "utf8"), "keep me\n");

    const missingJob = server.manager.createJob({
      prompt: "missing worktree",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      workdir: outside,
      worktree: path.join(os.tmpdir(), "harnesses-worktrees", `missing-${Date.now()}`),
    });
    missingJob.status = "done";
    missingJob.finished_at_ms = Date.now();
    const missingResult = await callTool(server, 3, "app_worktree_action", {
      job_id: missingJob.job_id,
      action: "apply",
    });
    assert.equal(missingResult.isError, true);
    assert.match(missingResult.content[0].text, /Refusing worktree action/);

    const actionSchema = getToolDefinition("app_worktree_action")?.inputSchema as
      | Record<string, any>
      | undefined;
    const actionProp = actionSchema?.properties?.action;
    assert.deepEqual(actionProp?.enum, ["diff", "apply", "remove"]);
  } finally {
    server.shutdown();
    cleanupPaths(worktree ?? "", repo, outside, dir);
  }
});

test("app_worktree_action(apply) applies commits ahead of the main worktree HEAD", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-commit-data-");
  const repo = initRepo();
  let worktree: string | null = null;
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    fs.writeFileSync(path.join(repo, "src.txt"), "base\n", "utf8");
    commitAll(repo, "initial commit");

    worktree = createTempWorktree(repo);
    fs.writeFileSync(path.join(worktree, "src.txt"), "committed change\n", "utf8");
    assert.equal(gitRun(["add", "src.txt"], worktree).status, 0);
    const commit = gitRun(["commit", "-m", "worktree ahead commit"], worktree);
    assert.equal(commit.status, 0, commit.stderr || commit.stdout);

    const job = makeGitBackedJob(server, repo, worktree, "done");
    const result = await callTool(server, 1, "app_worktree_action", {
      job_id: job.job_id,
      action: "apply",
    });
    assert.notEqual(result.isError, true);
    const data = result.structuredContent as Record<string, any>;
    assert.equal(data.applied, true);
    assert.deepEqual(data.files_changed, ["src.txt"]);
    assert.equal(
      fs.readFileSync(path.join(repo, "src.txt"), "utf8"),
      "committed change\n",
    );
  } finally {
    server.shutdown();
    cleanupPaths(worktree ?? "", repo, dir);
  }
});

test("app_worktree_action(apply) applies commits ahead together with uncommitted edits and untracked files", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-apply-mixed-data-");
  const env = { ...process.env, HARNESSES_DATA_DIR: dir };
  const server = new OrchestratorServer({ env, disableHistory: true });
  const cleanup: string[] = [dir];
  try {
    // Success case: committed change ahead of main + uncommitted tracked edit + untracked file.
    const repo = initRepo();
    cleanup.push(repo);
    fs.writeFileSync(path.join(repo, "src.txt"), "base\n", "utf8");
    fs.writeFileSync(path.join(repo, "edit.txt"), "before\n", "utf8");
    commitAll(repo, "initial commit");
    const wt = createTempWorktree(repo);
    cleanup.push(wt);
    fs.writeFileSync(path.join(wt, "committed.txt"), "from commit\n", "utf8");
    assert.equal(gitRun(["add", "committed.txt"], wt).status, 0);
    const commit = gitRun(["commit", "-m", "worktree ahead commit"], wt);
    assert.equal(commit.status, 0, commit.stderr || commit.stdout);
    fs.writeFileSync(path.join(wt, "edit.txt"), "working tree edit\n", "utf8");
    fs.writeFileSync(path.join(wt, "untracked.txt"), "untracked file\n", "utf8");

    const job = makeGitBackedJob(server, repo, wt, "done");
    const result = await callTool(server, 1, "app_worktree_action", {
      job_id: job.job_id,
      action: "apply",
    });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    const data = result.structuredContent as Record<string, any>;
    assert.equal(data.ok, true);
    assert.equal(data.applied, true);
    assert.deepEqual(
      [...(data.files_changed as string[])].sort(),
      ["committed.txt", "edit.txt"].sort(),
    );
    assert.deepEqual(data.untracked_copied, ["untracked.txt"]);
    assert.equal(
      fs.readFileSync(path.join(repo, "committed.txt"), "utf8"),
      "from commit\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "edit.txt"), "utf8"),
      "working tree edit\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"),
      "untracked file\n",
    );

    // Conflict case: refuse atomically without touching mainWorktree.
    const repo2 = initRepo();
    cleanup.push(repo2);
    fs.writeFileSync(path.join(repo2, "src.txt"), "base\n", "utf8");
    commitAll(repo2, "initial commit");
    const wt2 = createTempWorktree(repo2);
    cleanup.push(wt2);
    fs.writeFileSync(path.join(wt2, "committed.txt"), "ahead\n", "utf8");
    assert.equal(gitRun(["add", "committed.txt"], wt2).status, 0);
    const commit2 = gitRun(["commit", "-m", "ahead + edits"], wt2);
    assert.equal(commit2.status, 0, commit2.stderr || commit2.stdout);
    fs.writeFileSync(path.join(wt2, "src.txt"), "worktree edit\n", "utf8");
    fs.writeFileSync(path.join(wt2, "untracked.txt"), "new\n", "utf8");
    fs.writeFileSync(path.join(repo2, "src.txt"), "main local edit\n", "utf8");

    const job2 = makeGitBackedJob(server, repo2, wt2, "done");
    const conflict = await callTool(server, 2, "app_worktree_action", {
      job_id: job2.job_id,
      action: "apply",
    });
    assert.equal(conflict.isError, true);
    assert.match(conflict.content[0].text, /Cannot apply worktree cleanly/);
    assert.match(conflict.content[0].text, /conflict/i);
    assert.equal(
      fs.readFileSync(path.join(repo2, "src.txt"), "utf8"),
      "main local edit\n",
    );
    assert.equal(fs.existsSync(path.join(repo2, "committed.txt")), false);
    assert.equal(fs.existsSync(path.join(repo2, "untracked.txt")), false);
    assert.equal(job2.worktree, wt2);
  } finally {
    server.shutdown();
    cleanupPaths(...cleanup);
  }
});

// ---------------------------------------------------------------------------
// Feature 2: Automatic Fallback Model (legacy timeout keys cleanly stripped)
// ---------------------------------------------------------------------------

test("UserConfig validates fallback profiles, strips legacy timeout keys, and ListHarnesses exposes them", async () => {
  const base = defaultUserConfig({});

  const configured = {
    ...base,
    fallbackExecutionProfile: "claude-sonnet",
    fallbackAdvisorProfile: "claude-opus",
  };
  const normalized = validateUserConfig(configured);
  assert.equal(normalized.fallbackExecutionProfile, "claude-sonnet");
  assert.equal(normalized.fallbackAdvisorProfile, "claude-opus");

  // Empty/omitted fallback profiles are accepted and omitted.
  const withEmptyFallbacks = validateUserConfig({
    ...base,
    fallbackExecutionProfile: "",
    fallbackAdvisorProfile: "   ",
  });
  assert.equal(withEmptyFallbacks.fallbackExecutionProfile, undefined);
  assert.equal(withEmptyFallbacks.fallbackAdvisorProfile, undefined);

  assert.throws(
    () =>
      validateUserConfig({
        ...base,
        fallbackExecutionProfile: "does-not-exist",
      }),
    /fallbackExecutionProfile.*unknown model profile/,
  );
  assert.throws(
    () =>
      validateUserConfig({
        ...base,
        fallbackAdvisorProfile: "does-not-exist",
      }),
    /fallbackAdvisorProfile.*unknown model profile/,
  );
  assert.throws(
    () => validateUserConfig({ ...base, fallbackExecutionProfile: 123 }),
    /fallbackExecutionProfile/,
  );

  // Legacy config files containing removed timeout fields validate cleanly and strip them.
  const legacy = {
    ...JSON.parse(JSON.stringify(base)),
    defaultTimeoutSeconds: 600,
    persistentTimeoutSeconds: 1800,
    defaultIdleTimeoutSeconds: 45,
  } as Record<string, any>;
  delete legacy.fallbackExecutionProfile;
  delete legacy.fallbackAdvisorProfile;
  const hydrated = validateUserConfig(legacy) as Record<string, any>;
  assert.equal(hydrated.defaultTimeoutSeconds, undefined);
  assert.equal(hydrated.persistentTimeoutSeconds, undefined);
  assert.equal(hydrated.defaultIdleTimeoutSeconds, undefined);
  assert.equal(hydrated.fallbackExecutionProfile, undefined);

  const dir = tmpDir("v070-list-harnesses-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, HARNESSES_DATA_DIR: dataDir };
  saveUserConfig(configured, {
    configPath: path.join(dataDir, "config.json"),
    env,
  });
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const result = await callTool(server, 1, "ListHarnesses");
    const structured = result.structuredContent as Record<string, any>;
    assert.equal(structured.defaultIdleTimeoutSeconds, undefined);
    assert.equal(structured.fallbackExecutionProfile, "claude-sonnet");
    assert.equal(structured.fallbackAdvisorProfile, "claude-opus");
    assert.equal(structured.policy.autoFallback, false);
  } finally {
    server.shutdown();
    cleanupPaths(dir);
  }
});

test("Job summary tracks last_event_at_ms and idle_seconds, and history hydration stays backward compatible", () => {
  let now = 10_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 2 });
  const job = manager.createJob({
    prompt: "idle tracking",
    label: null,
    backend: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  assert.equal(job.summary().last_event_at_ms, 10_000);
  assert.equal(job.summary().idle_seconds, 0);
  assert.equal(job.summary().fallback_used, false);
  assert.equal(job.summary().fallback_from, null);

  job.status = "running";
  now = 14_600;
  assert.equal(job.summary().idle_seconds, 5);
  job.addEvent("thinking", "Thinking", "still working");
  assert.equal(job.summary().last_event_at_ms, 14_600);
  assert.equal(job.summary().idle_seconds, 0);

  now = 18_000;
  job.updateActivity("tooling");
  assert.equal(job.summary().last_event_at_ms, 18_000);
  assert.equal(job.summary().idle_seconds, 0);

  now = 21_000;
  assert.equal(job.summary().idle_seconds, 3);
  job.status = "done";
  job.finished_at_ms = 21_000;
  assert.equal(job.summary().idle_seconds, 0);

  // Older history snapshots missing the new fields hydrate with safe defaults.
  const historyManager = new JobManager({ now: () => 30_000, env: {}, maxWorkers: 1 });
  const loaded = historyManager.loadHistory([
    {
      job_id: "legacy-job",
      label: null,
      backend: "pi",
      harness_id: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: null,
      status: "done",
      workdir: null,
      worktree: null,
      session_id: null,
      prompt_preview: "legacy",
      started_at_ms: 5_000,
      finished_at_ms: 6_000,
      elapsed_seconds: 1,
      event_count: 0,
      last_activity: "Completed",
      usage: null,
      prompt: "legacy prompt",
      final_output: "legacy output",
      error: null,
    },
  ]);
  assert.equal(loaded, 1);
  const hydrated = historyManager.get("legacy-job");
  assert.ok(hydrated);
  const summary = hydrated.summary();
  assert.equal(summary.last_event_at_ms, 6_000);
  assert.equal(summary.idle_seconds, 0);
  assert.equal(summary.fallback_used, false);
  assert.equal(summary.fallback_from, null);
  assert.equal(hydrated.detail().context_files, undefined);
});

test("prepareResume never attaches fallback and schemas expose context_files without worker timeout keys", () => {
  const dir = tmpDir("v070-prep-resume-");
  try {
    const cli = path.join(dir, "fake-pi.mjs");
    fs.writeFileSync(cli, "process.exit(0);\n", "utf8");
    const env = { ...process.env, PI_CLI_JS: cli };
    const config = defaultUserConfig({});
    config.fallbackExecutionProfile = "claude-sonnet";
    const validated = validateUserConfig(config);

    const resumed = prepareResume(
      {
        prompt: "continue",
        session_id: "sess-1",
        workdir: dir,
        harness: "pi",
        model: "pi-default",
        sandbox: "read-only",
      },
      env,
      undefined,
      validated,
    );
    assert.equal(resumed.fallbackPrep, undefined);

    const execSchema = getToolDefinition("RunTask")?.inputSchema as Record<
      string,
      any
    >;
    assert.equal(execSchema.properties.idle_timeout_seconds, undefined);
    assert.equal(execSchema.properties.timeout_seconds, undefined);
    assert.equal(execSchema.properties.context_files?.type, "array");
    assert.equal(execSchema.properties.context_files?.items?.type, "string");
    const resumeSchema = getToolDefinition("ResumeTask")?.inputSchema as Record<
      string,
      any
    >;
    assert.equal(resumeSchema.properties.idle_timeout_seconds, undefined);
    assert.equal(resumeSchema.properties.timeout_seconds, undefined);
  } finally {
    cleanupPaths(dir);
  }
});

test("automatic fallback runs once inside the same job and updates routing metadata", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
process.stderr.write("primary exploded\\n");
process.exit(2);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stdout.write("fallback success\\n");
process.exit(0);
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const started = Date.now();
    const result = await callTool(server, 1, "RunTask", {
      prompt: "do fallback task",
      model: "primary-model",
      workdir: setup.dir,
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent.status, "done");
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.equal(job.status, "done");
    assert.equal(job.final_output, "fallback success");
    assert.equal(job.fallback_used, true);
    assert.equal(job.fallback_from, "primary-custom · primary-model-slug");
    assert.equal(job.backend, "custom");
    assert.equal(job.harness_id, "fallback-custom");
    assert.equal(job.model, "fallback-model-slug");
    assert.equal(job.session_id, null);
    assert.ok(
      job.events.some(
        (event) =>
          event.kind === "status" &&
          event.title === "Fallback triggered" &&
          /Primary worker \(primary-custom · primary-model-slug\) failed:/.test(
            event.text,
          ) &&
          /Falling back to fallback-custom · fallback-model-slug\./.test(
            event.text,
          ),
      ),
    );
    assert.deepEqual(readLogLines(setup.logPath), ["primary", "fallback"]);
    assert.ok(Date.now() - started < 8000);

    const detail = await callTool(server, 2, "app_get_job", { job_id: jobId });
    assert.equal(detail.structuredContent.job.fallback_used, true);
    assert.equal(
      detail.structuredContent.job.fallback_from,
      "primary-custom · primary-model-slug",
    );
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("automatic fallback never loops beyond one hop", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
process.stderr.write("primary failed\\n");
process.exit(2);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stderr.write("fallback failed too\\n");
process.exit(3);
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
      config.fallbackAdvisorProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const result = await callTool(server, 1, "RunTask", {
      prompt: "fallback should not loop",
      model: "primary-model",
      workdir: setup.dir,
    });
    assert.equal(result.isError, true);
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.equal(job.status, "error");
    assert.equal(job.fallback_used, true);
    assert.equal(job.fallback_from, "primary-custom · primary-model-slug");
    assert.deepEqual(readLogLines(setup.logPath), ["primary", "fallback"]);

    // A prepared fallback run itself must not expose a nested fallbackPrep.
    const prep = prepareExec(
      {
        prompt: "hop guard",
        model: "primary-model",
        workdir: setup.dir,
      },
      setup.env,
      setup.config,
    );
    assert.equal(typeof prep.fallbackPrep, "function");
    const nextPrep = prep.fallbackPrep?.();
    assert.ok(nextPrep);
    assert.equal(nextPrep.fallbackPrep, undefined);
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("automatic fallback never triggers on user cancel", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
setInterval(() => {}, 1000);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stdout.write("should not run\\n");
process.exit(0);
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "cancel fallback test",
      model: "primary-model",
      workdir: setup.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(() => job.status === "running" && job.child !== null);
    await waitFor(() => readLogLines(setup.logPath).includes("primary"));
    const cancelled = await callTool(server, 2, "app_cancel_job", {
      job_id: jobId,
    });
    assert.equal(cancelled.structuredContent.cancelled, true);
    await job.done;
    await delay(100);
    assert.equal(job.status, "cancelled");
    assert.equal(job.fallback_used, false);
    assert.equal(job.fallback_from, null);
    assert.deepEqual(readLogLines(setup.logPath), ["primary"]);
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("automatic fallback never triggers on server shutdown", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
setInterval(() => {}, 1000);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stdout.write("should not run\\n");
process.exit(0);
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const started = await callTool(server, 1, "StartTask", {
      prompt: "shutdown fallback test",
      model: "primary-model",
      workdir: setup.dir,
    });
    const jobId = started.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    await waitFor(() => job.status === "running" && job.child !== null);
    await waitFor(() => readLogLines(setup.logPath).includes("primary"));
    await server.shutdownAndWait(2500);
    await delay(100);
    assert.equal(job.status, "cancelled");
    assert.equal(job.fallback_used, false);
    assert.equal(job.fallback_from, null);
    assert.deepEqual(readLogLines(setup.logPath), ["primary"]);
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("automatic fallback preserves the existing worktree", async (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const repo = initRepo();
  let worktree: string | null = null;
  fs.writeFileSync(path.join(repo, "src.txt"), "base\n", "utf8");
  commitAll(repo, "initial commit");

  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary:" + process.cwd() + "\\n");
process.stderr.write("primary worktree fail\\n");
process.exit(2);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback:" + process.cwd() + "\\n");
process.stdout.write("worktree fallback success\\n");
process.exit(0);
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const result = await callTool(server, 1, "RunTask", {
      prompt: "worktree fallback",
      model: "primary-model",
      workdir: repo,
      worktree: true,
    });
    assert.notEqual(result.isError, true);
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.equal(job.status, "done");
    assert.equal(job.fallback_used, true);
    assert.equal(job.final_output, "worktree fallback success");
    worktree = job.worktree;
    assert.ok(worktree);
    assert.notEqual(path.resolve(worktree), path.resolve(repo));

    const lines = readLogLines(setup.logPath);
    assert.equal(lines.length, 2);
    assert.ok(lines[0]?.startsWith("primary:"));
    assert.ok(lines[1]?.startsWith("fallback:"));
    const primaryCwd = path.resolve(lines[0]!.slice("primary:".length));
    const fallbackCwd = path.resolve(lines[1]!.slice("fallback:".length));
    assert.equal(primaryCwd, path.resolve(worktree));
    assert.equal(fallbackCwd, path.resolve(worktree));
  } finally {
    await server.shutdownAndWait(2500);
    cleanupPaths(worktree ?? "", repo);
    setup.cleanup();
  }
});

test("fallback worktree targeting passes job.worktree to codex -C and dsh --add-dir", (t) => {
  if (!gitAvailable()) {
    t.skip("git is not available");
    return;
  }
  const dir = tmpDir("v070-fallback-worktree-target-");
  const repo = initRepo();
  let worktree: string | null = null;
  try {
    fs.writeFileSync(path.join(repo, "src.txt"), "base\n", "utf8");
    commitAll(repo, "initial commit");
    // Untracked in the repo, so it exists for initial validation but not in the worktree.
    fs.writeFileSync(path.join(repo, "ctx.txt"), "context\n", "utf8");

    const primaryPath = path.join(dir, "primary.cjs");
    fs.writeFileSync(primaryPath, "process.exit(2);\n", "utf8");
    const fakeCodex = path.join(
      dir,
      process.platform === "win32" ? "codex.exe" : "codex",
    );
    fs.writeFileSync(fakeCodex, "stub", "utf8");
    const dshScript = path.join(dir, "mock-dsh.mjs");
    fs.writeFileSync(dshScript, "#!/usr/bin/env node\n", "utf8");

    worktree = createTempWorktree(repo);
    assert.equal(fs.existsSync(path.join(worktree, "ctx.txt")), false);

    const makeConfig = (fallbackHarness: "codex" | "dsh"): UserConfig => {
      const config = defaultUserConfig({});
      config.harnesses["primary-custom"] = customHarness(
        "primary-custom",
        primaryPath,
        "Primary Custom",
      );
      if (fallbackHarness === "codex") {
        config.harnesses.codex = {
          ...config.harnesses.codex!,
          enabled: true,
          command: fakeCodex,
        };
      } else {
        config.harnesses.dsh = {
          ...config.harnesses.dsh!,
          enabled: true,
          command: dshScript,
        };
      }
      config.models = [
        {
          id: "primary-model",
          label: "Primary Model",
          harness: "primary-custom",
          model: "primary-model-slug",
          role: "both",
        },
        fallbackHarness === "codex"
          ? {
              id: "fallback-model",
              label: "Codex Fallback",
              harness: "codex",
              model: "gpt-6.3-astra",
              role: "both",
            }
          : {
              id: "fallback-model",
              label: "DSH Fallback",
              harness: "dsh",
              model: "deepseek-flash",
              role: "both",
            },
      ];
      config.defaultExecutionProfile = "primary-model";
      config.defaultAdvisorProfile = "fallback-model";
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
      return validateUserConfig(config);
    };

    // Codex fallback must run with -C <worktree>, not the main repo.
    const codexConfig = makeConfig("codex");
    const codexPrep = prepareExec(
      {
        prompt: "fix worktree",
        model: "primary-model",
        workdir: repo,
        worktree: true,
        sandbox: "workspace-write",
        context_files: ["ctx.txt"],
      },
      {},
      codexConfig,
    );
    assert.equal(codexPrep.useWorktree, true);
    const codexFb = codexPrep.fallbackPrep?.(worktree);
    assert.ok(codexFb);
    assert.equal(codexFb.backend, "codex");
    assert.equal(codexFb.worktree, worktree);
    assert.equal(codexFb.cwd, worktree);
    const codexCommand = codexFb.createCommand(
      path.join(dir, "codex-out.txt"),
    );
    const cIndex = codexCommand.indexOf("-C");
    assert.ok(cIndex >= 0, "expected -C in codex fallback command");
    assert.equal(
      path.resolve(codexCommand[cIndex + 1]!),
      path.resolve(worktree),
    );
    assert.equal(
      codexFb.prompt.split("[Attached Context Files").length - 1,
      1,
      "fallback prompt must include the context header exactly once",
    );
    assert.ok(codexFb.prompt.endsWith("fix worktree"));
    assert.deepEqual(codexFb.contextFiles, ["ctx.txt"]);

    // DSH fallback must still receive --add-dir <commonGitDir> for the worktree.
    const dshConfig = makeConfig("dsh");
    const dshPrep = prepareExec(
      {
        prompt: "fix worktree",
        model: "primary-model",
        workdir: repo,
        worktree: true,
        sandbox: "workspace-write",
        context_files: ["ctx.txt"],
      },
      {},
      dshConfig,
    );
    assert.equal(dshPrep.useWorktree, true);
    const dshFb = dshPrep.fallbackPrep?.(worktree);
    assert.ok(dshFb);
    assert.equal(dshFb.backend, "dsh");
    assert.equal(dshFb.worktree, worktree);
    assert.equal(dshFb.cwd, worktree);
    const dshCommand = dshFb.createCommand(
      path.join(dir, "dsh-patch.yml"),
    );
    const addDirIndex = dshCommand.indexOf("--add-dir");
    assert.ok(addDirIndex >= 0, "expected --add-dir in dsh fallback command");
    assert.equal(
      fs.realpathSync(dshCommand[addDirIndex + 1]!),
      fs.realpathSync(path.join(repo, ".git")),
    );
    assert.equal(
      dshFb.prompt.split("[Attached Context Files").length - 1,
      1,
      "fallback prompt must include the context header exactly once",
    );
    assert.ok(dshFb.prompt.endsWith("fix worktree"));
    assert.deepEqual(dshFb.contextFiles, ["ctx.txt"]);
  } finally {
    cleanupPaths(worktree ?? "", repo, dir);
  }
});

// ---------------------------------------------------------------------------
// Feature 3: Context File Quick-Mount
// ---------------------------------------------------------------------------

test("resolveContextFiles validates, dedupes, and formats context headers", () => {
  const dir = tmpDir("v070-context-");
  const outsideDir = tmpDir("v070-context-outside-");
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "foo.ts"), "x".repeat(1200), "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "hello", "utf8");

    const result = resolveContextFiles(dir, [
      "src/foo.ts",
      "./src/foo.ts",
      "",
      path.join(dir, "b.txt"),
    ]);
    assert.deepEqual(result.relativePaths, ["src/foo.ts", "b.txt"]);
    assert.equal(
      result.header,
      "[Attached Context Files — inspect these first]\n- src/foo.ts (1.2 KB)\n- b.txt (5 B)",
    );

    assert.throws(
      () => resolveContextFiles(dir, ["missing.txt"]),
      /does not exist/,
    );
    assert.throws(
      () => resolveContextFiles(dir, ["src"]),
      /not a regular file/,
    );

    const tooMany = Array.from(
      { length: MAX_CONTEXT_FILES + 1 },
      () => "b.txt",
    );
    assert.throws(
      () => resolveContextFiles(dir, tooMany),
      /Too many context_files.*maximum 32/,
    );

    const outsideFile = path.join(outsideDir, "secret.txt");
    fs.writeFileSync(outsideFile, "secret", "utf8");
    const escapeRel = path
      .relative(dir, outsideFile)
      .split(path.sep)
      .join("/");
    assert.throws(
      () => resolveContextFiles(dir, [escapeRel]),
      /outside workdir/,
    );
    assert.throws(
      () => resolveContextFiles(dir, [outsideFile]),
      /outside workdir/,
    );

    const linkPath = path.join(dir, "escape-link.txt");
    let linked = false;
    try {
      fs.symlinkSync(outsideFile, linkPath, "file");
      linked = true;
    } catch {
      // Symlink creation may require privileges on Windows.
    }
    if (linked) {
      assert.throws(
        () => resolveContextFiles(dir, ["escape-link.txt"]),
        /outside workdir/,
      );
    }
  } finally {
    cleanupPaths(dir, outsideDir);
  }
});

test("prepareExec prepends the context header and stores contextFiles without double-prefixing fallback prompts", () => {
  const dir = tmpDir("v070-context-prep-");
  try {
    const setup = setupFallbackEnv({
      primaryScript: "process.exit(2);\n",
      fallbackScript: "process.stdout.write('ok\\n');\n",
      configure: (config) => {
        config.policy.autoFallback = true;
        config.fallbackExecutionProfile = "fallback-model";
      },
    });
    try {
      fs.mkdirSync(path.join(setup.dir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(setup.dir, "src", "foo.ts"),
        "x".repeat(1200),
        "utf8",
      );
      const prep = prepareExec(
        {
          prompt: "fix the bug",
          model: "primary-model",
          workdir: setup.dir,
          context_files: ["src/foo.ts", "./src/foo.ts"],
          worktree: true,
        },
        setup.env,
        setup.config,
      );
      assert.deepEqual(prep.contextFiles, ["src/foo.ts"]);
      assert.equal(
        prep.prompt,
        "[Attached Context Files — inspect these first]\n- src/foo.ts (1.2 KB)\n\nfix the bug",
      );
      assert.equal(prep.useWorktree, true);

      // H3: worktree=true must never silently fall back into the main workspace when no isolated worktree exists.
      assert.equal(prep.fallbackPrep?.(), null);

      const fallbackPrep = prep.fallbackPrep?.(setup.dir);
      assert.ok(fallbackPrep);
      assert.equal(fallbackPrep.contextFiles?.[0], "src/foo.ts");
      assert.equal(fallbackPrep.useWorktree, false);
      assert.equal(fallbackPrep.worktree, setup.dir);
      assert.equal(
        fallbackPrep.prompt.split("[Attached Context Files").length - 1,
        1,
      );
      assert.ok(fallbackPrep.prompt.endsWith("fix the bug"));
    } finally {
      setup.cleanup();
    }
  } finally {
    cleanupPaths(dir);
  }
});

test("RunTask mounts context_files on the prompt and exposes them on JobDetail", async () => {
  const dir = tmpDir("v070-context-integration-");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "foo.ts"), "x".repeat(1200), "utf8");
  const cli = path.join(dir, "echo-pi.mjs");
  fs.writeFileSync(
    cli,
    `
let input = "";
process.stdin.on("data", (chunk) => { input += chunk.toString("utf8"); });
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: input }],
      stopReason: "stop",
    },
  }) + "\\n");
});
`,
    "utf8",
  );
  const env = {
    ...process.env,
    HARNESSES_DATA_DIR: dataDir,
    PI_CLI_JS: cli,
  };
  const server = new OrchestratorServer({ env, disableHistory: true });
  try {
    const result = await callTool(server, 1, "RunTask", {
      prompt: "inspect attached files",
      harness: "pi",
      model: "default",
      sandbox: "danger-full-access",
      workdir: dir,
      context_files: ["src/foo.ts"],
    });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent.status, "done");
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.deepEqual(job.context_files, ["src/foo.ts"]);
    assert.deepEqual(job.detail().context_files, ["src/foo.ts"]);
    assert.equal(
      result.structuredContent.job.context_files.length,
      1,
    );
    assert.ok(
      String(job.final_output).startsWith(
        "[Attached Context Files — inspect these first]\n- src/foo.ts (1.2 KB)\n\ninspect attached files",
      ),
    );

    const fetched = await callTool(server, 2, "app_get_job", {
      job_id: jobId,
    });
    assert.deepEqual(fetched.structuredContent.job.context_files, [
      "src/foo.ts",
    ]);
  } finally {
    await server.shutdownAndWait(2500);
    cleanupPaths(dir);
  }
});

test("context_files survive fallback without duplicating the header", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
process.stderr.write("primary fail\\n");
process.exit(2);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk.toString("utf8"); });
process.stdin.on("end", () => {
  process.stdout.write(input + "\\n");
});
`,
    configure: (config) => {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  fs.writeFileSync(path.join(setup.dir, "notes.txt"), "context body\n", "utf8");
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const result = await callTool(server, 1, "RunTask", {
      prompt: "fallback context task",
      model: "primary-model",
      workdir: setup.dir,
      context_files: ["notes.txt"],
    });
    assert.notEqual(result.isError, true);
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.equal(job.status, "done");
    assert.equal(job.fallback_used, true);
    const finalOutput = String(job.final_output);
    assert.equal(
      finalOutput.split("[Attached Context Files").length - 1,
      1,
      "fallback prompt must include the context header exactly once",
    );
    assert.match(finalOutput, /- notes\.txt \(13 B\)/);
    assert.match(finalOutput, /fallback context task/);
    assert.deepEqual(job.detail().context_files, ["notes.txt"]);
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});


// ---------------------------------------------------------------------------
// Fallback policy default: autoFallback=false returns control to Orchestrator
// ---------------------------------------------------------------------------

test("policy.autoFallback defaults to false and validates booleans", () => {
  const base = defaultUserConfig({});
  assert.equal(base.policy.autoFallback, false);

  const raw = JSON.parse(JSON.stringify(base));
  delete raw.policy.autoFallback;
  const normalized = validateUserConfig(raw);
  assert.equal(normalized.policy.autoFallback, false);

  const enabled = validateUserConfig({
    ...raw,
    policy: { ...raw.policy, autoFallback: true },
  });
  assert.equal(enabled.policy.autoFallback, true);

  assert.throws(
    () =>
      validateUserConfig({
        ...raw,
        policy: { ...raw.policy, autoFallback: "yes" },
      }),
    /policy\.autoFallback.*expected a boolean/,
  );
});

test("default autoFallback=false exposes fallbackCandidate but never attaches fallbackPrep", () => {
  const setup = setupFallbackEnv({
    primaryScript: "process.exit(2);\n",
    fallbackScript: "process.stdout.write('ok\\n');\n",
    configure: (config) => {
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  try {
    const prep = prepareExec(
      {
        prompt: "default fallback policy",
        model: "primary-model",
        workdir: setup.dir,
      },
      setup.env,
      setup.config,
    );
    assert.equal(prep.fallbackPrep, undefined);
    assert.deepEqual(prep.fallbackCandidate, {
      profile_id: "fallback-model",
      harness_id: "fallback-custom",
      model: "fallback-model-slug",
      label: "Fallback Model",
    });
  } finally {
    setup.cleanup();
  }
});

test("default autoFallback=false returns primary failure with fallback_candidate instead of switching models", async () => {
  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
process.stderr.write("primary exploded\\n");
process.exit(2);
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stdout.write("fallback success\\n");
process.exit(0);
`,
    configure: (config) => {
      config.fallbackExecutionProfile = "fallback-model";
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const result = await callTool(server, 1, "RunTask", {
      prompt: "fail without auto fallback",
      model: "primary-model",
      workdir: setup.dir,
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, "error");
    const jobId = result.structuredContent.job_id as string;
    const job = server.manager.get(jobId);
    assert.ok(job);
    assert.equal(job.status, "error");
    assert.equal(job.fallback_used, false);
    assert.equal(job.fallback_from, null);
    assert.equal(job.harness_id, "primary-custom");
    assert.equal(job.model, "primary-model-slug");
    assert.deepEqual(job.summary().fallback_candidate, {
      profile_id: "fallback-model",
      harness_id: "fallback-custom",
      model: "fallback-model-slug",
      label: "Fallback Model",
    });
    const hint =
      "[fallback_candidate: fallback-model (fallback-custom · fallback-model-slug)]";
    assert.ok(String(result.content?.[0]?.text).includes(hint));
    assert.ok(
      readLogLines(setup.logPath).every((line) => line === "primary"),
      "primary failures must never silently invoke the fallback profile",
    );

    const waited = await callTool(server, 2, "WaitTasks", {
      job_ids: [jobId],
      timeout_seconds: 5,
    });
    assert.ok(String(waited.content?.[0]?.text).includes(hint));
    const waitedJob = waited.structuredContent.jobs.find(
      (entry: Record<string, any>) => entry.job_id === jobId,
    );
    assert.deepEqual(waitedJob.fallback_candidate, job.summary().fallback_candidate);
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("deterministic worker errors fail fast with zero blind retries and return fallback_candidate", async () => {
  assert.equal(isNonRetryableWorkerError("HTTP 403, cyber_policy"), true);
  assert.equal(isNonRetryableWorkerError("invalid_prompt: rejected"), true);
  assert.equal(isNonRetryableWorkerError("Provider knows no model foo"), true);
  assert.equal(isNonRetryableWorkerError("transient 429 rate limit"), false);

  const setup = setupFallbackEnv({
    primaryScript: `
const fs = require("node:fs");
let input = "";
process.stdin.on("data", (chunk) => { input += chunk.toString("utf8"); });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify("__LOG__")}, "primary\\n");
  if (input.includes("INVALID")) {
    process.stderr.write("invalid_prompt: prompt rejected\\n");
  } else if (input.includes("MODEL")) {
    process.stderr.write("Provider knows no model foo\\n");
  } else {
    process.stderr.write("HTTP 403, cyber_policy violation\\n");
  }
  process.exit(1);
});
`,
    fallbackScript: `
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify("__LOG__")}, "fallback\\n");
process.stdout.write("fallback success\\n");
process.exit(0);
`,
    configure: (config) => {
      config.fallbackExecutionProfile = "fallback-model";
      config.fallbackAdvisorProfile = "fallback-model";
      config.policy.executionMaxRetries = 3;
      config.policy.advisorMaxRetries = 3;
    },
  });
  const server = new OrchestratorServer({
    env: setup.env,
    disableHistory: true,
  });
  try {
    const cases = [
      {
        args: { prompt: "trigger policy error", model: "primary-model", workdir: setup.dir },
        pattern: /HTTP 403, cyber_policy/,
      },
      {
        args: { prompt: "INVALID prompt", model: "primary-model", workdir: setup.dir },
        pattern: /invalid_prompt/,
      },
      {
        args: {
          prompt: "MODEL lookup",
          role: "advisor",
          model: "primary-model",
          workdir: setup.dir,
        },
        pattern: /knows no model/,
      },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const testCase = cases[index]!;
      const result = await callTool(server, index + 1, "RunTask", testCase.args);
      assert.equal(result.isError, true);
      const job = server.manager.get(result.structuredContent.job_id as string);
      assert.ok(job);
      assert.match(String(job.error), testCase.pattern);
      assert.equal(job.fallback_used, false);
      assert.equal(job.summary().fallback_candidate?.profile_id, "fallback-model");
      assert.equal(
        readLogLines(setup.logPath).length,
        index + 1,
        "deterministic errors must not trigger blind same-model retries",
      );
    }
    assert.ok(!readLogLines(setup.logPath).includes("fallback"));
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});

test("fallback persists implicit execution role for the job, session, resume and steer", async () => {
  const setup = setupFallbackEnv({
    primaryScript: 'process.exit(2);',
    fallbackScript: 'console.log(JSON.stringify({ type: "result", session_id: "fallback-session", result: "ok" }));',
    configure(config) {
      config.policy.autoFallback = true;
      config.fallbackExecutionProfile = "fallback-model";
      const harness = config.harnesses["fallback-custom"]!;
      harness.outputMode = "jsonl";
      harness.resumeArgsTemplate = [...harness.argsTemplate!, "{{session_id}}"];
      const fallback = config.models.find((profile) => profile.id === "fallback-model")!;
      fallback.role = "advisor";
      fallback.roleEfforts = {
        execution: { allowedEfforts: ["low"] },
        advisor: { allowedEfforts: ["high"] },
      };
    },
  });
  const server = new OrchestratorServer({ env: setup.env, disableHistory: true });
  try {
    const result = await callTool(server, 1, "RunTask", { prompt: "switch", workdir: setup.dir });
    assert.notEqual(result.isError, true, result.content[0].text);
    const job = server.manager.get(result.structuredContent.job_id)!;
    assert.equal(job.fallback_used, true);
    assert.equal(job.role, "execution");
    assert.equal(job.reasoning_effort, "low");
    assert.equal(job.session_id, "fallback-session");
    assert.equal(server.manager.sessions.get(job.session_id)?.role, "execution");
    for (const tool of ["ResumeTask", "SteerTask"]) {
      const target = tool === "ResumeTask" ? { session_id: job.session_id } : { job_id: job.job_id };
      const continued = await callTool(server, 2, tool, { ...target, prompt: "continue", reasoning_effort: "low" });
      assert.notEqual(continued.isError, true, continued.content[0].text);
      const followup = server.manager.get(continued.structuredContent.job_id)!;
      await followup.done;
      assert.equal(followup.status, "done", followup.error ?? "");
      assert.equal(followup.role, "execution");
      assert.equal(followup.reasoning_effort, "low");
    }
  } finally {
    await server.shutdownAndWait(2500);
    setup.cleanup();
  }
});
