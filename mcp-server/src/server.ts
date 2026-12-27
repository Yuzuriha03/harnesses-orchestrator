import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  MAX_TIMEOUT_SECONDS,
  MONITOR_URI,
  PROTOCOL_VERSION,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
  WORKER_CARD_URI,
} from "./config.ts";
import { assignAgentName } from "./agent-names.ts";
import { TOOL_DEFINITIONS, getToolDefinition } from "./tool-definitions.ts";
import { validateToolArguments } from "./validation.ts";
import {
  JobManager,
  MAX_PENDING_FOLLOWUPS,
  isTerminalStatus,
  type Job,
  type PendingFollowup,
} from "./jobs.ts";
import { findProfile, prepareExec, prepareResume, resolveEffortForTarget, resolveHarnessTarget } from "./exec.ts";
import { normalizeContainmentPath, type PlanGrantTool } from "./plan-grants.ts";
import type { SessionRecord } from "./sessions.ts";
import {
  CARD_RESOURCE_META,
  MONITOR_RESOURCE_META,
  monitorResourceDescriptor,
  resolveMonitorHtml,
  resolveWorkerCardHtml,
  workerCardResourceDescriptor,
} from "./html.ts";
import { errorMessage, formatJsonText } from "./util.ts";
import {
  activeDefaultProfile,
  ConfigStore,
  MASKED_ENV_VALUE,
  cloneUserConfig,
  collectHarnessEnvSecrets,
  getEffectiveModelEfforts,
  getModelDefaultEffort,
  getModelUserGatedEfforts,
  maskConfigEnvSecrets,
  restoreMaskedEnvSecrets,
  validateUserConfig,
  type UserConfig,
} from "./user-config.ts";
import {
  HistoryStore,
  HISTORY_FILENAME,
  redactTextSecrets,
  redactValueSecrets,
} from "./history.ts";
import { LIVE_SIGNALS_DIRNAME, LiveSignalStore } from "./live-signals.ts";
import { probeHarnesses } from "./probe.ts";
import { findGitRoot, SAFE_GIT_CONFIG_ARGS, worktreeCwd } from "./worktree.ts";
import { computeUsageAnalytics } from "./usage-analytics.ts";
import { discoverModels, type ModelDiscoveryResult } from "./model-discovery.ts";
import type {
  Backend,
  JobSummary,
  JsonRpcResponse,
  PreparedRun,
  SandboxMode,
  SteerMode,
  StreamEvent,
  ToolResult,
  TranscriptInfo,
} from "./types.ts";
import {
  deleteCliSession,
  forkCliSession,
  getBackendTranscriptCapabilities,
  isValidTranscriptSessionId,
  locateCliTranscript,
  readCliTranscript,
  rewindCliSession,
  transcriptInfoFromRead,
  type CliTranscriptLocation,
  type CliTranscriptReadResult,
} from "./session-transcripts.ts";
import { VALID_REASONING_EFFORTS } from "./effort.ts";
import type { ToolDefinition } from "./tool-definitions.ts";

export { MASKED_ENV_VALUE };

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpServerOptions {
  manager?: JobManager;
  env?: NodeJS.ProcessEnv;
  scriptDir?: string;
  maxWorkers?: number;
  maxStoredJobs?: number;
  configStore?: ConfigStore;
  historyStore?: HistoryStore;
  disableHistory?: boolean;
  liveDir?: string;
  disableLiveSignals?: boolean;
}

interface JsonRpcRequestShape {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  [key: string]: unknown;
}

function textResult(
  text: string,
  structuredContent?: Record<string, unknown>,
): ToolResult {
  const result: ToolResult = {
    content: [{ type: "text", text }],
  };
  if (structuredContent !== undefined) {
    result.structuredContent = structuredContent;
  }
  return result;
}

function errorResult(text: string): ToolResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const UI_EXTENSION_IDS = [
  "io.modelcontextprotocol/ui",
  "com.google.antigravity/ui",
] as const;

function capabilitiesSupportUi(capabilities: unknown): boolean {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return false;
  }
  const extensions = (capabilities as Record<string, unknown>).extensions;
  if (!extensions) return false;
  if (Array.isArray(extensions)) {
    return extensions.some((entry) => {
      if (typeof entry === "string") {
        return (UI_EXTENSION_IDS as readonly string[]).includes(entry);
      }
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
        return (UI_EXTENSION_IDS as readonly string[]).includes(id);
      }
      return false;
    });
  }
  if (typeof extensions === "object") {
    return Object.entries(extensions as Record<string, unknown>).some(
      ([key, value]) =>
        (UI_EXTENSION_IDS as readonly string[]).includes(key) &&
        Boolean(value),
    );
  }
  return false;
}

/**
 * Normalize a workdir for conversation matching: unify slashes, strip trailing
 * slashes (except root), and lowercase only on Windows / drive / UNC paths so
 * POSIX `/repo/Project` and `/repo/project` stay distinct on POSIX hosts.
 */
export function normalizeWorkdirForMatch(
  wd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let n = wd.trim().replace(/\\/g, "/");
  while (n.length > 1 && n.endsWith("/") && !/^[A-Za-z]:\/$/.test(n)) {
    n = n.slice(0, -1);
  }
  const caseInsensitive = platform === "win32" || /^[A-Za-z]:\//.test(n) || n.startsWith("//");
  return caseInsensitive ? n.toLowerCase() : n;
}

function isAppOnlyTool(definition: ToolDefinition): boolean {
  const meta = definition._meta;
  if (!meta || typeof meta !== "object") return false;
  const ui = (meta as Record<string, unknown>).ui;
  if (!ui || typeof ui !== "object") return false;
  const visibility = (ui as Record<string, unknown>).visibility;
  if (!Array.isArray(visibility)) return false;
  return visibility.includes("app") && !visibility.includes("model");
}

function displayJobTitle(job: Job): string {
  return job.agent_name || job.label || job.job_id;
}

function summarizeTargetJob(job: Job): Record<string, unknown> {
  return {
    job_id: job.job_id,
    agent_name: job.agent_name ?? job.label ?? job.job_id,
    label: job.label,
    status: job.status,
    backend: job.backend,
    model: job.model,
    elapsed_seconds: job.summary().elapsed_seconds,
  };
}

function formatJobBlock(job: Job): string {
  const name = displayJobTitle(job);
  const title = name !== job.job_id ? `${name} (${job.job_id})` : job.job_id;
  const effort = job.reasoning_effort ? ` · effort: ${job.reasoning_effort}` : "";
  const lines: string[] = [
    `Job ${title} [${job.status}]`,
    `Backend: ${job.backend} · model: ${job.model}${effort}`,
  ];
  if (job.final_output !== null && job.final_output !== undefined) {
    lines.push(job.final_output);
  } else if (job.status === "running" || job.status === "queued") {
    lines.push("Worker is still running.");
  }
  if (job.status === "error" || job.status === "cancelled") {
    if (job.error) lines.push(`Error: ${job.error}`);
  }
  if (job.status === "error" && !job.fallback_used && job.fallbackCandidate) {
    lines.push(
      `[fallback_candidate: ${job.fallbackCandidate.profile_id} (${job.fallbackCandidate.harness_id} · ${job.fallbackCandidate.model})]`,
    );
  }
  if (job.session_id) lines.push(`[session_id: ${job.session_id}]`);
  if (job.worktree) lines.push(`[worktree: ${job.worktree}]`);
  return lines.join("\n");
}

type WaitOutcome = "done" | "timeout" | "cancelled";
type WaitMode = "all" | "any";

function paginateEventsForMonitor(
  allEvents: readonly StreamEvent[],
  opts: {
    sinceSeq: number;
    beforeSeq: number | null;
    limit: number | null;
    resetEvents: boolean;
    isCli: boolean;
  },
): {
  events: StreamEvent[];
  total_events: number;
  earliest_seq: number | null;
  latest_seq: number | null;
  has_more_before: boolean;
} {
  const { beforeSeq, limit, resetEvents, isCli } = opts;
  const effectiveSince = resetEvents ? 0 : opts.sinceSeq;
  let page: readonly StreamEvent[];
  let has_more_before: boolean;

  if (beforeSeq !== null && !resetEvents) {
    const pageLimit = limit ?? 120;
    const older = allEvents.filter((e) => e.seq < beforeSeq);
    page = older.slice(-pageLimit);
    has_more_before = older.length > page.length;
  } else if (effectiveSince === 0 || resetEvents) {
    const pageLimit = limit ?? (isCli ? 120 : 300);
    page = allEvents.slice(-pageLimit);
    has_more_before = allEvents.length > page.length;
  } else {
    const pageLimit = limit ?? 300;
    const newer = allEvents.filter((e) => e.seq > effectiveSince);
    page = newer.slice(-pageLimit);
    const firstReturned = page[0]?.seq ?? null;
    has_more_before = firstReturned !== null && allEvents.length > 0 && allEvents[0]!.seq < firstReturned;
  }

  const events = page.map((event) => ({ ...event, text: event.text ?? "" }));
  return {
    events,
    total_events: allEvents.length,
    earliest_seq: events[0]?.seq ?? null,
    latest_seq: events[events.length - 1]?.seq ?? null,
    has_more_before,
  };
}

function waitForJobsDone(
  jobs: Job[],
  timeoutMs: number,
  signal?: AbortSignal,
  mode: WaitMode = "all",
): Promise<WaitOutcome> {
  const active = jobs.filter((job) => !isTerminalStatus(job.status));
  if (active.length === 0) return Promise.resolve("done");
  if (mode === "any" && jobs.some((job) => isTerminalStatus(job.status))) {
    return Promise.resolve("done");
  }
  if (signal?.aborted) return Promise.resolve("cancelled");

  return new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const checkDone = (): void => {
      if (mode === "any") {
        if (jobs.some((job) => isTerminalStatus(job.status))) {
          finish("done");
        }
        return;
      }
      if (jobs.every((job) => isTerminalStatus(job.status))) {
        finish("done");
      }
    };

    for (const job of active) {
      void job.done.then(checkDone);
    }
    checkDone();
    if (settled) return;

    timer = setTimeout(() => finish("timeout"), Math.max(1, timeoutMs));
    if (signal) {
      onAbort = () => finish("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string") {
    const version = requested.trim();
    if (
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)
    ) {
      return version;
    }
  }
  return PROTOCOL_VERSION;
}

interface InflightRequest {
  key: string;
  controller: AbortController;
  jobs: Set<Job>;
  cancelled: boolean;
  detached: boolean;
  conversationId?: string;
  conversationTitle?: string;
  cancel: (reason?: string) => void;
}

function extractMetaConversation(meta: unknown): {
  conversationId?: string;
  conversationTitle?: string;
} {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const rec = meta as Record<string, unknown>;
  const pickStr = (obj: Record<string, unknown>, keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  let conversationId = pickStr(rec, ["conversationId", "conversation_id", "cascadeId"]);
  let conversationTitle = pickStr(rec, ["conversationTitle", "conversation_title"]);
  const agy = rec["com.google.antigravity/conversation"] ?? rec["com.google.antigravity/context"];
  if (agy && typeof agy === "object" && !Array.isArray(agy)) {
    const agyRec = agy as Record<string, unknown>;
    conversationId ??= pickStr(agyRec, ["conversationId", "conversation_id", "cascadeId", "id"]);
    conversationTitle ??= pickStr(agyRec, ["title", "conversationTitle", "summary"]);
  }
  return { conversationId, conversationTitle };
}

const WORKTREE_DIFF_LIMIT = 16 * 1024;

function shouldSuppressDefaultTestHistory(
  env: NodeJS.ProcessEnv,
  dataDir: string,
): boolean {
  if (!process.env.NODE_TEST_CONTEXT) return false;
  if (env.HARNESSES_DATA_DIR?.trim() || env.HARNESSES_CONFIG_PATH?.trim()) {
    return false;
  }
  const realHome =
    process.env.USERPROFILE?.trim() ||
    process.env.HOME?.trim() ||
    os.homedir();
  const defaultDir = path.resolve(
    path.join(realHome, ".gemini", "harnesses-orchestrator"),
  );
  return path.resolve(dataDir) === defaultDir;
}

export function getWorktreeRoot(): string {
  return path.resolve(os.tmpdir(), "harnesses-worktrees");
}

export function resolveContainedWorktreePath(
  worktreePath: string,
  root: string = getWorktreeRoot(),
): string | null {
  const normalize = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(path.resolve(root));
    realTarget = fs.realpathSync(path.resolve(worktreePath));
  } catch {
    // Fail closed: never fall back to lexical containment.
    return null;
  }
  const rel = path.relative(normalize(realRoot), normalize(realTarget));
  if (!rel || rel === "." || rel === "..") return null;
  if (rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return realTarget;
}

export function isWithinWorktreeRoot(
  worktreePath: string,
  root: string = getWorktreeRoot(),
): boolean {
  return resolveContainedWorktreePath(worktreePath, root) !== null;
}

function runGit(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): { status: number | null; stdout: string; stderr: string; error?: string } {
  const result = spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      error: result.error.message,
    };
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function runGitBuffer(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): { status: number | null; stdout: Buffer; stderr: string; error?: string } {
  const result = spawnSync("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? 15000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = Buffer.isBuffer(result.stdout)
    ? result.stdout
    : Buffer.from(result.stdout ?? "");
  const stderr = result.stderr
    ? Buffer.isBuffer(result.stderr)
      ? result.stderr.toString("utf8")
      : String(result.stderr)
    : "";
  if (result.error) {
    return {
      status: result.status,
      stdout,
      stderr,
      error: result.error.message,
    };
  }
  return { status: result.status, stdout, stderr };
}

function isContainedPath(
  root: string,
  candidate: string,
  allowEqual: boolean,
): boolean {
  const rel = path.relative(
    normalizeContainmentPath(root),
    normalizeContainmentPath(candidate),
  );
  if (!rel || rel === ".") return allowEqual;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function findMainWorktree(worktreePath: string): string | null {
  const listed = runGit(["-C", worktreePath, "worktree", "list", "--porcelain"]);
  if (listed.status !== 0 || listed.error) return null;
  for (const line of listed.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const candidate = line.slice("worktree ".length).trim();
      if (candidate) return candidate;
    }
  }
  return null;
}

function resolveWorktreeDiffBase(
  worktreePath: string,
  mainWorktree: string,
): string {
  let diffBase = "HEAD";
  const mainHeadRes = runGit(["-C", mainWorktree, "rev-parse", "HEAD"]);
  const worktreeHeadRes = runGit(["-C", worktreePath, "rev-parse", "HEAD"]);
  const mainHead =
    !mainHeadRes.error && mainHeadRes.status === 0
      ? mainHeadRes.stdout.trim()
      : "";
  const worktreeHead =
    !worktreeHeadRes.error && worktreeHeadRes.status === 0
      ? worktreeHeadRes.stdout.trim()
      : "";
  if (mainHead && worktreeHead && worktreeHead !== mainHead) {
    const ancestor = runGit([
      "-C",
      worktreePath,
      "merge-base",
      "--is-ancestor",
      mainHead,
      "HEAD",
    ]);
    if (!ancestor.error && ancestor.status === 0) {
      diffBase = mainHead;
    } else {
      const mergeBase = runGit([
        "-C",
        worktreePath,
        "merge-base",
        mainHead,
        "HEAD",
      ]);
      if (!mergeBase.error && mergeBase.status === 0) {
        const base = mergeBase.stdout.trim();
        if (base) diffBase = base;
      }
    }
  }
  return diffBase;
}

export function verifyWorktreeGitPointer(
  worktreePath: string,
  mainWorktree: string,
): boolean {
  try {
    const pointerPath = path.join(worktreePath, ".git");
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(pointerPath);
    } catch {
      return false;
    }
    // The .git pointer must be a regular file, never a symlink or directory.
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const content = fs.readFileSync(pointerPath, "utf8");
    let target: string | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.toLowerCase().startsWith("gitdir:")) {
        const value = line.slice("gitdir:".length).trim();
        if (value) target = value;
        break;
      }
    }
    if (!target) return false;
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(path.resolve(worktreePath, target));
    } catch {
      return false;
    }
    const candidateRoots: string[] = [];
    const common = runGit([
      "-C",
      mainWorktree,
      "rev-parse",
      "--git-common-dir",
    ]);
    if (!common.error && common.status === 0) {
      const rawCommon = common.stdout.trim();
      if (rawCommon) {
        const commonDir = path.resolve(mainWorktree, rawCommon);
        candidateRoots.push(path.join(commonDir, "worktrees"));
      }
    }
    candidateRoots.push(path.join(mainWorktree, ".git", "worktrees"));
    for (const root of candidateRoots) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        continue;
      }
      if (isContainedPath(realRoot, realTarget, false)) return true;
    }
    return false;
  } catch {
    // Fail closed on any pointer/realpath inspection error.
    return false;
  }
}

function realpathNormalized(value: string): string | null {
  try {
    return normalizeContainmentPath(fs.realpathSync(path.resolve(value)));
  } catch {
    return null;
  }
}

export class OrchestratorServer {
  readonly manager: JobManager;
  readonly env: NodeJS.ProcessEnv;
  readonly configStore: ConfigStore;
  readonly historyStore: HistoryStore | undefined;
  readonly liveSignals: LiveSignalStore | undefined;
  private readonly scriptDir: string | undefined;
  private readonly inflight = new Map<string, InflightRequest>();
  private readonly steeringJobs = new Set<string>();
  private readonly steeringSessions = new Set<string>();
  private notificationSink: ((notification: Record<string, unknown>) => void) | null =
    null;
  private focusJobId: string | null = null;
  private focusSeq = 0;
  private readonly conversationTitles = new Map<string, string>();
  private readonly resolvingConversationTitles = new Set<string>();
  // Only queued steering needs the original attachment after preparation.
  private readonly queuedPrompts = new WeakMap<Job, string>();
  private readonly seenSecrets = new Set<string>();
  private pinnedMaxWorkers: boolean;
  private initialized = false;
  private clientSupportsUi = false;

  constructor(options: McpServerOptions = {}) {
    this.env = options.env ?? process.env;
    this.scriptDir = options.scriptDir;
    this.configStore = options.configStore ?? new ConfigStore({ env: this.env });
    const config = this.configStore.getConfig();
    this.pinnedMaxWorkers =
      options.manager !== undefined || options.maxWorkers !== undefined;

    const isHistoryEnabled = () => this.configStore.getConfig().persistHistory;
    const persistThinking = () =>
      this.configStore.getConfig().persistThinking === true;
    const historySecrets = () => this.collectActiveSecrets();
    const suppressDefaultFiles = shouldSuppressDefaultTestHistory(
      this.env,
      this.configStore.dataDir,
    );
    const suppressHistory =
      options.disableHistory === true || suppressDefaultFiles;
    const historyStore =
      options.historyStore ??
      (suppressHistory
        ? undefined
        : new HistoryStore({
            path: path.join(this.configStore.dataDir, HISTORY_FILENAME),
            isEnabled: isHistoryEnabled,
            redactSecrets: historySecrets,
            persistThinking,
          }));
    this.historyStore = historyStore;
    if (historyStore) {
      historyStore.setEnabledPredicate(isHistoryEnabled);
      historyStore.setRedactionSecretsProvider(historySecrets);
      historyStore.setPersistThinkingProvider(persistThinking);
    }

    const suppressLive =
      options.disableLiveSignals === true ||
      (!options.liveDir && suppressDefaultFiles);
    this.liveSignals = suppressLive
      ? undefined
      : new LiveSignalStore({
          dir:
            options.liveDir ??
            path.join(this.configStore.dataDir, LIVE_SIGNALS_DIRNAME),
          redactSecrets: historySecrets,
        });
    this.liveSignals?.pruneStale();

    if (options.manager) {
      this.manager = options.manager;
      this.manager.setRedactionSecretsProvider(historySecrets);
      this.manager.setPersistThinkingProvider(persistThinking);
      if (options.historyStore) {
        this.manager.attachHistory(options.historyStore, isHistoryEnabled);
        if (config.persistHistory) {
          this.manager.loadHistory(options.historyStore.load());
        }
      }
    } else {
      this.manager = new JobManager({
        env: this.env,
        maxWorkers: options.maxWorkers ?? config.maxWorkers,
        maxStoredJobs: options.maxStoredJobs,
        history: historyStore,
        isHistoryEnabled,
        redactSecrets: historySecrets,
        persistThinking,
      });
      if (historyStore && config.persistHistory) {
        this.manager.loadHistory(historyStore.load());
      }
    }
    this.manager.setHasCliTranscriptProvider((job) => {
      if (!job.session_id || !isTerminalStatus(job.status)) return false;
      try {
        const location = this.locateJobCliTranscript(job);
        return Boolean(location && location.capabilities.read);
      } catch {
        return false;
      }
    });
    this.manager.setJobTerminalHandler((job) => this.handleJobTerminal(job));
    this.manager.setJobStateChangeHandler((job) => {
      if (job.status !== "queued") this.queuedPrompts.delete(job);
      this.liveSignals?.writeJob(job);
    });
    if (!this.pinnedMaxWorkers) {
      this.syncSemaphore(config.maxWorkers);
    }
    // Capture initial secrets so they remain redacted for the server lifetime.
    this.collectActiveSecrets();
  }

  setNotificationSink(
    sink: ((notification: Record<string, unknown>) => void) | null,
  ): void {
    this.notificationSink = sink;
  }

  private collectActiveSecrets(): string[] {
    const active = collectHarnessEnvSecrets(
      this.configStore.getConfig(),
      this.env,
    );
    for (const secret of active) {
      if (secret) this.seenSecrets.add(secret);
    }
    return [...this.seenSecrets].sort((a, b) => b.length - a.length);
  }

  private syncSemaphore(maxWorkers?: number): void {
    const config = this.configStore.getConfig();
    const base = maxWorkers ?? config.maxWorkers;
    const effective = config.policy?.enableParallel === false ? 1 : base;
    if (this.manager.semaphore.max !== effective) {
      this.manager.semaphore.setMax(effective);
    }
  }

  private currentConfig() {
    const config = this.configStore.getConfig();
    if (!this.pinnedMaxWorkers) {
      this.syncSemaphore(config.maxWorkers);
    }
    return config;
  }

  private configuredSecretValues(): string[] {
    return this.collectActiveSecrets();
  }

  private locateJobCliTranscript(job: Job): CliTranscriptLocation | null {
    if (!job.session_id) return null;
    const config = this.currentConfig();
    const harnessEnv = config.harnesses[job.harness_id]?.env ?? {};
    const env = { ...this.env, ...harnessEnv };
    return locateCliTranscript(job.backend, job.session_id, {
      env,
      cwd: job.worktree ?? job.workdir,
      workdir: job.workdir,
    });
  }

  private requestKey(id: string | number | null): string {
    return `${typeof id}:${String(id)}`;
  }

  private trackRequest(id: string | number | null): InflightRequest {
    const key = this.requestKey(id);
    const controller = new AbortController();
    const jobs = new Set<Job>();
    const entry: InflightRequest = {
      key,
      controller,
      jobs,
      cancelled: false,
      detached: false,
      cancel: (reason?: string) => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        const normalizedReason =
          typeof reason === "string" && reason.trim() ? reason.trim() : undefined;
        const isTimeoutReason =
          normalizedReason !== undefined &&
          /timeout|timed\s*out|deadline/i.test(normalizedReason);
        if (isTimeoutReason) entry.detached = true;
        controller.abort();
        for (const job of [...jobs]) {
          if (isTerminalStatus(job.status)) continue;
          if (job.child && job.child.exitCode === 0) continue;
          if (isTimeoutReason) {
            job.addEvent(
              "status",
              "Detached",
              "Host call timed out; worker continues running in background.",
            );
            continue;
          }
          this.manager.cancelJob(
            job,
            normalizedReason
              ? `Cancelled by host: ${normalizedReason}`
              : "Cancelled by host (request cancelled).",
          );
        }
      },
    };
    this.inflight.set(key, entry);
    return entry;
  }

  private endRequest(entry: InflightRequest): void {
    if (this.inflight.get(entry.key) === entry) {
      this.inflight.delete(entry.key);
    }
  }

  private handleCancelled(rawParams: unknown): void {
    if (
      !rawParams ||
      typeof rawParams !== "object" ||
      Array.isArray(rawParams)
    ) {
      return;
    }
    const raw = rawParams as Record<string, unknown>;
    const requestId = raw.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const entry = this.inflight.get(this.requestKey(requestId));
    if (!entry) return;
    const reason = typeof raw.reason === "string" ? raw.reason : undefined;
    entry.cancel(reason);
  }

  shutdown(): void {
    this.manager.shutdown();
    this.manager.flushHistory();
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
  }

  async shutdownAndWait(timeoutMs = 2500): Promise<void> {
    const managerShutdown = this.manager.shutdownAndWait(timeoutMs);
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
    await managerShutdown;
  }

  /**
   * Handle a single parsed JSON-RPC payload (object or batch array).
   */
  async handleMessage(
    message: unknown,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return this.errorResponse(null, -32600, "Invalid Request");
      }
      const responses = await Promise.all(
        message.map((entry) => this.handleMessage(entry)),
      );
      const flat: JsonRpcResponse[] = [];
      for (const response of responses) {
        if (response === null) continue;
        if (Array.isArray(response)) flat.push(...response);
        else flat.push(response);
      }
      return flat.length > 0 ? flat : null;
    }

    if (!message || typeof message !== "object") {
      return this.errorResponse(null, -32600, "Invalid Request");
    }

    const request = message as JsonRpcRequestShape;
    const hasId = Object.prototype.hasOwnProperty.call(request, "id");
    const rawId = request.id;
    const idValid =
      rawId === null ||
      typeof rawId === "string" ||
      typeof rawId === "number";

    if (request.jsonrpc !== "2.0") {
      return this.errorResponse(
        hasId && idValid ? (rawId as string | number | null) : null,
        -32600,
        "Invalid Request",
      );
    }
    if (hasId && !idValid) {
      return this.errorResponse(null, -32600, "Invalid Request");
    }
    const id = idValid ? (rawId as string | number | null) : null;

    if (typeof request.method !== "string" || !request.method) {
      if (!hasId) return this.errorResponse(null, -32600, "Invalid Request");
      return this.errorResponse(id, -32600, "Invalid Request");
    }

    if (!hasId || request.method.startsWith("notifications/")) {
      // Notifications never receive a response.
      if (request.method === "notifications/cancelled") {
        this.handleCancelled(request.params);
      } else if (request.method === "notifications/initialized") {
        // Nothing to do.
      } else if (!hasId) {
        try {
          await this.dispatch(request.method, request.params);
        } catch {
          // Notifications never receive error responses.
        }
      }
      return null;
    }

    const entry = this.trackRequest(id);
    try {
      const result = await this.dispatch(request.method, request.params, entry);
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    } catch (error) {
      if (error instanceof RpcError) {
        return this.errorResponse(id, error.code, error.message, error.data);
      }
      return this.errorResponse(id, -32603, errorMessage(error));
    } finally {
      this.endRequest(entry);
    }
  }

  private errorResponse(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse {
    const error: { code: number; message: string; data?: unknown } = {
      code,
      message,
    };
    if (data !== undefined) error.data = data;
    return { jsonrpc: "2.0", id, error };
  }

  private async dispatch(
    method: string,
    rawParams: unknown,
    inflight?: InflightRequest,
  ): Promise<unknown> {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};

    switch (method) {
      case "initialize": {
        const caps =
          params.capabilities && typeof params.capabilities === "object"
            ? params.capabilities
            : undefined;
        this.initialized = true;
        this.clientSupportsUi = capabilitiesSupportUi(caps);
        return {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { ...SERVER_INFO },
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
      case "ping":
        return {};
      case "tools/list":
        return {
          tools:
            this.initialized && !this.clientSupportsUi
              ? TOOL_DEFINITIONS.filter((tool) => !isAppOnlyTool(tool))
              : TOOL_DEFINITIONS,
        };
      case "tools/call":
        return this.handleToolsCall(params, inflight);
      case "resources/list":
        return {
          resources: [
            monitorResourceDescriptor(),
            workerCardResourceDescriptor(),
          ],
        };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || !uri.trim()) {
          throw new RpcError(-32602, "Invalid params: 'uri' must be a string.");
        }
        return this.readResource(uri);
      }
      case "logging/setLevel":
        return {};
      case "shutdown":
        return {};
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private async handleToolsCall(
    params: Record<string, unknown>,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const name = params.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new RpcError(-32602, "Invalid params: 'name' must be a string.");
    }
    const metaConv = extractMetaConversation(params._meta);
    if (inflight) {
      if (metaConv.conversationId) inflight.conversationId = metaConv.conversationId;
      if (metaConv.conversationTitle) inflight.conversationTitle = metaConv.conversationTitle;
    }
    return this.callTool(name, params.arguments, inflight);
  }

  private readResource(uri: string): Record<string, unknown> {
    if (uri === MONITOR_URI) {
      const html = resolveMonitorHtml({
        env: this.env,
        scriptDir: this.scriptDir,
      });
      return {
        contents: [
          {
            uri: MONITOR_URI,
            mimeType: monitorResourceDescriptor().mimeType,
            text: html,
            _meta: MONITOR_RESOURCE_META,
          },
        ],
        _meta: MONITOR_RESOURCE_META,
      };
    }
    if (uri === WORKER_CARD_URI) {
      const html = resolveWorkerCardHtml({
        env: this.env,
        scriptDir: this.scriptDir,
      });
      return {
        contents: [
          {
            uri: WORKER_CARD_URI,
            mimeType: workerCardResourceDescriptor().mimeType,
            text: html,
            _meta: CARD_RESOURCE_META,
          },
        ],
        _meta: CARD_RESOURCE_META,
      };
    }
    throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
  }

  private findLatestJobForSession(sessionId?: string | null): Job | undefined {
    const trimmed = sessionId?.trim();
    if (!trimmed) return undefined;
    let best: Job | undefined;
    for (const job of this.manager.jobs.values()) {
      if (job.session_id !== trimmed) continue;
      if (!best || job.started_at_ms > best.started_at_ms) best = job;
    }
    return best;
  }

  private findActiveJobForSession(
    sessionId?: string | null,
    excludeJobId?: string,
  ): Job | undefined {
    const trimmed = sessionId?.trim();
    if (!trimmed) return undefined;
    for (const job of this.manager.jobs.values()) {
      if (excludeJobId && job.job_id === excludeJobId) continue;
      if (
        job.session_id !== trimmed &&
        job.intendedResumeSessionId !== trimmed
      ) {
        continue;
      }
      if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
        return job;
      }
    }
    return undefined;
  }

  private findActiveJobsUsingWorktree(worktreePath: string): Job[] {
    const target = normalizeContainmentPath(worktreePath);
    const active: Job[] = [];
    for (const job of this.manager.jobs.values()) {
      if (!job.worktree) continue;
      if (normalizeContainmentPath(job.worktree) !== target) continue;
      if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
        active.push(job);
      }
    }
    return active;
  }

  private resolveAgentNameForNewJob(
    prep: PreparedRun,
    meta: {
      conversation_id?: string | null;
      role?: "execution" | "advisor" | null;
      agent_name?: string | null;
    },
    inherited?: Job,
  ): string {
    const explicit = prep.agent_name?.trim() || meta.agent_name?.trim() || "";
    if (!explicit && inherited?.agent_name?.trim()) {
      return inherited.agent_name.trim();
    }
    const existingNames: string[] = [];
    for (const existing of this.manager.jobs.values()) {
      if (!existing.agent_name) continue;
      // Ignore turns belonging to the same session chain when deduplicating.
      if (inherited && existing.job_id === inherited.job_id) continue;
      if (
        prep.resumeSessionId &&
        existing.session_id &&
        existing.session_id === prep.resumeSessionId
      ) {
        continue;
      }
      // Deduplicate within the same conversation (or across active jobs when unlinked).
      const sameConv =
        meta.conversation_id && existing.conversation_id === meta.conversation_id;
      const bothUnlinked = !meta.conversation_id && !existing.conversation_id;
      if (sameConv || bothUnlinked || !isTerminalStatus(existing.status)) {
        existingNames.push(existing.agent_name);
      }
    }
    return assignAgentName({
      explicitName: explicit || null,
      label: prep.label,
      prompt: prep.displayPrompt ?? prep.prompt,
      role: meta.role ?? null,
      existingNames,
    });
  }

  private rememberConversationTitle(conversationId: string, title: string): void {
    const cleanId = conversationId.trim();
    const cleanTitle = title.trim();
    if (!cleanId || !cleanTitle) return;
    if (this.conversationTitles.size >= 200 && !this.conversationTitles.has(cleanId)) {
      const oldest = this.conversationTitles.keys().next().value;
      if (oldest !== undefined) this.conversationTitles.delete(oldest);
    }
    this.conversationTitles.set(cleanId, cleanTitle);
    for (const job of this.manager.jobs.values()) {
      if (job.conversation_id === cleanId && !job.conversation_title) {
        job.conversation_title = cleanTitle;
      }
    }
  }

  private static isLoopbackHostPort(rawAddress: string): boolean {
    const trimmed = rawAddress.trim();
    if (!trimmed || /[\s/?#@\\]/.test(trimmed)) return false;
    try {
      const parsed = new URL(`http://${trimmed}`);
      if (parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  }

  private maybeResolveConversationTitleFromHost(conversationId: string): void {
    const cleanId = conversationId.trim();
    if (!cleanId) return;
    if (this.conversationTitles.has(cleanId) || this.resolvingConversationTitles.has(cleanId)) {
      return;
    }
    const lsAddress = this.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = this.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (
      !lsAddress ||
      !csrfToken ||
      !OrchestratorServer.isLoopbackHostPort(lsAddress) ||
      typeof fetch !== "function"
    ) {
      return;
    }
    this.resolvingConversationTitles.add(cleanId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    timer.unref?.();
    void fetch(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken,
      },
      body: JSON.stringify({ conversationId: cleanId }),
      signal: controller.signal,
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: unknown) => {
        if (!data || typeof data !== "object") return;
        const conv = (data as Record<string, unknown>).conversation;
        if (!conv || typeof conv !== "object") return;
        const rec = conv as Record<string, unknown>;
        const state = rec.state && typeof rec.state === "object"
          ? (rec.state as Record<string, unknown>)
          : undefined;
        const title =
          (typeof rec.title === "string" && rec.title.trim()) ||
          (typeof state?.summary === "string" && state.summary.trim()) ||
          "";
        if (title) {
          this.rememberConversationTitle(cleanId, title);
        }
      })
      .catch(() => {
        // Best-effort host lookup; silently ignore if unreachable.
      })
      .finally(() => {
        clearTimeout(timer);
        this.resolvingConversationTitles.delete(cleanId);
      });
  }

  private resolveJobConversationAndRole(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
    inherited?: Job,
  ): {
    conversation_id: string | null;
    conversation_title: string | null;
    role: "execution" | "advisor" | null;
  } {
    const argConvId =
      typeof args.conversation_id === "string" && args.conversation_id.trim()
        ? args.conversation_id.trim()
        : null;
    const argConvTitle =
      typeof args.conversation_title === "string" && args.conversation_title.trim()
        ? args.conversation_title.trim()
        : null;
    const envConvId = this.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null;

    const conversation_id =
      argConvId ??
      inflight?.conversationId ??
      inherited?.conversation_id ??
      envConvId ??
      null;

    let conversation_title =
      argConvTitle ??
      inflight?.conversationTitle ??
      inherited?.conversation_title ??
      (conversation_id ? this.conversationTitles.get(conversation_id) ?? null : null);

    if (conversation_id && conversation_title) {
      this.rememberConversationTitle(conversation_id, conversation_title);
    } else if (conversation_id && !conversation_title) {
      for (const existing of this.manager.jobs.values()) {
        if (existing.conversation_id === conversation_id && existing.conversation_title) {
          conversation_title = existing.conversation_title;
          this.conversationTitles.set(conversation_id, conversation_title);
          break;
        }
      }
      if (!conversation_title) {
        this.maybeResolveConversationTitleFromHost(conversation_id);
      }
    }

    const role: "execution" | "advisor" | null =
      args.role === "execution" || args.role === "advisor"
        ? args.role
        : inherited?.role ?? null;

    return { conversation_id, conversation_title, role };
  }

  private createJobFromPrep(
    prep: PreparedRun,
    meta: {
      conversation_id?: string | null;
      conversation_title?: string | null;
      role?: "execution" | "advisor" | null;
      agent_name?: string | null;
    } = {},
    options?: { inherited?: Job; protectJobIds?: Iterable<string> },
  ): Job {
    const role: "execution" | "advisor" | null =
      meta.role === "execution" || meta.role === "advisor"
        ? meta.role
        : prep.role ?? null;
    const agentName = this.resolveAgentNameForNewJob(
      prep,
      { ...meta, role },
      options?.inherited,
    );
    const job = this.manager.createJob(
      {
        prompt: prep.displayPrompt ?? prep.prompt,
        label: prep.label,
        backend: prep.backend,
        harness_id: prep.harness_id,
        profile_id: prep.profile_id,
        model: prep.model,
        reasoning_effort: prep.reasoning_effort,
        workdir: prep.workdir,
        worktree: prep.worktree,
        originSandbox: prep.originSandbox ?? prep.sandbox,
        effectiveSandbox: prep.sandbox,
        originWorktreeFlag: prep.useWorktree === true || Boolean(prep.worktree),
        intendedResumeSessionId: prep.resumeSessionId ?? prep.intendedResumeSessionId ?? null,
        context_files: prep.contextFiles,
        conversation_id: meta.conversation_id ?? null,
        conversation_title: meta.conversation_title ?? null,
        role,
        agent_name: agentName,
        fallbackCandidate: prep.fallbackCandidate ?? null,
      },
      options?.protectJobIds ? { protectJobIds: options.protectJobIds } : undefined,
    );
    if (prep.displayPrompt) this.queuedPrompts.set(job, prep.prompt);
    return job;
  }

  private fallbackSandboxForJob(job: Job): SandboxMode {
    if (job.role === "advisor" && !job.originSandbox) {
      return "read-only";
    }
    const config = this.currentConfig();
    const profile = config.models.find(
      (candidate) =>
        candidate.harness === job.harness_id &&
        (candidate.id === job.model || candidate.model === job.model),
    );
    return (
      job.originSandbox ??
      profile?.defaultSandbox ??
      config.defaultSandbox ??
      "workspace-write"
    );
  }

  private jobEffortContext(job: Job) {
    const sessionId = job.session_id ?? job.intendedResumeSessionId;
    const session = sessionId ? this.manager.sessions.get(sessionId) : undefined;
    const profile = findProfile(
      this.currentConfig(),
      job.model,
      job.harness_id,
      job.profile_id ?? session?.profile_id,
    );
    const role: "execution" | "advisor" = job.role ?? session?.role ??
      (profile?.role === "advisor" ? "advisor" : "execution");
    return { profile, role, inherited: job.reasoning_effort };
  }

  private prepareResumeFromJob(
    parent: Job,
    args: {
      prompt: string;
      reasoning_effort?: string | null;
      label?: string | null;
      allow_user_gated_effort?: boolean;
    },
  ): PreparedRun {
    if (parent.originWorktreeFlag && !parent.worktree) {
      throw new Error(
        `Refusing to resume job ${parent.job_id}: its isolated worktree was removed. Pass an explicit workdir to resume instead of running directly in the main repository.`,
      );
    }
    const sessionId = parent.session_id;
    if (!sessionId) {
      throw new Error(`Job ${parent.job_id} has no session_id to resume.`);
    }
    const activeForSession = this.findActiveJobForSession(
      sessionId,
      parent.job_id,
    );
    if (activeForSession) {
      throw new Error(
        `Session ${sessionId} already has an active job (${activeForSession.job_id}); wait for it to finish before resuming.`,
      );
    }
    const { profile, role } = this.jobEffortContext(parent);
    const prep = prepareResume(
      {
        prompt: args.prompt,
        session_id: sessionId,
        harness: parent.harness_id,
        model: profile?.id ?? parent.model,
        sandbox: profile?.role === "advisor" ? undefined : this.fallbackSandboxForJob(parent),
        workdir: parent.worktree ? worktreeCwd(parent.worktree, parent.workdir) : parent.workdir ?? undefined,
        reasoning_effort: args.reasoning_effort ?? parent.reasoning_effort ?? undefined,
        label: args.label ?? undefined,
        allow_user_gated_effort: args.allow_user_gated_effort === true,
      },
      this.env,
      this.manager.sessions,
      this.configStore,
      process.platform,
      { inheritedRole: role, preserveCliDefault: args.reasoning_effort == null && parent.reasoning_effort === null },
    );
    if (parent.worktree) {
      prep.worktree = parent.worktree;
    }
    return prep;
  }

  private createResumedJob(parent: Job, prep: PreparedRun): Job {
    const nextJob = this.createJobFromPrep(
      prep,
      {
        conversation_id: parent.conversation_id,
        conversation_title: parent.conversation_title,
        role: parent.role,
        agent_name: parent.agent_name,
      },
      { inherited: parent, protectJobIds: [parent.job_id] },
    );
    if (parent.worktree) {
      nextJob.worktree = parent.worktree;
    }
    parent.steered_to_job_id = nextJob.job_id;
    nextJob.steered_from_job_id = parent.job_id;
    return nextJob;
  }

  private startInBackground(job: Job, prep: PreparedRun): void {
    void this.manager.startJob(job, prep).catch(() => {
      // startJob already records errors on the job.
    });
  }

  private handleJobTerminal(job: Job): void {
    while (job.pendingFollowups.length) {
      const first = job.pendingFollowups.shift()!;
      try {
        const prep = this.prepareResumeFromJob(job, first);
        const nextJob = this.createResumedJob(job, prep);
        nextJob.pendingFollowups = job.pendingFollowups.splice(0);
        job.addEvent(
          "status",
          "Follow-up started",
          `Automatically resumed session in job ${nextJob.job_id}.`,
        );
        this.manager.persistHistorySoon();
        this.startInBackground(nextJob, prep);
        return;
      } catch (error) {
        job.addEvent(
          "error",
          "Follow-up skipped",
          `Queued follow-up ${first.followup_id ?? ""} skipped: ${errorMessage(error)}`,
        );
        this.manager.persistHistorySoon();
      }
    }
  }

  private validateSteerEffort(
    job: Job,
    effort: string | null | undefined,
    allowUserGatedEffort: boolean,
  ): void {
    const { profile, inherited, role } = this.jobEffortContext(job);
    resolveEffortForTarget(job.model, profile, effort ?? inherited, allowUserGatedEffort, role);
  }

  private async steerJob(args: Record<string, unknown>): Promise<ToolResult> {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    if (this.manager.isShuttingDown()) {
      return errorResult("Server is shutting down.");
    }
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    const validModes: readonly SteerMode[] = [
      "followup",
      "steer",
      "interrupt",
      "clear_queue",
      "edit_followup",
      "remove_followup",
      "replace_queue",
    ];
    const mode: SteerMode =
      typeof args.mode === "string" &&
      (validModes as readonly string[]).includes(args.mode)
        ? (args.mode as SteerMode)
        : "followup";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (
      (mode === "followup" || mode === "steer" || mode === "interrupt") &&
      !prompt
    ) {
      return errorResult("'prompt' is required.");
    }
    const reasoningEffort =
      typeof args.reasoning_effort === "string" && args.reasoning_effort.trim()
        ? args.reasoning_effort.trim()
        : null;
    const label =
      typeof args.label === "string" && args.label.trim()
        ? args.label.trim()
        : null;
    const allowUserGatedEffort = args.allow_user_gated_effort === true;
    if (mode === "followup" || mode === "steer" || mode === "interrupt") {
      try {
        this.validateSteerEffort(job, reasoningEffort, allowUserGatedEffort);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }

    if (mode === "clear_queue") {
      const clearedCount = this.manager.clearPendingFollowups(job);
      const structured: Record<string, unknown> = {
        action: "steer",
        status: "queue_cleared",
        mode: "clear_queue",
        job_id: job.job_id,
        cleared_count: clearedCount,
        queued_count: job.pendingFollowups.length,
        queued_followups: job.queuedFollowupViews() as unknown as unknown[],
        agent_names: [displayJobTitle(job)],
        target_jobs: [summarizeTargetJob(job)],
        job: job.summary() as unknown as Record<string, unknown>,
      };
      return textResult(formatJsonText(structured), structured);
    }

    const selector = {
      followup_id:
        typeof args.followup_id === "string" ? args.followup_id : null,
      index:
        typeof args.followup_index === "number" &&
        Number.isInteger(args.followup_index)
          ? args.followup_index
          : null,
    };

    if (mode === "edit_followup") {
      const patch: {
        prompt?: string;
        reasoning_effort?: string | null;
        has_reasoning_effort?: boolean;
        label?: string | null;
        has_label?: boolean;
        allow_user_gated_effort?: boolean;
        new_index?: number | null;
      } = {};
      if (args.prompt !== undefined) {
        if (typeof args.prompt !== "string" || !args.prompt.trim()) {
          return errorResult(
            "'prompt' must be a non-empty string when provided for edit_followup.",
          );
        }
        patch.prompt = args.prompt.trim();
      }
      if (args.reasoning_effort !== undefined) {
        if (
          typeof args.reasoning_effort !== "string" ||
          !args.reasoning_effort.trim()
        ) {
          return errorResult(
            "'reasoning_effort' must be a non-empty string when provided.",
          );
        }
        const effort = args.reasoning_effort.trim();
        if (!VALID_REASONING_EFFORTS.includes(effort as never)) {
          return errorResult(
            `Invalid reasoning_effort '${effort}'. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
          );
        }
        patch.reasoning_effort = effort;
        patch.has_reasoning_effort = true;
      }
      if (args.label !== undefined) {
        if (typeof args.label !== "string") {
          return errorResult("'label' must be a string.");
        }
        patch.label = args.label.trim() || null;
        patch.has_label = true;
      }
      if (typeof args.allow_user_gated_effort === "boolean") {
        patch.allow_user_gated_effort = args.allow_user_gated_effort;
      }
      if (typeof args.new_index === "number") {
        patch.new_index = args.new_index;
      }
      try {
        const followup = this.manager.editPendingFollowup(
          job,
          selector,
          patch,
          (item) => this.validateSteerEffort(
            job,
            item.reasoning_effort,
            item.allow_user_gated_effort === true,
          ),
        );
        const structured: Record<string, unknown> = {
          action: "steer",
          status: "queue_updated",
          mode: "edit_followup",
          job_id: job.job_id,
          followup: followup as unknown as Record<string, unknown>,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews() as unknown as unknown[],
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary() as unknown as Record<string, unknown>,
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }

    if (mode === "remove_followup") {
      try {
        const removed = this.manager.removePendingFollowup(job, selector);
        const structured: Record<string, unknown> = {
          action: "steer",
          status: "queue_updated",
          mode: "remove_followup",
          job_id: job.job_id,
          removed_followup: removed as unknown as Record<string, unknown>,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews() as unknown as unknown[],
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary() as unknown as Record<string, unknown>,
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }

    if (mode === "replace_queue") {
      if (!Array.isArray(args.queue)) {
        return errorResult(
          "'queue' is required for mode='replace_queue' and must be an array.",
        );
      }
      if (args.queue.length > MAX_PENDING_FOLLOWUPS) {
        return errorResult(
          `Job ${job.job_id} cannot have more than ${MAX_PENDING_FOLLOWUPS} queued follow-ups.`,
        );
      }
      const items: PendingFollowup[] = [];
      const requestedAt = Date.now();
      for (let i = 0; i < args.queue.length; i += 1) {
        const raw = args.queue[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return errorResult(`queue[${i}] must be an object.`);
        }
        const record = raw as Record<string, unknown>;
        const itemPrompt =
          typeof record.prompt === "string" ? record.prompt.trim() : "";
        if (!itemPrompt) {
          return errorResult(
            `queue[${i}].prompt must be a non-empty string.`,
          );
        }
        let itemEffort: string | null = null;
        if (
          record.reasoning_effort !== undefined &&
          record.reasoning_effort !== null
        ) {
          if (
            typeof record.reasoning_effort !== "string" ||
            !record.reasoning_effort.trim()
          ) {
            return errorResult(
              `queue[${i}].reasoning_effort must be a non-empty string when provided.`,
            );
          }
          itemEffort = record.reasoning_effort.trim();
          if (!VALID_REASONING_EFFORTS.includes(itemEffort as never)) {
            return errorResult(
              `queue[${i}].reasoning_effort '${itemEffort}' is invalid. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
            );
          }
        }
        let itemLabel: string | null = null;
        if (record.label !== undefined && record.label !== null) {
          if (typeof record.label !== "string") {
            return errorResult(`queue[${i}].label must be a string.`);
          }
          itemLabel = record.label.trim() || null;
        }
        if (
          record.allow_user_gated_effort !== undefined &&
          typeof record.allow_user_gated_effort !== "boolean"
        ) {
          return errorResult(
            `queue[${i}].allow_user_gated_effort must be a boolean.`,
          );
        }
        const itemAllow = (record.allow_user_gated_effort ?? allowUserGatedEffort) === true;
        try {
          this.validateSteerEffort(job, itemEffort, itemAllow);
        } catch (error) {
          return errorResult(errorMessage(error));
        }
        let followupId: string | undefined;
        if (record.followup_id !== undefined) {
          if (typeof record.followup_id !== "string") {
            return errorResult(`queue[${i}].followup_id must be a string.`);
          }
          const trimmedId = record.followup_id.trim();
          if (trimmedId) followupId = trimmedId;
        }
        items.push({
          ...(followupId ? { followup_id: followupId } : {}),
          prompt: itemPrompt,
          reasoning_effort: itemEffort,
          label: itemLabel,
          allow_user_gated_effort: itemAllow,
          requested_at_ms: requestedAt,
        });
      }
      try {
        this.manager.replacePendingFollowups(job, items);
        const structured: Record<string, unknown> = {
          action: "steer",
          status: "queue_updated",
          mode: "replace_queue",
          job_id: job.job_id,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews() as unknown as unknown[],
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary() as unknown as Record<string, unknown>,
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }

    if (this.steeringJobs.has(jobId)) {
      return errorResult(
        `Job ${jobId} is already being steered; wait for steering to complete.`,
      );
    }
    const sessionLockKey = job.session_id?.trim() || null;
    if (sessionLockKey && this.steeringSessions.has(sessionLockKey)) {
      return errorResult(
        `Session ${sessionLockKey} is already being steered; wait for steering to complete.`,
      );
    }
    this.steeringJobs.add(jobId);
    if (sessionLockKey) this.steeringSessions.add(sessionLockKey);
    try {
      if (mode === "followup") {
        if (job.status === "queued" || job.status === "running") {
          let followup;
          try {
            followup = this.manager.queueFollowup(job, {
              prompt,
              reasoning_effort: reasoningEffort,
              label,
              allow_user_gated_effort: allowUserGatedEffort,
              requested_at_ms: Date.now(),
            });
          } catch (error) {
            return errorResult(errorMessage(error));
          }
          const structured: Record<string, unknown> = {
            action: "steer",
            status: "queued_followup",
            mode: "followup",
            job_id: job.job_id,
            followup: followup as unknown as Record<string, unknown>,
            agent_names: [displayJobTitle(job)],
            target_jobs: [summarizeTargetJob(job)],
            queued_count: job.pendingFollowups.length,
            queued_followups: job.queuedFollowupViews() as unknown as unknown[],
            job: job.summary() as unknown as Record<string, unknown>,
          };
          return textResult(formatJsonText(structured), structured);
        }
        if (!job.session_id) {
          return errorResult(`Job ${job.job_id} has no session_id to resume.`);
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "followup",
          parent_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          allow_user_gated_effort: allowUserGatedEffort,
        });
      }

      if (mode === "steer") {
        const changesEffort = reasoningEffort !== null && reasoningEffort !== job.reasoning_effort;
        if (!changesEffort && job.status === "running" && job.liveTurnHandle?.supportsLiveSteer) {
          let accepted = false;
          try {
            accepted = await job.liveTurnHandle.steerLive(prompt);
          } catch {
            accepted = false;
          }
          if (accepted) {
            job.steered_live_count += 1;
            job.addEvent("status", "Live steer injected", prompt);
            this.manager.persistHistorySoon();
            const structured: Record<string, unknown> = {
              action: "steer",
              status: "steered_live",
              mode: "steer",
              delivery: "live",
              job_id: job.job_id,
              steered_live_count: job.steered_live_count,
              queued_count: job.pendingFollowups.length,
              queued_followups: job.queuedFollowupViews() as unknown as unknown[],
              agent_names: [displayJobTitle(job)],
              target_jobs: [summarizeTargetJob(job)],
              job: job.summary() as unknown as Record<string, unknown>,
            };
            return textResult(formatJsonText(structured), structured);
          }
        }
        if (job.status === "running" || job.status === "queued") {
          let followup;
          try {
            followup = this.manager.queueFollowup(
              job,
              {
                prompt,
                reasoning_effort: reasoningEffort,
                label,
                allow_user_gated_effort: allowUserGatedEffort,
                requested_at_ms: Date.now(),
              },
              { position: "front" },
            );
          } catch (error) {
            return errorResult(errorMessage(error));
          }
          const structured: Record<string, unknown> = {
            action: "steer",
            status: "queued_front",
            mode: "steer",
            delivery: "queued_front",
            job_id: job.job_id,
            followup: followup as unknown as Record<string, unknown>,
            queued_count: job.pendingFollowups.length,
            queued_followups: job.queuedFollowupViews() as unknown as unknown[],
            agent_names: [displayJobTitle(job)],
            target_jobs: [summarizeTargetJob(job)],
            job: job.summary() as unknown as Record<string, unknown>,
          };
          return textResult(formatJsonText(structured), structured);
        }
        if (!job.session_id) {
          return errorResult(`Job ${job.job_id} has no session_id to resume.`);
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "steer",
          parent_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          allow_user_gated_effort: allowUserGatedEffort,
        });
      }

      if (job.status === "queued") {
        const preserveQueue = args.preserve_queue === true;
        const executionPrompt = this.queuedPrompts.get(job);
        try {
          const combinedPrompt = `${job.prompt}\n\n[Updated Steering Instruction]\n${prompt}`;
          const { profile, role } = this.jobEffortContext(job);
          const sandbox = profile?.role === "advisor" ? undefined : this.fallbackSandboxForJob(job);
          let prep: PreparedRun;
          if (job.intendedResumeSessionId) {
            prep = prepareResume(
              {
                prompt: combinedPrompt,
                session_id: job.intendedResumeSessionId,
                harness: job.harness_id,
                model: profile?.id ?? job.model,
                workdir: job.worktree ? worktreeCwd(job.worktree, job.workdir) : job.workdir ?? undefined,
                reasoning_effort:
                  reasoningEffort ?? job.reasoning_effort ?? undefined,
                sandbox,
                label: label ?? job.label ?? undefined,
                agent_name: job.agent_name ?? undefined,
                allow_user_gated_effort: allowUserGatedEffort,
              },
              this.env,
              this.manager.sessions,
              this.configStore,
              process.platform,
              { inheritedRole: role, preserveCliDefault: reasoningEffort == null && job.reasoning_effort === null },
            );
            if (job.worktree) {
              prep.worktree = job.worktree;
              prep.cwd = prep.workdir;
            } else {
              prep.worktree = null;
              prep.cwd = prep.workdir;
            }
          } else {
            prep = prepareExec(
              {
                prompt: executionPrompt
                  ? `${executionPrompt}\n\n[Updated Steering Instruction]\n${prompt}`
                  : combinedPrompt,
                harness: job.harness_id,
                model: profile?.id ?? job.model,
                workdir: job.worktree ? worktreeCwd(job.worktree, job.workdir) : job.workdir ?? undefined,
                reasoning_effort:
                  reasoningEffort ?? job.reasoning_effort ?? undefined,
                sandbox: sandbox ?? "read-only",
                ...(job.originWorktreeFlag ? { worktree: true } : {}),
                label: label ?? job.label ?? undefined,
                agent_name: job.agent_name ?? undefined,
                allow_user_gated_effort: allowUserGatedEffort,
              },
              this.env,
              this.configStore,
              { inheritedRole: role, displayPrompt: executionPrompt ? combinedPrompt : undefined },
            );
          }
          const existing = preserveQueue ? [...job.pendingFollowups] : [];
          this.manager.cancelJob(job, "Interrupted for steering.");
          const nextJob = this.createJobFromPrep(
            prep,
            {
              conversation_id: job.conversation_id,
              conversation_title: job.conversation_title,
              role: job.role,
              agent_name: job.agent_name,
            },
            { inherited: job, protectJobIds: [job.job_id] },
          );
          nextJob.pendingFollowups = existing;
          job.steered_to_job_id = nextJob.job_id;
          nextJob.steered_from_job_id = job.job_id;
          this.manager.persistHistorySoon();
          this.startInBackground(nextJob, prep);
          const structured: Record<string, unknown> = {
            action: "steer",
            status: "started",
            mode: "interrupt",
            interrupted_job_id: job.job_id,
            job_id: nextJob.job_id,
            job_ids: [nextJob.job_id],
            agent_names: [displayJobTitle(nextJob)],
            target_jobs: [summarizeTargetJob(nextJob)],
            job: nextJob.summary() as unknown as Record<string, unknown>,
          };
          return textResult(formatJsonText(structured), structured);
        } catch (error) {
          return errorResult(errorMessage(error));
        }
      }

      if (job.status === "running") {
        if (!job.session_id) {
          return errorResult(
            `Job ${job.job_id} has not reported a session_id yet; wait briefly for session initialization or use mode='followup' to queue your instruction.`,
          );
        }
        const preserveQueue = args.preserve_queue === true;
        let prepared: PreparedRun;
        try {
          prepared = this.prepareResumeFromJob(job, {
            prompt, label, reasoning_effort: reasoningEffort,
            allow_user_gated_effort: allowUserGatedEffort,
          });
        } catch (error) {
          return errorResult(errorMessage(error));
        }
        const settled = await this.manager.interruptJobForSteer(
          job,
          "Interrupted for steering.",
          { preserveQueue },
        );
        if (this.manager.isShuttingDown()) {
          return errorResult("Server is shutting down.");
        }
        if (!settled) {
          return errorResult(
            `Job ${job.job_id} did not exit cleanly in time; refusing to resume the session while the previous process may still be running.`,
          );
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "interrupt",
          parent_job_id: job.job_id,
          interrupted_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          prepared,
          pendingFollowups: preserveQueue ? job.pendingFollowups.splice(0) : [],
          allow_user_gated_effort: allowUserGatedEffort,
        });
      }

      if (!job.session_id) {
        return errorResult(`Job ${job.job_id} has no session_id to resume.`);
      }
      return this.startSteeredResume(job, {
        status: "started",
        mode: "interrupt",
        parent_job_id: job.job_id,
        prompt,
        reasoning_effort: reasoningEffort,
        label,
        allow_user_gated_effort: allowUserGatedEffort,
      });
    } finally {
      this.steeringJobs.delete(jobId);
      if (sessionLockKey) this.steeringSessions.delete(sessionLockKey);
    }
  }

  private startSteeredResume(
    parent: Job,
    options: {
      status: "started";
      mode: "followup" | "steer" | "interrupt";
      parent_job_id: string;
      interrupted_job_id?: string;
      prompt: string;
      reasoning_effort?: string | null;
      label?: string | null;
      prepared?: PreparedRun;
      pendingFollowups?: PendingFollowup[];
      allow_user_gated_effort?: boolean;
    },
  ): ToolResult {
    let nextJob: Job;
    let prep: PreparedRun;
    try {
      prep = options.prepared ?? this.prepareResumeFromJob(parent, options);
      nextJob = this.createResumedJob(parent, prep);
    } catch (error) {
      return errorResult(errorMessage(error));
    }
    if (options.pendingFollowups && options.pendingFollowups.length > 0) {
      nextJob.pendingFollowups = options.pendingFollowups;
    }
    this.manager.persistHistorySoon();
    this.startInBackground(nextJob, prep);
    const structured: Record<string, unknown> = {
      action: "steer",
      status: options.status,
      mode: options.mode,
      parent_job_id: options.parent_job_id,
      job_id: nextJob.job_id,
      job_ids: [nextJob.job_id],
      agent_names: [displayJobTitle(nextJob)],
      target_jobs: [summarizeTargetJob(nextJob)],
      job: nextJob.summary() as unknown as Record<string, unknown>,
    };
    if (options.interrupted_job_id) {
      structured.interrupted_job_id = options.interrupted_job_id;
    }
    return textResult(formatJsonText(structured), structured);
  }

  private async waitForSyncJob(
    job: Job,
    runPromise: Promise<void>,
    inflight?: InflightRequest,
  ): Promise<void> {
    const signal = inflight?.controller.signal;
    if (!signal) {
      await Promise.race([runPromise, job.done]);
      return;
    }
    if (signal.aborted) return;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([runPromise, job.done, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private formatSyncJobResult(job: Job): ToolResult {
    const detail = job.detail();
    if (!isTerminalStatus(job.status)) {
      const text = `${formatJobBlock(job)}\nDetached from host wait; worker continues running in the background (job_id: ${job.job_id}).`;
      return textResult(text, {
        job: detail as unknown as Record<string, unknown>,
        job_id: job.job_id,
        status: job.status,
        detached: true,
      });
    }
    const result = textResult(formatJobBlock(job), {
      job: detail as unknown as Record<string, unknown>,
      job_id: job.job_id,
      status: job.status,
    });
    if (job.status === "error" || job.status === "cancelled") {
      result.isError = true;
    }
    return result;
  }

  private async runJobSync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const { prep, meta } = this.prepareStart(args, inflight, { grantTool: "RunTask" });
    const job = this.createJobFromPrep(prep, meta);
    inflight?.jobs.add(job);
    const runPromise = this.manager.startJob(job, prep);
    await this.waitForSyncJob(job, runPromise, inflight);
    return this.formatSyncJobResult(job);
  }

  private resolveWaitScriptPath(): string | null {
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      ...(this.scriptDir ? [path.join(this.scriptDir, "wait.mjs")] : []),
      path.join(moduleDir, "wait.mjs"),
      path.resolve(moduleDir, "..", "dist", "wait.mjs"),
      path.resolve(moduleDir, "..", "..", "plugin", "bin", "wait.mjs"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }

  private waitInstructions(jobIds: string[], mode: "all" | "any" = "all") {
    const script = this.resolveWaitScriptPath();
    if (!this.liveSignals || !jobIds.length || !script) return {};
    const dir = this.liveSignals.dir;
    const wait_args = [script, "--dir", dir, "--mode", mode, ...jobIds];
    const quote = (value: string) => {
      if (/^[a-zA-Z0-9_ .:/\\-]+$/.test(value)) return `"${value}"`;
      const escape = process.platform === "win32" ? "''" : "'\\''";
      return `'${value.replaceAll("'", escape)}'`;
    };
    return {
      wait_args,
      wait_command: `node ${quote(script)} --dir ${quote(dir)} --mode ${mode} ${jobIds.join(" ")}`,
    };
  }

  private prepareStart(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
    options: { grantTool: PlanGrantTool; authorizedPlanPaths?: ReadonlySet<string> } = { grantTool: "StartTask" },
  ) {
    const meta = this.resolveJobConversationAndRole(args, inflight);
    const trustedConversationId = inflight?.conversationId || this.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null;
    const grantConversationId = typeof args.conversation_id === "string" ? args.conversation_id.trim() || null : null;
    const prep = prepareExec(args, this.env, this.configStore, {
      ...options,
      trustedConversationId,
      grantConversationId: trustedConversationId && trustedConversationId !== grantConversationId ? null : grantConversationId,
    });
    return { prep, meta };
  }

  private startBatchAsync(args: Record<string, unknown>, inflight?: InflightRequest): ToolResult {
    // validateToolArguments checks the batch envelope and every prompt before dispatch.
    const tasks = args.tasks as Record<string, unknown>[];
    const failed: { index: number; error: string }[] = [];
    const counts = new Map<string, number>();
    const roots = new Map<string, string | null>();
    const pending = [];
    for (const [index, task] of tasks.entries()) {
      const worker = {
        ...task,
        workdir: typeof task.workdir === "string" && !task.workdir.trim() ? args.workdir : task.workdir ?? args.workdir,
        plan_file: typeof task.plan_file === "string" && !task.plan_file.trim() ? args.plan_file : task.plan_file ?? args.plan_file,
        conversation_id: args.conversation_id,
        conversation_title: args.conversation_title,
      };
      try {
        validateToolArguments("StartTask", worker);
        const start = this.prepareStart(worker, inflight, { grantTool: "StartBatch" });
        const { prep } = start;
        let root = null;
        if (
          tasks.length > 1 &&
          args.auto_worktree !== false &&
          prep.role !== "advisor" &&
          prep.sandbox !== "read-only"
        ) {
          if (!roots.has(prep.workdir)) {
            const repo = findGitRoot(prep.workdir);
            roots.set(prep.workdir, repo ? normalizeContainmentPath(repo) : null);
          }
          root = roots.get(prep.workdir) ?? null;
          if (root) counts.set(root, (counts.get(root) ?? 0) + 1);
        }
        pending.push({ index, worker, start, root });
      } catch (error) {
        failed.push({ index, error: errorMessage(error) });
      }
    }

    const jobs = [];
    const jobIds: string[] = [];
    const isolated: string[] = [];
    for (const { index, worker, start, root } of pending) {
      try {
        const automatic =
          root !== null && (counts.get(root) ?? 0) >= 2 && tasks[index]!.worktree === undefined;
        // Rebuild with the isolation flag so backend and retry closures capture it.
        const authorizedPath = start.prep.planFilePath;
        const prepared = automatic
          ? this.prepareStart({ ...worker, worktree: true }, inflight, {
              grantTool: "StartBatch",
              authorizedPlanPaths: authorizedPath ? new Set([normalizeContainmentPath(authorizedPath)]) : undefined,
            })
          : start;
        const job = this.launchPrepared(prepared);
        jobs.push(job);
        jobIds.push(job.job_id);
        if (automatic) isolated.push(job.job_id);
      } catch (error) {
        failed.push({ index, error: errorMessage(error) });
      }
    }
    const mode = args.wait_mode === "any" ? "any" : "all";
    const result = {
      ok: failed.length === 0,
      started_count: jobs.length,
      failed_count: failed.length,
      job_ids: jobIds,
      jobs,
      failed,
      auto_worktree_applied_ids: isolated,
      wait_mode: mode,
      wait_script: this.resolveWaitScriptPath(),
      live_dir: this.liveSignals?.dir ?? null,
      wait_command: null,
      ...this.waitInstructions(jobIds, mode),
    };
    const response = textResult(formatJsonText(result), result);
    if (!jobs.length) response.isError = true;
    return response;
  }

  private launchPrepared({ prep, meta }: ReturnType<OrchestratorServer["prepareStart"]>) {
    const job = this.createJobFromPrep(prep, meta);
    const summary = job.summary();
    this.startInBackground(job, prep);
    return summary;
  }

  private startJobAsync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): ToolResult {
    const job = this.launchPrepared(this.prepareStart(args, inflight));
    const text = `Started job ${job.job_id} (${job.backend} · ${job.model}).\n${formatJsonText(job)}`;
    const structured: Record<string, unknown> = {
      job,
      job_id: job.job_id,
      job_ids: [job.job_id],
    };
    Object.assign(structured, this.waitInstructions([job.job_id]));
    return textResult(text, structured);
  }

  private findLastResume(args: Record<string, unknown>) {
    const { harness } = resolveHarnessTarget(
      this.currentConfig(),
      typeof args.harness === "string" ? args.harness : "",
      typeof args.model === "string" ? args.model : "",
      { env: this.env, hasFile: this.configStore.hasConfigFile() },
    );
    const requestedDir = typeof args.workdir === "string" ? args.workdir.trim() : "";
    const workdir = normalizeContainmentPath(requestedDir || process.cwd());
    const matches = (dir?: string | null) => !!dir && normalizeContainmentPath(dir) === workdir;
    let prior: Job | undefined;
    for (const job of this.manager.jobs.values()) {
      const jobSessionId = job.session_id ?? job.intendedResumeSessionId;
      if (!jobSessionId || (!job.session_id && isTerminalStatus(job.status))) continue;
      if (job.harness_id !== harness.id || !(matches(job.workdir) || matches(job.worktree))) continue;
      if (!prior || (job.finished_at_ms ?? job.started_at_ms) >= (prior.finished_at_ms ?? prior.started_at_ms)) {
        prior = job;
      }
    }
    if (prior) return { prior, id: prior.session_id ?? prior.intendedResumeSessionId };
    const id = this.manager.sessions.latestMatchingId((record) =>
      (record.harness_id ?? record.backend) === harness.id && (matches(record.workdir) || matches(record.worktree)),
    );
    return { prior: undefined, id };
  }

  private buildResumePrepAndMeta(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): {
    prep: PreparedRun;
    meta: {
      conversation_id: string | null;
      conversation_title: string | null;
      role: "execution" | "advisor" | null;
    };
    prior: Job | undefined;
  } {
    const rawSessionId =
      typeof args.session_id === "string" && args.session_id.trim()
        ? args.session_id.trim()
        : null;
    const { prior, id } = rawSessionId
      ? { prior: this.findLatestJobForSession(rawSessionId), id: rawSessionId }
      : this.findLastResume(args);
    if (id) {
      if (this.steeringSessions.has(id)) {
        throw new Error(`Session ${id} is currently being steered; wait for steering to complete.`);
      }
      const active = this.findActiveJobForSession(id);
      if (active) {
        throw new Error(
          `Session ${id} already has an active job (${active.job_id}); wait for it to finish or use SteerTask.`,
        );
      }
    }
    // Preserve a missing session_id for native --last/--continue, even when we know its metadata.
    const session = id ? this.manager.sessions.get(id) : undefined;
    const recorded: SessionRecord | undefined = prior ? {
      backend: prior.backend,
      harness_id: prior.harness_id,
      profile_id: prior.profile_id ?? session?.profile_id,
      model: prior.model,
      role: prior.role ?? session?.role,
      reasoning_effort: prior.reasoning_effort,
      sandbox: prior.originSandbox ?? session?.sandbox,
      agent_name: prior.agent_name ?? session?.agent_name,
      worktree: prior.worktree,
      workdir: prior.workdir,
      origin_worktree: prior.originWorktreeFlag,
    } : session;
    const explicitWorkdir = typeof args.workdir === "string" && args.workdir.trim()
      ? args.workdir.trim()
      : null;
    if (recorded?.origin_worktree && !recorded.worktree && !explicitWorkdir) {
      const source = prior ? `job ${prior.job_id}` : `session ${id}`;
      throw new Error(
        `Refusing to resume ${source}: its isolated worktree was removed. Pass an explicit workdir to resume instead of running directly in the main repository.`,
      );
    }
    const enrichedArgs = { ...args };
    if (!explicitWorkdir && recorded && (prior || !rawSessionId)) {
      enrichedArgs.workdir = recorded.worktree
        ? worktreeCwd(recorded.worktree, recorded.workdir ?? null)
        : recorded.workdir;
    }
    const prep = prepareResume(
      enrichedArgs,
      this.env,
      this.manager.sessions,
      this.configStore,
      process.platform,
      { recorded },
    );
    if (!rawSessionId) {
      const activeHarnessJob = [...this.manager.jobs.values()].find(
        (job) =>
          (job.status === "queued" || job.status === "running") &&
          job.harness_id === prep.harness_id,
      );
      if (activeHarnessJob) {
        throw new Error(
          `Harness '${prep.harness_id}' already has an active job (${activeHarnessJob.job_id}); wait for it to finish or pass an explicit session_id.`,
        );
      }
    }
    if (recorded?.worktree && !explicitWorkdir) prep.worktree = recorded.worktree;
    if (!rawSessionId && id) prep.intendedResumeSessionId = id;
    const meta = this.resolveJobConversationAndRole(args, inflight, prior);
    meta.role ??= recorded?.role ?? null;
    return { prep, meta, prior };
  }

  private startResumeAsync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): ToolResult {
    const { prep, meta, prior } = this.buildResumePrepAndMeta(args, inflight);
    const job = this.createJobFromPrep(prep, meta, {
      inherited: prior,
      protectJobIds: prior ? [prior.job_id] : undefined,
    });
    if (prior?.worktree && !args.workdir) {
      job.worktree = prior.worktree;
    }
    const summary = job.summary();
    const summaryRecord = summary as unknown as Record<string, unknown>;
    void this.manager.startJob(job, prep).catch(() => {
      // startJob already records errors on the job.
    });
    const text = `Started resumed job ${displayJobTitle(job)} (${job.job_id} · ${job.backend} · ${job.model}).\n${formatJsonText(summary)}`;
    const structured: Record<string, unknown> = {
      job: summaryRecord,
      job_id: job.job_id,
      job_ids: [job.job_id],
    };
    Object.assign(structured, this.waitInstructions([job.job_id]));
    return textResult(text, structured);
  }

  private async resumeJobSync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const { prep, meta, prior } = this.buildResumePrepAndMeta(args, inflight);
    const job = this.createJobFromPrep(prep, meta, {
      inherited: prior,
      protectJobIds: prior ? [prior.job_id] : undefined,
    });
    if (prior?.worktree && !args.workdir) {
      job.worktree = prior.worktree;
    }
    inflight?.jobs.add(job);
    const runPromise = this.manager.startJob(job, prep);
    await this.waitForSyncJob(job, runPromise, inflight);
    return this.formatSyncJobResult(job);
  }

  private async waitForJobs(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const jobIds = Array.isArray(args.job_ids)
      ? (args.job_ids as string[])
      : [];
    const rawTimeout =
      typeof args.timeout_seconds === "number"
        ? args.timeout_seconds
        : 150;
    const timeoutSeconds = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Math.floor(rawTimeout)),
    );
    const mode: WaitMode = args.mode === "any" ? "any" : "all";

    const found: Job[] = [];
    const missingIds: string[] = [];
    const blocks: string[] = [];
    for (const id of jobIds) {
      const job = this.manager.get(id);
      if (job) {
        found.push(job);
      } else {
        missingIds.push(id);
        blocks.push(`Job ${id}: not found.`);
      }
    }

    if (jobIds.length > 0 && found.length === 0) {
      const structured: Record<string, unknown> = {
        action: "wait",
        jobs: [],
        agent_names: [],
        target_jobs: [],
        timed_out: false,
        no_matches: true,
        missing_ids: missingIds,
        mode,
        completed_ids: [],
        active_ids: [],
      };
      const res = textResult(blocks.join("\n\n"), structured);
      res.isError = true;
      return res;
    }

    const outcome = await waitForJobsDone(
      found,
      timeoutSeconds * 1000,
      signal,
      mode,
    );
    const timedOut = outcome === "timeout";
    const cancelled = outcome === "cancelled";
    const completedIds = found
      .filter((job) => isTerminalStatus(job.status))
      .map((job) => job.job_id);
    const activeIds = found
      .filter((job) => !isTerminalStatus(job.status))
      .map((job) => job.job_id);

    const summaries: JobSummary[] = [];
    for (const job of found) {
      if (mode === "any" && !timedOut && !cancelled && !isTerminalStatus(job.status)) {
        const title = job.label ? `${job.label} (${job.job_id})` : job.job_id;
        blocks.push(
          `Job ${title} [${job.status}] is still active — ${job.last_activity}`,
        );
      } else {
        blocks.push(formatJobBlock(job));
      }
      summaries.push(job.summary());
    }
    if (timedOut) {
      const stillActive = found.filter((job) => !isTerminalStatus(job.status));
      if (stillActive.length > 0) {
        blocks.push(
          `Timed out after ${timeoutSeconds}s; still running: ${stillActive
            .map((job) => job.job_id)
            .join(", ")}`,
        );
      }
    } else if (cancelled) {
      blocks.push("Wait cancelled by client.");
    }
    if (blocks.length === 0) blocks.push("No jobs matched.");

    const structured: Record<string, unknown> = {
      action: "wait",
      jobs: summaries as unknown as unknown[],
      agent_names: found.map((job) => displayJobTitle(job)),
      target_jobs: found.map((job) => summarizeTargetJob(job)),
      timed_out: timedOut,
      mode,
      completed_ids: completedIds,
      active_ids: activeIds,
    };
    if (missingIds.length > 0) structured.missing_ids = missingIds;
    if (cancelled) structured.cancelled = true;
    if (timedOut && activeIds.length > 0) {
      Object.assign(structured, this.waitInstructions(activeIds, mode));
    }
    return textResult(blocks.join("\n\n"), structured);
  }

  private jobStatus(args: Record<string, unknown>): ToolResult {
    const ids = Array.isArray(args.job_ids)
      ? (args.job_ids as string[])
      : null;
    const rawTail =
      typeof args.tail_events === "number" && Number.isInteger(args.tail_events)
        ? args.tail_events
        : 0;
    const tailEvents = rawTail > 0 ? Math.min(50, Math.max(1, rawTail)) : 0;
    this.currentConfig();
    const secrets = this.collectActiveSecrets();
    const withRecentEvents = (
      job: Job,
      summary: JobSummary,
    ): Record<string, unknown> => {
      const queuedViews = job.queuedFollowupViews();
      const redactedQueued =
        secrets.length > 0
          ? queuedViews.map((item) => ({
              ...item,
              prompt: redactTextSecrets(item.prompt, secrets),
              ...(item.label
                ? { label: redactTextSecrets(item.label, secrets) }
                : {}),
            }))
          : queuedViews;
      const baseSummary: Record<string, unknown> = {
        ...(summary as unknown as Record<string, unknown>),
        ...(redactedQueued.length > 0
          ? { queued_followups: redactedQueued }
          : {}),
      };
      if (tailEvents <= 0) return baseSummary;
      const redactedSummary: Record<string, unknown> = { ...baseSummary };
      for (const [key, value] of Object.entries(redactedSummary)) {
        if (typeof value === "string") {
          redactedSummary[key] = redactTextSecrets(value, secrets);
        }
      }
      const liveTail = isTerminalStatus(job.status)
        ? this.resolveLiveJobTranscript(job)?.events
        : undefined;
      const recent = (liveTail ?? job.events).slice(-tailEvents).map((event) => ({
        seq: event.seq,
        ts_ms: event.ts_ms,
        kind: event.kind,
        title: redactTextSecrets(event.title, secrets),
        text: redactTextSecrets(event.text ?? "", secrets),
        ...(event.raw_line !== undefined ? { raw_line: event.raw_line } : {}),
      }));
      return {
        ...redactedSummary,
        recent_events: recent,
      };
    };

    if (!ids) {
      const summaries = this.manager.listSummaries();
      const matchedJobs: Job[] = [];
      const jobs = summaries.map((summary) => {
        const job = this.manager.get(summary.job_id);
        if (job) matchedJobs.push(job);
        return job ? withRecentEvents(job, summary) : summary;
      });
      return textResult(formatJsonText(jobs), {
        action: "check",
        jobs: jobs as unknown as unknown[],
        agent_names: matchedJobs.slice(0, 6).map((job) => displayJobTitle(job)),
        target_jobs: matchedJobs.slice(0, 6).map((job) => summarizeTargetJob(job)),
      });
    }

    const jobs: Array<Record<string, unknown>> = [];
    const matchedJobs: Job[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const job = this.manager.get(id);
      if (job) {
        matchedJobs.push(job);
        jobs.push(withRecentEvents(job, job.summary()));
      } else {
        missing.push(id);
      }
    }
    const structured: Record<string, unknown> = {
      action: "check",
      jobs: jobs as unknown as unknown[],
      agent_names: matchedJobs.map((job) => displayJobTitle(job)),
      target_jobs: matchedJobs.map((job) => summarizeTargetJob(job)),
    };
    if (missing.length > 0) structured.missing = missing;
    const text =
      missing.length > 0
        ? `${formatJsonText(jobs)}\nMissing job ids: ${missing.join(", ")}`
        : formatJsonText(jobs);
    return textResult(text, structured);
  }

  private cancelJobs(args: Record<string, unknown>): ToolResult {
    const rawIds: string[] = [];
    if (typeof args.job_id === "string") rawIds.push(args.job_id);
    if (Array.isArray(args.job_ids)) {
      for (const entry of args.job_ids) {
        if (typeof entry === "string") rawIds.push(entry);
      }
    }
    const jobIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      jobIds.push(id);
    }
    if (jobIds.length === 0) {
      return errorResult("Provide 'job_id' or a non-empty 'job_ids' array.");
    }

    const rawReason =
      typeof args.reason === "string" ? args.reason.trim() : "";
    const reason = rawReason || "Cancelled by orchestrator.";

    const results: Array<{
      job_id: string;
      agent_name: string;
      cancelled: boolean;
      status: string;
    }> = [];
    const matchedJobs: Job[] = [];
    const missing: string[] = [];
    const lines: string[] = [];
    for (const id of jobIds) {
      const job = this.manager.get(id);
      if (!job) {
        missing.push(id);
        continue;
      }
      matchedJobs.push(job);
      const outcome = this.manager.cancelJob(job, reason);
      const name = displayJobTitle(job);
      results.push({
        job_id: id,
        agent_name: name,
        cancelled: outcome.cancelled,
        status: outcome.status,
      });
      lines.push(
        outcome.cancelled
          ? `Cancelled ${name} (${id}).`
          : `${name} (${id}) is already ${outcome.status}.`,
      );
    }
    if (missing.length > 0) {
      lines.push(`Missing job ids: ${missing.join(", ")}`);
    }
    const cancelledCount = results.filter((entry) => entry.cancelled).length;
    const structured: Record<string, unknown> = {
      action: "cancel",
      results,
      agent_names: matchedJobs.map((job) => displayJobTitle(job)),
      target_jobs: matchedJobs.map((job) => summarizeTargetJob(job)),
      cancelled_count: cancelledCount,
    };
    if (missing.length > 0) structured.missing = missing;
    return textResult(lines.join("\n"), structured);
  }

  private resolveLiveJobTranscript(job: Job): CliTranscriptReadResult | null {
    if (!isTerminalStatus(job.status)) return null;
    if (!job.session_id || !job.session_id.trim()) return null;
    try {
      const location = this.locateJobCliTranscript(job);
      if (!location || !location.capabilities.read) return null;
      const read = readCliTranscript(location, {
        env: { ...this.env, ...(this.currentConfig().harnesses[job.harness_id]?.env ?? {}) },
        cwd: job.worktree ?? job.workdir,
      });
      return redactValueSecrets(read, this.configuredSecretValues());
    } catch {
      return null;
    }
  }

  private pluginTranscriptInfo(job: Job): TranscriptInfo {
    return {
      source: "plugin",
      path: null,
      version: null,
      capabilities: getBackendTranscriptCapabilities(job.backend),
      raw_line_count: 0,
      has_trailing_error: false,
      first_trailing_error_line: null,
      rewind_points: [],
    };
  }

  private appGetJob(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);

    const sinceSeq =
      typeof args.since_seq === "number" && Number.isFinite(args.since_seq)
        ? Math.max(0, args.since_seq)
        : 0;
    const beforeSeq =
      typeof args.before_seq === "number" && Number.isFinite(args.before_seq) && args.before_seq > 0
        ? Math.floor(args.before_seq)
        : null;
    const explicitLimit =
      typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
        ? Math.min(300, Math.max(1, Math.floor(args.limit)))
        : null;

    const live = this.resolveLiveJobTranscript(job);
    if (live) {
      const resetEvents =
        (typeof args.known_version === "string" && args.known_version !== live.version) ||
        ((sinceSeq > 0 || beforeSeq !== null) &&
          (typeof args.known_version !== "string" || !args.known_version.trim()));
      const page = paginateEventsForMonitor(live.events, {
        sinceSeq,
        beforeSeq,
        limit: explicitLimit,
        resetEvents,
        isCli: true,
      });
      const detail = job.detail() as unknown as Record<string, unknown>;
      detail.event_count = live.events.length;
      const hasLaterSessionJob =
        Boolean(job.session_id) &&
        [...this.manager.jobs.values()].some(
          (other) =>
            other.job_id !== job.job_id &&
            other.session_id === job.session_id &&
            (other.started_at_ms > job.started_at_ms || other.steered_from_job_id === job.job_id),
        );
      if (
        !hasLaterSessionJob &&
        (live.final_output !== null || !live.has_trailing_error)
      ) {
        detail.final_output = live.final_output;
      }
      if (live.last_activity) detail.last_activity = live.last_activity;
      detail.error = live.has_trailing_error
        ? live.last_error
        : job.status === "error" && !live.has_trailing_error
          ? null
          : job.error;
      const transcript = transcriptInfoFromRead(live);
      const structured: Record<string, unknown> = {
        job: detail,
        events: page.events as unknown as unknown[],
        next_seq: live.events.length,
        total_events: page.total_events,
        earliest_seq: page.earliest_seq,
        latest_seq: page.latest_seq,
        has_more_before: page.has_more_before,
        transcript: transcript as unknown as Record<string, unknown>,
        reset_events: resetEvents,
        ui_locale: this.configStore.getConfig().uiLocale ?? null,
      };
      return textResult(formatJsonText(structured), structured);
    }

    const page = paginateEventsForMonitor(job.events, {
      sinceSeq,
      beforeSeq,
      limit: explicitLimit,
      resetEvents: false,
      isCli: false,
    });
    const transcript = this.pluginTranscriptInfo(job);
    const structured: Record<string, unknown> = {
      job: job.detail() as unknown as Record<string, unknown>,
      events: page.events as unknown as unknown[],
      next_seq: job.lastSeq,
      total_events: page.total_events,
      earliest_seq: page.earliest_seq,
      latest_seq: page.latest_seq,
      has_more_before: page.has_more_before,
      transcript: transcript as unknown as Record<string, unknown>,
      reset_events: false,
      ui_locale: this.configStore.getConfig().uiLocale ?? null,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private resolveSessionOperationContext(args: Record<string, unknown>): {
    sessionId: string;
    backend: string;
    harnessId: string;
    job: Job | undefined;
    env: NodeJS.ProcessEnv;
    workdir: string | null;
  } {
    const config = this.currentConfig();
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    let job = jobId ? this.manager.get(jobId) : undefined;
    if (jobId && !job) throw new Error(`Job not found: ${jobId}`);

    const explicitSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    const sessionId = explicitSessionId || job?.session_id || "";
    if (!sessionId) throw new Error("Provide 'job_id' (with a session) or a non-empty 'session_id'.");

    const harnessArg = typeof args.harness === "string" && args.harness.trim() ? args.harness.trim() : "";
    const backendArg = typeof args.backend === "string" && args.backend.trim() ? args.backend.trim() : "";
    if (!job && explicitSessionId) {
      const candidates = [...this.manager.jobs.values()]
        .filter((candidate) => candidate.session_id === explicitSessionId)
        .sort((a, b) => b.started_at_ms - a.started_at_ms);
      job = candidates.find((candidate) =>
        (!harnessArg || candidate.harness_id === harnessArg) &&
        (!backendArg || candidate.backend === backendArg || candidate.harness_id === backendArg),
      ) ?? candidates[0];
    }

    const sessionRecord = this.manager.sessions.get(sessionId);
    const harnessId = harnessArg || job?.harness_id || sessionRecord?.harness_id || backendArg || sessionRecord?.backend || "";
    const harnessCfg = harnessId ? config.harnesses[harnessId] : undefined;
    const explicitBackendHarnessCfg = backendArg ? config.harnesses[backendArg] : undefined;
    const backend =
      backendArg && !explicitBackendHarnessCfg
        ? backendArg
        : explicitBackendHarnessCfg?.type ||
          harnessCfg?.type ||
          job?.backend ||
          sessionRecord?.backend ||
          "";
    if (!backend) throw new Error("'backend' (or a tracked job_id/session_id with routing) is required.");
    const effectiveHarnessId = harnessCfg ? harnessId : (job?.harness_id || harnessCfg?.id || backend);
    const env = {
      ...this.env,
      ...(harnessCfg?.env ?? {}),
      ...(config.harnesses[effectiveHarnessId]?.env ?? {}),
    };
    const explicitWorkdir = typeof args.workdir === "string" && args.workdir.trim() ? args.workdir.trim() : null;
    return {
      sessionId,
      backend,
      harnessId: effectiveHarnessId,
      job,
      env,
      workdir: explicitWorkdir ?? job?.worktree ?? job?.workdir ?? null,
    };
  }

  private assertSessionNotActive(sessionId: string): void {
    for (const candidate of this.manager.jobs.values()) {
      const active = !isTerminalStatus(candidate.status) || this.manager.isJobActive(candidate.job_id);
      if (
        active &&
        (candidate.session_id === sessionId || candidate.intendedResumeSessionId === sessionId)
      ) {
        throw new Error(
          `Session ${sessionId} is in use by active job ${candidate.job_id} (${candidate.status}); wait for it to finish or cancel it first.`,
        );
      }
    }
  }

  private async appRewindSession(args: Record<string, unknown>): Promise<ToolResult> {
    const ctx = this.resolveSessionOperationContext(args);
    this.assertSessionNotActive(ctx.sessionId);

    const harnessIds = [...new Set([
      ctx.harnessId,
      ctx.backend,
      ctx.job?.harness_id ?? "",
      typeof args.harness === "string" ? args.harness : "",
    ].filter(Boolean))];
    await Promise.all(
      harnessIds.map((id) =>
        this.manager.sessionPool.evict(id, ctx.sessionId).catch(() => undefined),
      ),
    );

    const mode = typeof args.mode === "string" ? args.mode as "before_error" | "to_line" | "to_seq" | "drop_last_turns" : undefined;
    const rewound = rewindCliSession(ctx.backend, ctx.sessionId, {
      env: ctx.env,
      cwd: ctx.workdir,
      workdir: ctx.workdir,
      ...(mode ? { mode } : {}),
      ...(typeof args.to_line === "number" ? { to_line: args.to_line } : {}),
      ...(typeof args.to_seq === "number" ? { to_seq: args.to_seq } : {}),
      ...(typeof args.drop_turns === "number" ? { drop_turns: args.drop_turns } : {}),
      backupDir: path.join(this.configStore.dataDir, "session-backups"),
    });

    for (const candidate of this.manager.jobs.values()) {
      if (candidate.session_id !== ctx.sessionId) continue;
      if (!isTerminalStatus(candidate.status)) continue;
      candidate.error = rewound.has_trailing_error ? rewound.last_error : null;
      if (rewound.final_output !== null || !rewound.has_trailing_error) {
        candidate.final_output = rewound.final_output;
      }
      if (rewound.last_activity) candidate.last_activity = rewound.last_activity;
    }
    this.manager.persistHistorySoon();
    this.manager.flushHistory();

    const structured: Record<string, unknown> = {
      ...rewound,
      job_id: ctx.job?.job_id ?? null,
    };
    return textResult(
      `Rewound ${ctx.backend} session ${ctx.sessionId} from ${rewound.lines_before} to ${rewound.lines_after} lines (backup: ${rewound.backup_path}).`,
      structured,
    );
  }

  private async appDeleteSession(args: Record<string, unknown>): Promise<ToolResult> {
    const jobIdArg = typeof args.job_id === "string" ? args.job_id.trim() : "";
    const explicitSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    let targetJob: Job | undefined;
    if (jobIdArg) {
      targetJob = this.manager.get(jobIdArg);
      if (!targetJob) throw new Error(`Job not found: ${jobIdArg}`);
    }
    if (targetJob && (!isTerminalStatus(targetJob.status) || this.manager.isJobActive(targetJob.job_id))) {
      throw new Error(
        `Refusing to delete session: target is active job ${targetJob.job_id} (${targetJob.status}); wait for it to finish or cancel it first.`,
      );
    }

    const sessionId = explicitSessionId || targetJob?.session_id || "";
    let backend = typeof args.backend === "string" ? args.backend.trim() : "";
    let cliDeleted = false;
    let deletedPaths: string[] = [];
    let warnings: string[] = [];

    if (sessionId) {
      if (!isValidTranscriptSessionId(sessionId)) {
        throw new Error("Invalid or unsafe session_id for native transcript deletion.");
      }
      this.assertSessionNotActive(sessionId);

      let ctx: ReturnType<OrchestratorServer["resolveSessionOperationContext"]> | null = null;
      try {
        ctx = this.resolveSessionOperationContext({ ...args, session_id: sessionId });
      } catch (error) {
        if (args.delete_cli_files !== false) throw error;
      }
      const sessionRecord = this.manager.sessions.get(sessionId);
      if (ctx) {
        backend = ctx.backend || backend;
        const harnessIds = [...new Set([
          ctx.harnessId,
          ctx.backend,
          ctx.job?.harness_id ?? "",
          targetJob?.harness_id ?? "",
          sessionRecord?.harness_id ?? "",
          typeof args.harness === "string" ? args.harness : "",
        ].filter(Boolean))];
        await Promise.all(
          harnessIds.map((id) =>
            this.manager.sessionPool.evict(id, sessionId).catch(() => undefined),
          ),
        );
      }

      // Re-check active status after the async sessionPool.evict yield: a new
      // turn may have started while pool eviction was in flight.
      this.assertSessionNotActive(sessionId);
      if (targetJob) {
        const currentTarget = this.manager.get(targetJob.job_id) ?? targetJob;
        if (!isTerminalStatus(currentTarget.status) || this.manager.isJobActive(currentTarget.job_id)) {
          throw new Error(
            `Refusing to delete session: target is active job ${targetJob.job_id} (${currentTarget.status}); wait for it to finish or cancel it first.`,
          );
        }
      }

      if (args.delete_cli_files !== false) {
        const env = ctx?.env ?? { ...this.env };
        const workdir = ctx?.workdir ?? (typeof args.workdir === "string" && args.workdir.trim() ? args.workdir.trim() : targetJob?.worktree ?? targetJob?.workdir ?? null);
        const deleteBackend = ctx?.backend || backend;
        if (!deleteBackend) throw new Error("'backend' is required to delete native CLI session files.");
        const deleted = deleteCliSession(deleteBackend, sessionId, {
          env,
          cwd: workdir,
          workdir,
        });
        cliDeleted = deleted.cli_deleted;
        deletedPaths = deleted.deleted_paths;
        if (deleted.warnings && deleted.warnings.length > 0) warnings = [...deleted.warnings];
        backend = deleted.backend || backend;
      }
    } else {
      backend = backend || targetJob?.backend || "";
    }

    const targetJobIds: string[] = [];
    if (sessionId) {
      for (const candidate of this.manager.jobs.values()) {
        if (candidate.session_id !== sessionId) continue;
        if (!isTerminalStatus(candidate.status) || this.manager.isJobActive(candidate.job_id)) continue;
        targetJobIds.push(candidate.job_id);
      }
    } else if (targetJob) {
      targetJobIds.push(targetJob.job_id);
    }

    const removedJobIds = this.manager.deleteJobs(targetJobIds);
    const liveDir = this.liveSignals?.dir ?? path.join(this.configStore.dataDir, LIVE_SIGNALS_DIRNAME);
    for (const removedId of removedJobIds) {
      try {
        fs.rmSync(path.join(liveDir, `${removedId}.json`), { force: true });
      } catch {
        // Live signal cleanup is best-effort.
      }
    }
    if (sessionId) this.manager.sessions.delete(sessionId);

    const structured: Record<string, unknown> = {
      ok: true,
      backend,
      session_id: sessionId || null,
      removed_job_ids: removedJobIds,
      cli_deleted: cliDeleted,
      deleted_paths: deletedPaths,
    };
    if (warnings.length > 0) structured.warnings = warnings;
    const summaryLabel = sessionId || targetJob?.job_id || "session";
    return textResult(
      `Deleted session ${summaryLabel}: removed ${removedJobIds.length} tracked job(s), native_cli_deleted=${cliDeleted}.\n${formatJsonText(structured)}`,
      structured,
    );
  }

  private async appForkSession(
    args: Record<string, unknown>,
    isAppTool: boolean,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const ctx = this.resolveSessionOperationContext(args);
    const forked = forkCliSession(ctx.backend, ctx.sessionId, {
      env: ctx.env,
      cwd: ctx.workdir,
      workdir: ctx.workdir,
      ...(typeof args.before_error === "boolean" ? { before_error: args.before_error } : {}),
      ...(typeof args.to_line === "number" ? { to_line: args.to_line } : {}),
      ...(typeof args.to_seq === "number" ? { to_seq: args.to_seq } : {}),
    });

    const newSessionId = forked.new_session_id;
    const config = this.currentConfig();
    const sessionRecord = this.manager.sessions.get(ctx.sessionId);
    const source = ctx.job;
    const backend = (source?.backend ?? (ctx.backend as Backend)) as Backend;
    const harnessId = source?.harness_id || ctx.harnessId || backend;
    const defaultModel = config.models.find((profile) => profile.harness === harnessId)?.model ?? "";
    const model = source?.model || sessionRecord?.model || defaultModel;
    const profileId = source?.profile_id ?? sessionRecord?.profile_id;
    const sandbox = source?.originSandbox ?? sessionRecord?.sandbox ?? undefined;

    this.manager.sessions.set(newSessionId, {
      backend,
      model,
      harness_id: harnessId,
      profile_id: profileId,
      reasoning_effort: source?.reasoning_effort ?? sessionRecord?.reasoning_effort ?? null,
      sandbox,
      role: source?.role ?? sessionRecord?.role ?? null,
      workdir: source?.workdir ?? sessionRecord?.workdir,
      created_at_ms: Date.now(),
      worktree: source?.worktree ?? sessionRecord?.worktree ?? null,
      origin_worktree: source?.originWorktreeFlag ?? sessionRecord?.origin_worktree,
      agent_name: source?.agent_name ?? sessionRecord?.agent_name ?? null,
      conversation_id: source?.conversation_id ?? sessionRecord?.conversation_id ?? null,
      conversation_title: source?.conversation_title ?? sessionRecord?.conversation_title ?? null,
    });

    const label =
      typeof args.label === "string" && args.label.trim()
        ? args.label.trim()
        : source?.label
          ? `${source.label} (Fork)`
          : "Forked session";

    const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : null;
    if (prompt) {
      const resumeArgs: Record<string, unknown> = {
        prompt,
        session_id: newSessionId,
        harness: harnessId,
        label,
      };
      if (model) resumeArgs.model = model;
      if (sandbox) resumeArgs.sandbox = sandbox;
      if (ctx.workdir) resumeArgs.workdir = ctx.workdir;
      if (source?.reasoning_effort) resumeArgs.reasoning_effort = source.reasoning_effort;
      if (source?.conversation_id) resumeArgs.conversation_id = source.conversation_id;
      if (source?.conversation_title) resumeArgs.conversation_title = source.conversation_title;

      const runResult = !isAppTool && args.async === false
        ? await this.resumeJobSync(resumeArgs, inflight)
        : this.startResumeAsync(resumeArgs, inflight);
      const dispatchedJobId = typeof runResult.structuredContent?.job_id === "string"
        ? runResult.structuredContent.job_id
        : this.findLatestJobForSession(newSessionId)?.job_id ?? null;
      const structured: Record<string, unknown> = {
        ...(runResult.structuredContent ?? {}),
        ok: true,
        backend: forked.backend,
        source_session_id: forked.source_session_id,
        new_session_id: newSessionId,
        path: forked.path,
        source_path: forked.source_path,
        lines_copied: forked.lines_copied,
        transcript: forked.transcript,
        job_id: dispatchedJobId,
        forked_job_id: dispatchedJobId,
      };
      return textResult(
        `Forked session ${ctx.sessionId} -> ${newSessionId}${dispatchedJobId ? ` (job ${dispatchedJobId})` : ""}.\n${formatJsonText({ new_session_id: newSessionId, job_id: dispatchedJobId })}`,
        structured,
      );
    }

    const placeholder = this.manager.createJob(
      {
        prompt: label,
        label,
        backend,
        harness_id: harnessId,
        profile_id: profileId,
        model,
        reasoning_effort: source?.reasoning_effort ?? sessionRecord?.reasoning_effort ?? null,
        workdir: source?.workdir ?? ctx.workdir,
        worktree: source?.worktree ?? null,
        originSandbox: sandbox,
        effectiveSandbox: source?.effectiveSandbox ?? sandbox,
        originWorktreeFlag: source?.originWorktreeFlag ?? false,
        intendedResumeSessionId: newSessionId,
        conversation_id: source?.conversation_id ?? sessionRecord?.conversation_id ?? null,
        conversation_title: source?.conversation_title ?? sessionRecord?.conversation_title ?? null,
        role: source?.role ?? sessionRecord?.role ?? null,
        agent_name: source?.agent_name ?? sessionRecord?.agent_name ?? null,
      },
      source ? { protectJobIds: [source.job_id] } : undefined,
    );
    placeholder.steered_from_job_id = source?.job_id ?? null;
    placeholder.setSessionId(newSessionId);
    placeholder.status = "done";
    placeholder.finished_at_ms = Date.now();
    placeholder.resolveDone();
    this.manager.sessions.set(newSessionId, {
      backend,
      model,
      harness_id: harnessId,
      profile_id: profileId,
      reasoning_effort: placeholder.reasoning_effort,
      sandbox,
      role: placeholder.role,
      workdir: placeholder.workdir,
      created_at_ms: placeholder.started_at_ms,
      worktree: placeholder.worktree,
      origin_worktree: placeholder.originWorktreeFlag,
      agent_name: placeholder.agent_name,
      conversation_id: placeholder.conversation_id,
      conversation_title: placeholder.conversation_title,
    });
    this.manager.persistHistorySoon();

    const structured: Record<string, unknown> = {
      ok: true,
      backend: forked.backend,
      source_session_id: forked.source_session_id,
      new_session_id: newSessionId,
      path: forked.path,
      source_path: forked.source_path,
      lines_copied: forked.lines_copied,
      transcript: forked.transcript,
      job_id: placeholder.job_id,
      forked_job_id: placeholder.job_id,
      job: placeholder.summary() as unknown as Record<string, unknown>,
    };
    return textResult(
      `Forked session ${ctx.sessionId} -> ${newSessionId} (${placeholder.job_id}).`,
      structured,
    );
  }

  private appCancelJob(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);

    const outcome = this.manager.cancelJob(job);
    const structured: Record<string, unknown> = {
      job_id: jobId,
      cancelled: outcome.cancelled,
      status: outcome.status,
    };
    const text = outcome.cancelled
      ? `Cancelled job ${jobId}.`
      : `Job ${jobId} is already ${outcome.status}.`;
    return textResult(text, structured);
  }

  private async appBulkDeleteSessions(args: Record<string, unknown>): Promise<ToolResult> {
    const scope =
      typeof args.scope === "string" && args.scope.trim()
        ? args.scope.trim()
        : "all";
    if (!["all", "conversation", "older_than", "job_ids"].includes(scope)) {
      throw new Error(`Invalid scope '${scope}'. Expected one of: all, conversation, older_than, job_ids.`);
    }
    const deleteCliFiles = args.delete_cli_files !== false;
    const allJobs = [...this.manager.jobs.values()];

    // Build set of session_ids that have ANY active job across all manager jobs.
    const activeSessionIds = new Set<string>();
    const activeIntendedSessionIds = new Set<string>();
    for (const job of allJobs) {
      const active = !isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id);
      if (!active) continue;
      if (job.session_id) activeSessionIds.add(job.session_id);
      if (job.intendedResumeSessionId) activeIntendedSessionIds.add(job.intendedResumeSessionId);
    }
    const isJobActiveProtected = (job: Job): boolean =>
      !isTerminalStatus(job.status) ||
      this.manager.isJobActive(job.job_id) ||
      Boolean(job.session_id && activeSessionIds.has(job.session_id)) ||
      Boolean(job.session_id && activeIntendedSessionIds.has(job.session_id));

    // Latest timestamp per session across ALL jobs sharing that session_id.
    const jobTimestampMs = (job: Job): number =>
      (job as Job & { ended_at_ms?: number | null }).ended_at_ms ??
      job.finished_at_ms ??
      job.started_at_ms;
    const sessionLatestMs = new Map<string, number>();
    for (const job of allJobs) {
      if (!job.session_id) continue;
      const ts = jobTimestampMs(job);
      const prev = sessionLatestMs.get(job.session_id);
      if (prev === undefined || ts > prev) sessionLatestMs.set(job.session_id, ts);
    }

    const skippedActive = new Set<string>();
    const candidateTargets: Job[] = [];
    const considerJob = (job: Job): void => {
      if (isJobActiveProtected(job)) {
        skippedActive.add(job.job_id);
        return;
      }
      candidateTargets.push(job);
    };

    if (scope === "all") {
      for (const job of allJobs) considerJob(job);
    } else if (scope === "job_ids") {
      const rawIds = Array.isArray(args.job_ids) ? args.job_ids : [];
      const wanted = new Set(
        rawIds
          .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
          .map((v) => v.trim()),
      );
      for (const job of allJobs) {
        if (wanted.has(job.job_id)) considerJob(job);
      }
    } else if (scope === "older_than") {
      const daysRaw = args.older_than_days;
      const days = typeof daysRaw === "number" && Number.isFinite(daysRaw) && daysRaw >= 1
        ? daysRaw
        : (() => { throw new Error("'older_than_days' (integer >= 1) is required for scope 'older_than'."); })();
      const cutoff = Date.now() - days * 86_400_000;
      for (const job of allJobs) {
        const latest = job.session_id ? (sessionLatestMs.get(job.session_id) ?? 0) : jobTimestampMs(job);
        if (latest <= cutoff) considerJob(job);
      }
    } else if (scope === "conversation") {
      const convIdArg = typeof args.conversation_id === "string" ? args.conversation_id.trim() : "";
      const workdirArg = typeof args.workdir === "string" && args.workdir.trim() ? args.workdir : "";
      const normWd = (wd: string): string => normalizeWorkdirForMatch(wd);
      if (convIdArg) {
        for (const job of allJobs) {
          if ((job.conversation_id?.trim() || "") === convIdArg) considerJob(job);
        }
      } else if (workdirArg) {
        const targetWd = normWd(workdirArg);
        for (const job of allJobs) {
          if (job.conversation_id?.trim()) continue;
          if (job.workdir && normWd(job.workdir) === targetWd) considerJob(job);
        }
      } else if (args.unlinked === true) {
        for (const job of allJobs) {
          if (!job.conversation_id?.trim() && !job.workdir) considerJob(job);
        }
      } else {
        throw new Error("scope 'conversation' requires 'conversation_id', 'workdir', or 'unlinked: true'.");
      }
    }

    // Deduplicate targets by session_id (one terminal representative job_id) + sessionless job_ids.
    const bySession = new Map<string, Job>();
    const sessionlessTargets: Job[] = [];
    for (const job of candidateTargets) {
      if (job.session_id) {
        if (!bySession.has(job.session_id)) bySession.set(job.session_id, job);
      } else {
        sessionlessTargets.push(job);
      }
    }

    let deletedSessions = 0;
    const removedJobIds = new Set<string>();
    let cliDeletedCount = 0;
    const deletedPaths = new Set<string>();
    const failed: Array<{ job_id: string; session_id: string | null; error: string }> = [];
    const warnings: string[] = [];

    const deleteOne = async (job: Job, sessionId: string | null): Promise<void> => {
      try {
        const res = await this.appDeleteSession({
          job_id: job.job_id,
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(job.backend ? { backend: job.backend } : {}),
          ...(job.harness_id ? { harness: job.harness_id } : {}),
          ...(job.workdir ? { workdir: job.workdir } : {}),
          delete_cli_files: deleteCliFiles,
        });
        const sc = (res.structuredContent ?? {}) as Record<string, unknown>;
        if (sessionId) deletedSessions += 1;
        if (sc.cli_deleted === true) cliDeletedCount += 1;
        for (const id of (sc.removed_job_ids as string[] | undefined) ?? []) removedJobIds.add(id);
        for (const p of (sc.deleted_paths as string[] | undefined) ?? []) deletedPaths.add(p);
        for (const w of (sc.warnings as string[] | undefined) ?? []) {
          if (!warnings.includes(w)) warnings.push(w);
        }
      } catch (error) {
        failed.push({
          job_id: job.job_id,
          session_id: sessionId,
          error: errorMessage(error),
        });
      }
    };

    const liveDir = this.liveSignals?.dir ?? path.join(this.configStore.dataDir, LIVE_SIGNALS_DIRNAME);
    for (const [sid, repJob] of bySession) {
      const matchedSet = new Set<string>();
      for (const c of candidateTargets) {
        if (c.session_id === sid) matchedSet.add(c.job_id);
      }
      // Re-evaluate tracked jobs at execution time (earlier deletions may have removed some).
      const trackedJobIds = [...this.manager.jobs.values()]
        .filter((j) => j.session_id === sid)
        .map((j) => j.job_id);
      const allTrackedInScope =
        trackedJobIds.length > 0 && trackedJobIds.every((id) => matchedSet.has(id));

      if (allTrackedInScope) {
        await deleteOne(repJob, sid);
        continue;
      }

      // Mixed-scope session: delete ONLY the matched in-scope terminal job_ids.
      // Preserve out-of-scope jobs, SessionStore entry, and shared native CLI storage.
      const inScopeJobIds = [...matchedSet].filter((id) => {
        const j = this.manager.jobs.get(id);
        return Boolean(j && isTerminalStatus(j.status) && !this.manager.isJobActive(j.job_id));
      });
      if (inScopeJobIds.length === 0) continue;
      try {
        const removed = this.manager.deleteJobs(inScopeJobIds);
        for (const removedId of removed) {
          removedJobIds.add(removedId);
          try {
            fs.rmSync(path.join(liveDir, `${removedId}.json`), { force: true });
          } catch {
            // Live signal cleanup is best-effort.
          }
        }
      } catch (error) {
        for (const jobId of inScopeJobIds) {
          failed.push({ job_id: jobId, session_id: sid, error: errorMessage(error) });
        }
      }
    }
    for (const job of sessionlessTargets) {
      // Skip if a previous appDeleteSession already removed this sessionless job.
      if (!this.manager.jobs.has(job.job_id)) {
        removedJobIds.add(job.job_id);
        continue;
      }
      await deleteOne(job, null);
    }

    const structured: Record<string, unknown> = {
      ok: true,
      scope,
      delete_cli_files: deleteCliFiles,
      deleted_sessions: deletedSessions,
      removed_job_ids: [...removedJobIds],
      cli_deleted_count: cliDeletedCount,
      deleted_paths: [...deletedPaths],
      skipped_active_job_ids: [...skippedActive],
      failed,
      warnings,
    };
    return textResult(
      `Bulk delete (${scope}): deleted ${deletedSessions} session(s), removed ${removedJobIds.size} job(s), skipped ${skippedActive.size} active job(s), failed ${failed.length}.\n${formatJsonText(structured)}`,
      structured,
    );
  }

  private appClearFinished(): ToolResult {
    const removed = this.manager.clearFinished();
    const structured: Record<string, unknown> = { removed };
    return textResult(`Cleared ${removed} finished job(s).`, structured);
  }

  private openMonitor(): ToolResult {
    const jobs = this.manager.listSummaries();
    const structured: Record<string, unknown> = {
      jobs: jobs as unknown as unknown[],
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appListJobs(): ToolResult {
    const jobs = this.manager.listSummaries();
    const structured: Record<string, unknown> = {
      jobs: jobs as unknown as unknown[],
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appUsageAnalytics(args: Record<string, unknown>): ToolResult {
    const range =
      typeof args.range === "string" && args.range.trim()
        ? args.range.trim()
        : "all";
    const conversationId =
      typeof args.conversation_id === "string" &&
      args.conversation_id.trim()
        ? args.conversation_id.trim()
        : undefined;
    const analytics = computeUsageAnalytics(
      [...this.manager.jobs.values()],
      {
        range,
        conversation_id: conversationId,
        now_ms: this.manager.nowMs(),
      },
    ) as unknown as Record<string, unknown>;
    return textResult(formatJsonText(analytics), analytics);
  }

  private appSelectJob(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) {
      return errorResult("'job_id' is required.");
    }
    this.focusJobId = jobId;
    this.focusSeq += 1;
    const structured: Record<string, unknown> = {
      ok: true,
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private workerListHarnesses(): ToolResult {
    const config = this.currentConfig();
    const enabledHarnessIds = new Set(
      Object.values(config.harnesses)
        .filter((harness) => harness.enabled)
        .map((harness) => harness.id),
    );
    const harnesses = Object.values(config.harnesses)
      .filter((harness) => harness.enabled)
      .map((harness) => ({
        id: harness.id,
        type: harness.type,
        displayName: harness.displayName,
        enabled: harness.enabled,
      }));
    const models = config.models
      .filter((profile) => enabledHarnessIds.has(profile.harness))
      .map((profile) => ({
        id: profile.id,
        label: profile.label,
        harness: profile.harness,
        model: profile.model,
        aliases: profile.aliases ?? [],
        role: profile.role,
        supportedEfforts: profile.supportedEfforts ?? [],
        allowedEfforts: getEffectiveModelEfforts(profile),
        defaultEffort: getModelDefaultEffort(profile) ?? null,
        userGatedEfforts: getModelUserGatedEfforts(profile),
        ...(profile.roleEfforts && {
          roleEfforts: Object.fromEntries(
            (["execution", "advisor"] as const)
              .filter((role) => profile.roleEfforts?.[role])
              .map((role) => [role, {
                allowedEfforts: getEffectiveModelEfforts(profile, role),
                defaultEffort: getModelDefaultEffort(profile, role) ?? null,
                userGatedEfforts: getModelUserGatedEfforts(profile, role),
              }]),
          ),
        }),
      }));
    const activeFallback = (profileId?: string): string | null => {
      const id = profileId?.trim();
      if (!id) return null;
      const profile = config.models.find((entry) => entry.id === id);
      if (!profile || !enabledHarnessIds.has(profile.harness)) return null;
      return id;
    };
    const structured: Record<string, unknown> = {
      harnesses,
      models,
      defaultExecutionProfile: activeDefaultProfile(config, "execution")?.id ?? null,
      defaultAdvisorProfile: activeDefaultProfile(config, "advisor")?.id ?? null,
      defaultSandbox: config.defaultSandbox ?? "workspace-write",
      fallbackExecutionProfile: activeFallback(config.fallbackExecutionProfile),
      fallbackAdvisorProfile: activeFallback(config.fallbackAdvisorProfile),
      policy: config.policy,
      maxWorkers: config.maxWorkers,
      ...(this.resolveWaitScriptPath()
        ? { wait_script: this.resolveWaitScriptPath() }
        : {}),
      ...(this.liveSignals ? { live_dir: this.liveSignals.dir } : {}),
    };
    return textResult(formatJsonText(structured), structured);
  }

  private maskConfigForResponse(config: UserConfig): UserConfig {
    const masked = maskConfigEnvSecrets(config);
    const secrets = this.collectActiveSecrets();
    if (secrets.length === 0) return masked;
    for (const harness of Object.values(masked.harnesses)) {
      if (!Array.isArray(harness.extraArgs)) continue;
      harness.extraArgs = harness.extraArgs.map((arg, index) =>
        typeof arg === "string" &&
        secrets.some((secret) => secret.length > 0 && arg.includes(secret))
          ? `${MASKED_ENV_VALUE}#${index}`
          : arg,
      );
    }
    return masked;
  }

  private appGetConfig(args: Record<string, unknown> = {}): ToolResult {
    const config = this.maskConfigForResponse(this.currentConfig());
    // Only prewarm probe/discovery caches when explicitly requested by the UI
    // (avoid spawning stray background CLI processes in unit tests).
    if (args.prewarm === true) {
      this.prewarmSettingsCaches();
    }
    const structured: Record<string, unknown> = {
      config,
      config_path: this.configStore.configPath,
      data_dir: this.configStore.dataDir,
      config_error: this.configStore.getLastError(),
      revision: this.configStore.getRevision(),
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appSaveConfig(args: Record<string, unknown>): ToolResult {
    this.collectActiveSecrets();
    const currentRevision = this.configStore.getRevision();
    const expectedRevision =
      typeof args.expected_revision === "string"
        ? args.expected_revision.trim()
        : "";
    if (
      expectedRevision &&
      args.force !== true &&
      expectedRevision !== currentRevision
    ) {
      return errorResult(
        `Config changed since it was loaded (expected revision ${expectedRevision}, current ${currentRevision}). Reload Settings before saving or retry to overwrite.`,
      );
    }
    const existing = this.configStore.getConfig();
    const restored = restoreMaskedEnvSecrets(args.config, existing);
    const config = this.configStore.save(restored);
    this.collectActiveSecrets();
    this.pinnedMaxWorkers = false;
    this.syncSemaphore(config.maxWorkers);
    this.probeCache = null;
    this.discoveryCache = null;
    const structured: Record<string, unknown> = {
      ok: true,
      config: this.maskConfigForResponse(config),
      config_path: this.configStore.configPath,
      revision: this.configStore.getRevision(),
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appResetConfig(): ToolResult {
    this.collectActiveSecrets();
    const { config, backupPath } = this.configStore.reset();
    this.collectActiveSecrets();
    this.pinnedMaxWorkers = false;
    this.syncSemaphore(config.maxWorkers);
    this.probeCache = null;
    this.discoveryCache = null;
    const structured: Record<string, unknown> = {
      ok: true,
      config: this.maskConfigForResponse(config),
      config_path: this.configStore.configPath,
      revision: this.configStore.getRevision(),
      ...(backupPath ? { backup_path: backupPath } : {}),
    };
    return textResult(formatJsonText(structured), structured);
  }

  private static readonly SETTINGS_CACHE_TTL_MS = 10 * 60 * 1000;
  private probeCache:
    | { key: string; at: number; promise: Promise<unknown[]> }
    | null = null;
  private discoveryCache:
    | { key: string; at: number; promise: Promise<ModelDiscoveryResult> }
    | null = null;

  private prewarmSettingsCaches(): void {
    void this.cachedProbes(false, false).catch(() => undefined);
    void this.cachedDiscovery(false, false).catch(() => undefined);
  }

  private settingsPathFingerprint(): string {
    return JSON.stringify({
      PATH: this.env.PATH ?? "",
      Path: this.env.Path ?? "",
      path: this.env.path ?? "",
    });
  }

  private cachedProbes(
    force: boolean,
    includeDisabled = false,
  ): Promise<unknown[]> {
    const config = this.currentConfig();
    const enabledIds = Object.values(config.harnesses)
      .filter((harness) => harness.enabled)
      .map((harness) => harness.id);
    const scopedHarnesses = includeDisabled
      ? config.harnesses
      : Object.fromEntries(
          enabledIds.map((id) => [id, config.harnesses[id]]),
        );
    const key = JSON.stringify({
      harnesses: scopedHarnesses,
      includeDisabled,
      path: this.settingsPathFingerprint(),
    });
    const now = Date.now();
    const hit = this.probeCache;
    if (
      !force &&
      hit &&
      hit.key === key &&
      now - hit.at < OrchestratorServer.SETTINGS_CACHE_TTL_MS
    ) {
      return hit.promise;
    }
    const promise = (
      !includeDisabled && enabledIds.length === 0
        ? Promise.resolve([])
        : probeHarnesses(
            config,
            includeDisabled
              ? { env: this.env }
              : { harnessIds: enabledIds, env: this.env },
          ).then((p) => p as unknown as unknown[])
    );
    const entry = { key, at: now, promise };
    this.probeCache = entry;
    promise.catch(() => {
      if (this.probeCache === entry) this.probeCache = null;
    });
    return promise;
  }

  private cachedDiscovery(
    force: boolean,
    includeDisabled = false,
  ): Promise<ModelDiscoveryResult> {
    const config = this.configStore.getConfig();
    const enabledIds = Object.values(config.harnesses)
      .filter((harness) => harness.enabled)
      .map((harness) => harness.id);
    const scopedHarnesses = includeDisabled
      ? config.harnesses
      : Object.fromEntries(
          enabledIds.map((id) => [id, config.harnesses[id]]),
        );
    const key = JSON.stringify({
      h: scopedHarnesses,
      m: config.models,
      includeDisabled,
      path: this.settingsPathFingerprint(),
    });
    const now = Date.now();
    const hit = this.discoveryCache;
    if (
      !force &&
      hit &&
      hit.key === key &&
      now - hit.at < OrchestratorServer.SETTINGS_CACHE_TTL_MS
    ) {
      return hit.promise;
    }
    const promise =
      !includeDisabled && enabledIds.length === 0
        ? Promise.resolve({ models: [], harnesses: [] })
        : discoverModels(
            config,
            includeDisabled
              ? { env: this.env }
              : { harnessIds: enabledIds, env: this.env },
          );
    const entry = { key, at: now, promise };
    this.discoveryCache = entry;
    promise.catch(() => {
      if (this.discoveryCache === entry) this.discoveryCache = null;
    });
    return promise;
  }

  private async appProbeHarnesses(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const config = this.currentConfig();
    const rawHarnessIds = Array.isArray(args.harness_ids)
      ? (args.harness_ids as string[])
      : undefined;
    const harnessIds =
      rawHarnessIds && rawHarnessIds.length > 0 ? rawHarnessIds : undefined;
    const includeDisabled = args.include_disabled === true;
    const probes = harnessIds
      ? await probeHarnesses(config, { harnessIds, env: this.env })
      : await this.cachedProbes(args.force === true, includeDisabled);
    const structured: Record<string, unknown> = {
      probes: probes as unknown as unknown[],
    };
    return textResult(formatJsonText(structured), structured);
  }

  private async appDiscoverModels(
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const config = this.currentConfig();
    if (isPlainObject(args.draft_harnesses)) {
      // Ephemeral merge for UI preview before Save: never mutates configStore.
      const storedConfig = this.configStore.getConfig();
      let ephemeral = cloneUserConfig(config);
      for (const [key, draftValue] of Object.entries(args.draft_harnesses)) {
        if (!isPlainObject(draftValue)) continue;
        try {
          const restored = restoreMaskedEnvSecrets(
            { harnesses: { [key]: draftValue } },
            storedConfig,
          ) as { harnesses: Record<string, unknown> };
          ephemeral = validateUserConfig({
            ...ephemeral,
            harnesses: { ...ephemeral.harnesses, [key]: restored.harnesses[key] },
          });
        } catch {
          // Skip invalid draft entries; keep other valid drafts and saved config.
        }
      }
      const rawDraftIds = Array.isArray(args.harness_ids)
        ? (args.harness_ids as string[])
        : undefined;
      const requestedDraftIds =
        rawDraftIds && rawDraftIds.length > 0 ? rawDraftIds : undefined;
      const includeDisabledDrafts = args.include_disabled === true;
      const scopedDraftIds =
        requestedDraftIds ??
        Object.values(ephemeral.harnesses)
          .filter((harness) => includeDisabledDrafts || harness.enabled)
          .map((harness) => harness.id);
      const draftResult =
        scopedDraftIds.length === 0
          ? { models: [], harnesses: [] }
          : await discoverModels(ephemeral, {
              harnessIds: scopedDraftIds,
              env: this.env,
            });
      return textResult(
        formatJsonText(draftResult),
        draftResult as unknown as Record<string, unknown>,
      );
    }
    const rawHarnessIds = Array.isArray(args.harness_ids)
      ? (args.harness_ids as string[])
      : undefined;
    const harnessIds =
      rawHarnessIds && rawHarnessIds.length > 0 ? rawHarnessIds : undefined;
    const includeDisabled = args.include_disabled === true;
    const enabledIds = Object.values(config.harnesses)
      .filter((harness) => harness.enabled)
      .map((harness) => harness.id);
    const matchesEnabledSet =
      harnessIds !== undefined &&
      harnessIds.length === enabledIds.length &&
      new Set(harnessIds).size === harnessIds.length &&
      harnessIds.every((id) => enabledIds.includes(id));
    const result = harnessIds
      ? matchesEnabledSet && args.force !== true
        ? await this.cachedDiscovery(false, false)
        : await discoverModels(config, {
            harnessIds,
            env: this.env,
          })
      : await this.cachedDiscovery(args.force === true, includeDisabled);
    return textResult(
      formatJsonText(result),
      result as unknown as Record<string, unknown>,
    );
  }

  private resolveVerifiedWorktreeMain(
    job: Job,
    worktreePath: string,
  ): { mainWorktree: string | null; error: string | null } {
    const rawMain = findMainWorktree(worktreePath);
    if (!rawMain) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: cannot resolve main worktree for ${worktreePath}.`,
      };
    }
    const mainWorktree = path.resolve(rawMain);
    if (!fs.existsSync(mainWorktree)) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: main worktree does not exist (${mainWorktree}).`,
      };
    }
    if (
      normalizeContainmentPath(mainWorktree) ===
      normalizeContainmentPath(worktreePath)
    ) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: main worktree equals tracked worktree (${worktreePath}).`,
      };
    }
    if (job.workdir && fs.existsSync(job.workdir)) {
      const top = runGit([
        "-C",
        job.workdir,
        "rev-parse",
        "--show-toplevel",
      ]);
      if (top.error || top.status !== 0) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: cannot resolve main repository for job workdir ${job.workdir}.`,
        };
      }
      const rawExpected = top.stdout.trim();
      if (!rawExpected) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: empty repository root for job workdir ${job.workdir}.`,
        };
      }
      const expectedMain = path.resolve(job.workdir, rawExpected);
      const expectedReal = realpathNormalized(expectedMain);
      const actualReal = realpathNormalized(mainWorktree);
      if (!expectedReal || !actualReal || expectedReal !== actualReal) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: worktree ${worktreePath} belongs to ${mainWorktree}, which does not match expected repository ${expectedMain}.`,
        };
      }
    }
    if (!verifyWorktreeGitPointer(worktreePath, mainWorktree)) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: invalid .git pointer in worktree ${worktreePath}.`,
      };
    }
    return { mainWorktree, error: null };
  }

  private appWorktreeAction(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const action = args.action;
    if (action !== "diff" && action !== "apply" && action !== "remove") {
      return errorResult("'action' must be 'diff', 'apply', or 'remove'.");
    }
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    if (!job.worktree) {
      return errorResult(`Job ${jobId} has no tracked worktree.`);
    }
    const root = getWorktreeRoot();
    const worktreePath = resolveContainedWorktreePath(job.worktree, root);
    if (!worktreePath) {
      return errorResult(
        `Refusing worktree action: path is outside or cannot be resolved within ${root} (${job.worktree}).`,
      );
    }
    if (!fs.existsSync(worktreePath)) {
      return errorResult(`Tracked worktree no longer exists: ${worktreePath}`);
    }

    let verifiedMainWorktree: string | null = null;
    if (action === "apply" || action === "diff") {
      const verified = this.resolveVerifiedWorktreeMain(job, worktreePath);
      if (verified.error || !verified.mainWorktree) {
        return errorResult(
          verified.error ??
            `Refusing worktree action: cannot resolve main worktree for ${worktreePath}.`,
        );
      }
      verifiedMainWorktree = verified.mainWorktree;
    }

    if (action === "apply") {
      return this.applyWorktreeAction(job, jobId, worktreePath);
    }

    if (action === "remove") {
      const activeUsingWorktree = this.findActiveJobsUsingWorktree(worktreePath);
      if (activeUsingWorktree.length > 0) {
        const ids = activeUsingWorktree.map((entry) => entry.job_id).join(", ");
        return errorResult(
          `Cannot remove worktree while job(s) are still active or settling: ${ids}.`,
        );
      }
    }

    if (action === "diff") {
      const mainWorktree =
        verifiedMainWorktree ??
        findMainWorktree(worktreePath) ??
        worktreePath;
      const diffBase = resolveWorktreeDiffBase(worktreePath, mainWorktree);
      const status = runGit(["-C", worktreePath, "status", "--short"]);
      const diffStat = runGit([
        "-C",
        worktreePath,
        "diff",
        "--no-ext-diff",
        "--stat",
        diffBase,
      ]);
      const diff = runGit([
        "-C",
        worktreePath,
        "diff",
        "--no-ext-diff",
        diffBase,
      ]);
      for (const result of [status, diffStat, diff]) {
        if (result.error) {
          return errorResult(`Failed to inspect worktree: ${result.error}`);
        }
        if (result.status !== 0) {
          return errorResult(
            `git failed in worktree: ${result.stderr.trim() || `exit ${result.status}`}`,
          );
        }
      }
      const fullDiff = diff.stdout;
      const truncated = fullDiff.length > WORKTREE_DIFF_LIMIT;
      const clipped = fullDiff.slice(0, WORKTREE_DIFF_LIMIT);
      const structured: Record<string, unknown> = {
        job_id: jobId,
        action: "diff",
        worktree: worktreePath,
        status: status.stdout,
        diff_stat: diffStat.stdout,
        diff: clipped,
        truncated,
      };
      return textResult(formatJsonText(structured), structured);
    }

    const mainWorktree = findMainWorktree(worktreePath) ?? worktreePath;
    let removed = runGit([
      "-C",
      mainWorktree,
      "worktree",
      "remove",
      "--force",
      worktreePath,
    ]);
    if (removed.status !== 0 && mainWorktree !== worktreePath) {
      removed = runGit([
        "-C",
        worktreePath,
        "worktree",
        "remove",
        "--force",
        worktreePath,
      ]);
    }
    if (removed.error) {
      return errorResult(`Failed to remove worktree: ${removed.error}`);
    }
    if (removed.status !== 0) {
      return errorResult(
        `git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.status}`}`,
      );
    }
    job.worktree = null;
    job.addEvent("status", "Worktree removed", `Removed worktree ${worktreePath}`);
    job.updateActivity("Worktree removed");
    this.manager.persistHistorySoon();
    const structured: Record<string, unknown> = {
      job_id: jobId,
      action: "remove",
      worktree: worktreePath,
      removed: true,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private applyWorktreeAction(
    job: Job,
    jobId: string,
    worktreePath: string,
  ): ToolResult {
    if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
      return errorResult(
        "Cannot apply worktree while job is still running; wait or cancel first.",
      );
    }
    const activeUsingWorktree = this.findActiveJobsUsingWorktree(worktreePath);
    if (activeUsingWorktree.length > 0) {
      const ids = activeUsingWorktree.map((entry) => entry.job_id).join(", ");
      return errorResult(
        `Cannot apply worktree while another job sharing it is still active: ${ids}.`,
      );
    }

    const rawMain = findMainWorktree(worktreePath);
    if (!rawMain) {
      return errorResult(
        `Refusing worktree apply: cannot resolve main worktree for ${worktreePath}.`,
      );
    }
    const mainWorktree = path.resolve(rawMain);
    if (!fs.existsSync(mainWorktree)) {
      return errorResult(
        `Refusing worktree apply: main worktree does not exist (${mainWorktree}).`,
      );
    }
    if (
      normalizeContainmentPath(mainWorktree) ===
      normalizeContainmentPath(worktreePath)
    ) {
      return errorResult(
        `Refusing worktree apply: main worktree equals tracked worktree (${worktreePath}).`,
      );
    }
    if (!verifyWorktreeGitPointer(worktreePath, mainWorktree)) {
      return errorResult(
        `Refusing worktree apply: invalid .git pointer in worktree ${worktreePath}.`,
      );
    }

    const diffBase = resolveWorktreeDiffBase(worktreePath, mainWorktree);

    const trackedDiff = runGitBuffer([
      "-C",
      worktreePath,
      "diff",
      "--no-ext-diff",
      "--binary",
      diffBase,
    ]);
    if (trackedDiff.error) {
      return errorResult(
        `Failed to inspect worktree diff: ${trackedDiff.error}`,
      );
    }
    if (trackedDiff.status !== 0) {
      return errorResult(
        `git diff failed in worktree: ${trackedDiff.stderr.trim() || `exit ${trackedDiff.status}`}`,
      );
    }
    const trackedPatch = trackedDiff.stdout;
    const diffNameArgs = [
      "-C",
      worktreePath,
      "diff",
      "--no-ext-diff",
      "--name-only",
      diffBase,
    ];

    const untrackedResult = runGitBuffer([
      "-C",
      worktreePath,
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    if (untrackedResult.error) {
      return errorResult(
        `Failed to inspect worktree untracked files: ${untrackedResult.error}`,
      );
    }
    if (untrackedResult.status !== 0) {
      return errorResult(
        `git ls-files failed in worktree: ${untrackedResult.stderr.trim() || `exit ${untrackedResult.status}`}`,
      );
    }
    const untracked = untrackedResult.stdout
      .toString("utf8")
      .split("\0")
      .filter((entry) => entry.length > 0);

    if (trackedPatch.length === 0 && untracked.length === 0) {
      const structured: Record<string, unknown> = {
        ok: true,
        applied: false,
        action: "apply",
        job_id: jobId,
        target: mainWorktree,
        files_changed: [],
        untracked_copied: [],
        message: "Worktree has no changes to apply.",
      };
      return textResult(formatJsonText(structured), structured);
    }

    let tempDir: string | null = null;
    try {
      const conflicts: string[] = [];
      let patchFile: string | null = null;
      if (trackedPatch.length > 0) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "harnesses-apply-"));
        patchFile = path.join(tempDir, "tracked.patch");
        const fd = fs.openSync(patchFile, "wx", 0o600);
        try {
          fs.writeFileSync(fd, trackedPatch);
        } finally {
          fs.closeSync(fd);
        }
        try {
          fs.chmodSync(patchFile, 0o600);
        } catch {
          // Best-effort on platforms without POSIX permission bits.
        }
        const check = spawnSync(
          "git",
          [
            ...SAFE_GIT_CONFIG_ARGS,
            "-C",
            mainWorktree,
            "apply",
            "--check",
            patchFile,
          ],
          {
            encoding: "utf8",
            timeout: 15000,
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024,
          },
        );
        if (check.error) {
          conflicts.push(
            `Tracked changes conflict with workspace: ${check.error.message}`,
          );
        } else if (check.status !== 0) {
          const detail =
            (check.stderr || "").trim() ||
            (check.stdout || "").trim() ||
            `git apply --check exited with code ${check.status}`;
          conflicts.push(
            `Tracked changes conflict with workspace: ${detail}`,
          );
        }
      }

      let realMain: string;
      let realWorktree: string;
      try {
        realMain = fs.realpathSync(mainWorktree);
        realWorktree = fs.realpathSync(worktreePath);
      } catch (error) {
        return errorResult(
          `Failed to resolve worktree paths: ${errorMessage(error)}`,
        );
      }

      const validatedUntracked: Array<{
        rel: string;
        src: string;
        dest: string;
        needsCopy: boolean;
      }> = [];

      for (const rel of untracked) {
        if (path.isAbsolute(rel)) {
          conflicts.push(`Untracked file path is unsafe: ${rel}`);
          continue;
        }
        const segments = rel.split(/[\\/]+/);
        if (segments.some((segment) => segment === "..")) {
          conflicts.push(`Untracked file path is unsafe: ${rel}`);
          continue;
        }
        const src = path.resolve(worktreePath, rel);
        if (!isContainedPath(worktreePath, src, false)) {
          conflicts.push(`Untracked file path escapes worktree: ${rel}`);
          continue;
        }
        let srcStat: fs.Stats;
        try {
          srcStat = fs.lstatSync(src);
        } catch {
          conflicts.push(`Untracked file cannot be read: ${rel}`);
          continue;
        }
        if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
          conflicts.push(`Untracked file is not a regular file: ${rel}`);
          continue;
        }
        let realSrc: string;
        try {
          realSrc = fs.realpathSync(src);
        } catch {
          conflicts.push(`Untracked file cannot be resolved: ${rel}`);
          continue;
        }
        if (!isContainedPath(realWorktree, realSrc, false)) {
          conflicts.push(`Untracked file escapes worktree via symlink: ${rel}`);
          continue;
        }

        const dest = path.resolve(mainWorktree, rel);
        if (!isContainedPath(mainWorktree, dest, false)) {
          conflicts.push(`Untracked file path escapes workspace: ${rel}`);
          continue;
        }
        let ancestor = dest;
        while (!fs.existsSync(ancestor)) {
          const parent = path.dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
        }
        let realAncestor: string;
        try {
          realAncestor = fs.realpathSync(ancestor);
        } catch {
          conflicts.push(`Untracked file ancestor cannot be resolved: ${rel}`);
          continue;
        }
        if (!isContainedPath(realMain, realAncestor, true)) {
          conflicts.push(`Untracked file path escapes workspace: ${rel}`);
          continue;
        }

        let needsCopy = true;
        if (fs.existsSync(dest)) {
          let destStat: fs.Stats;
          try {
            destStat = fs.lstatSync(dest);
          } catch {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`,
            );
            continue;
          }
          if (!destStat.isFile() || destStat.isSymbolicLink()) {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`,
            );
            continue;
          }
          let realDest: string;
          try {
            realDest = fs.realpathSync(dest);
          } catch {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`,
            );
            continue;
          }
          if (!isContainedPath(realMain, realDest, false)) {
            conflicts.push(`Untracked file path escapes workspace: ${rel}`);
            continue;
          }
          let identical = false;
          try {
            identical = fs
              .readFileSync(src)
              .equals(fs.readFileSync(dest));
          } catch {
            identical = false;
          }
          if (!identical) {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`,
            );
            continue;
          }
          needsCopy = false;
        }
        validatedUntracked.push({ rel, src, dest, needsCopy });
      }

      if (conflicts.length > 0) {
        return errorResult(
          `Cannot apply worktree cleanly:\n- ${conflicts.join("\n- ")}`,
        );
      }

      if (trackedPatch.length > 0 && patchFile) {
        const applied = spawnSync(
          "git",
          [...SAFE_GIT_CONFIG_ARGS, "-C", mainWorktree, "apply", patchFile],
          {
            encoding: "utf8",
            timeout: 15000,
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024,
          },
        );
        if (applied.error) {
          return errorResult(
            `Failed to apply tracked changes: ${applied.error.message}`,
          );
        }
        if (applied.status !== 0) {
          return errorResult(
            `Failed to apply tracked changes: ${(applied.stderr || applied.stdout || "").trim() || `git apply exited with code ${applied.status}`}`,
          );
        }
      }

      const untrackedCopied: string[] = [];
      for (const entry of validatedUntracked) {
        if (!entry.needsCopy) continue;
        fs.mkdirSync(path.dirname(entry.dest), { recursive: true });
        fs.copyFileSync(entry.src, entry.dest);
        untrackedCopied.push(entry.rel);
      }

      const names = runGit(diffNameArgs);
      const filesChanged =
        names.error || names.status !== 0
          ? []
          : names.stdout
              .split(/\r?\n/)
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0);

      job.addEvent(
        "status",
        "Worktree applied",
        `Applied changes cleanly to ${mainWorktree}.`,
      );
      job.updateActivity("Worktree applied");
      this.manager.persistHistorySoon();

      const structured: Record<string, unknown> = {
        ok: true,
        applied: true,
        action: "apply",
        job_id: jobId,
        worktree: worktreePath,
        target: mainWorktree,
        files_changed: filesChanged,
        untracked_copied: untrackedCopied,
      };
      return textResult(formatJsonText(structured), structured);
    } finally {
      if (tempDir) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup failures
        }
      }
    }
  }

  private redactToolResult(result: ToolResult): ToolResult {
    const secrets = this.collectActiveSecrets();
    return redactValueSecrets(result, secrets);
  }

  async callTool(
    name: string,
    rawArgs: unknown,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const definition = getToolDefinition(name);
    if (!definition) {
      throw new RpcError(-32602, `Unknown tool: ${name}`);
    }
    if (
      this.initialized &&
      !this.clientSupportsUi &&
      isAppOnlyTool(definition)
    ) {
      return this.redactToolResult(
        errorResult(`Tool '${name}' is restricted to MCP App UI hosts.`),
      );
    }

    if (
      (name === "SteerTask" || name === "app_steer_job") &&
      rawArgs &&
      typeof rawArgs === "object" &&
      !Array.isArray(rawArgs)
    ) {
      const rawArgsRecord = rawArgs as Record<string, unknown>;
      const rawMode =
        typeof rawArgsRecord.mode === "string"
          ? rawArgsRecord.mode
          : "followup";
      if (
        rawMode === "followup" ||
        rawMode === "steer" ||
        rawMode === "interrupt"
      ) {
        const rawPrompt = rawArgsRecord.prompt;
        if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
          return this.redactToolResult(errorResult("'prompt' is required."));
        }
      }
    }

    let args: Record<string, unknown>;
    try {
      args = validateToolArguments(name, rawArgs);
    } catch (error) {
      return this.redactToolResult(errorResult(errorMessage(error)));
    }

    try {
      this.currentConfig();
      let result: ToolResult;
      switch (name) {
        case "RunTask":
          result = await this.runJobSync(args, inflight);
          break;
        case "StartBatch":
          result = this.startBatchAsync(args, inflight);
          break;
        case "StartTask":
          result = this.startJobAsync(args, inflight);
          break;
        case "CheckTasks":
          result = this.jobStatus(args);
          break;
        case "WaitTasks":
          result = await this.waitForJobs(
            args,
            inflight?.controller.signal,
          );
          break;
        case "CancelTask":
          result = this.cancelJobs(args);
          break;
        case "ResumeTask":
          result =
            args.async === true
              ? this.startResumeAsync(args, inflight)
              : await this.resumeJobSync(args, inflight);
          break;
        case "SteerTask":
        case "app_steer_job":
          result = await this.steerJob(args);
          break;
        case "ListHarnesses":
          result = this.workerListHarnesses();
          break;
        case "OpenMonitor":
          result = this.openMonitor();
          break;
        case "app_list_jobs":
          result = this.appListJobs();
          break;
        case "app_usage_analytics":
          result = this.appUsageAnalytics(args);
          break;
        case "app_get_job":
          result = this.appGetJob(args);
          break;
        case "RewindSession":
        case "app_rewind_session":
          result = await this.appRewindSession(args);
          break;
        case "DeleteSession":
        case "app_delete_session":
          result = await this.appDeleteSession(args);
          break;
        case "app_bulk_delete_sessions":
          result = await this.appBulkDeleteSessions(args);
          break;
        case "ForkSession":
        case "app_fork_session":
          result = await this.appForkSession(
            args,
            name === "app_fork_session",
            inflight,
          );
          break;
        case "app_cancel_job":
          result = this.appCancelJob(args);
          break;
        case "app_clear_finished":
          result = this.appClearFinished();
          break;
        case "app_get_config":
          result = this.appGetConfig(args);
          break;
        case "app_save_config":
          result = this.appSaveConfig(args);
          break;
        case "app_reset_config":
          result = this.appResetConfig();
          break;
        case "app_probe_harnesses":
          result = await this.appProbeHarnesses(args);
          break;
        case "app_discover_models":
          result = await this.appDiscoverModels(args);
          break;
        case "app_worktree_action":
          result = this.appWorktreeAction(args);
          break;
        case "app_select_job":
          result = this.appSelectJob(args);
          break;
        default:
          throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
      return this.redactToolResult(result);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      return this.redactToolResult(errorResult(errorMessage(error)));
    }
  }
}

export interface AttachStdioOptions {
  onEnd?: () => void;
}

/**
 * Attach a JSON-RPC 2.0 newline-delimited stdio loop to a server instance.
 */
export function attachStdio(
  server: OrchestratorServer,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: AttachStdioOptions = {},
): void {
  let buffer = "";
  let atStart = true;
  let writeChain: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<void>>();

  const enqueueWrite = (payload: string): void => {
    writeChain = writeChain
      .then(
        () =>
          new Promise<void>((resolve) => {
            try {
              output.write(payload, () => resolve());
            } catch {
              resolve();
            }
          }),
      )
      .catch(() => {
        // Ignore broken pipe errors.
      });
  };

  const send = (
    response: JsonRpcResponse | JsonRpcResponse[] | null,
  ): void => {
    if (response === null) return;
    try {
      enqueueWrite(`${JSON.stringify(response)}\n`);
    } catch {
      // Ignore serialization/write failures.
    }
  };

  server.setNotificationSink((notification) => {
    try {
      enqueueWrite(`${JSON.stringify(notification)}\n`);
    } catch {
      // Ignore serialization/write failures for notifications.
    }
  });

  const processParsed = (parsed: unknown): void => {
    let promise: Promise<void>;
    promise = server
      .handleMessage(parsed)
      .then((response) => {
        send(response);
      })
      .catch((error) => {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: errorMessage(error) },
        });
      })
      .finally(() => {
        inflight.delete(promise);
      });
    inflight.add(promise);
  };

  const processLine = (rawLine: string): void => {
    let line = rawLine;
    if (line.length > 0 && line.charCodeAt(0) === 0xfeff) {
      line = line.slice(1);
    }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    processParsed(parsed);
  };

  const onData = (rawChunk: unknown): void => {
    let chunk = typeof rawChunk === "string" ? rawChunk : String(rawChunk);
    if (atStart && chunk.length > 0) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      atStart = false;
    }
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      processLine(line);
      index = buffer.indexOf("\n");
    }
  };

  const drain = async (): Promise<void> => {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
    await writeChain;
  };

  let ended = false;
  const onEnd = (): void => {
    if (ended) return;
    ended = true;
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
    // Client disconnected: cancel queued/running jobs and detach in-flight
    // waits so synchronous calls cannot keep shutdown wedged.
    try {
      server.shutdown();
    } catch {
      // ignore shutdown errors during EOF cleanup
    }
    void drain().then(() => {
      options.onEnd?.();
    });
  };

  if (typeof (input as { setEncoding?: unknown }).setEncoding === "function") {
    (input as { setEncoding: (encoding: string) => void }).setEncoding("utf8");
  }
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", onEnd);
  if (typeof (output as { on?: unknown }).on === "function") {
    output.on("error", onEnd);
  }
}
