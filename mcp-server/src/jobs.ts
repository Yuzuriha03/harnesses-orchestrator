import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type {
  Backend,
  EventKind,
  FallbackCandidate,
  JobDetail,
  JobStatus,
  JobSummary,
  LiveTurnHandle,
  PreparedRun,
  QueuedFollowupView,
  RunOutcome,
  SandboxMode,
  StreamEvent,
  StreamSink,
  TokenUsage,
  TransportMode,
} from "./types.ts";
import {
  getMaxWorkers,
  MAX_ACTIVITY_CHARS,
  MAX_EVENTS_PER_JOB,
  MAX_STORED_JOBS,
  PROMPT_PREVIEW_CHARS,
} from "./config.ts";
import { Semaphore, type ReleaseFn } from "./semaphore.ts";
import { normalizeSessionKey, sessionScope, SessionStore } from "./sessions.ts";
import { terminateChild, waitForChildExit } from "./process-utils.ts";
import { retryTempCleanup, runPreparedJob } from "./runner.ts";
import { LiveSessionPool } from "./bidirectional/index.ts";
import { isWorktreeDirty, normalizeWorktreePath, removeTempWorktree } from "./worktree.ts";
import { errorMessage, singleLine } from "./util.ts";
import {
  MAX_HISTORY_JOBS,
  redactSnapshotSecrets,
  type AttemptUsageRecord,
  type HistoryStore,
  type JobSnapshot,
} from "./history.ts";
import {
  computeJobTelemetry,
  isSubstantiveEventKind,
} from "./usage-analytics.ts";

export const MAX_PENDING_FOLLOWUPS = 10;

export interface PendingFollowup {
  followup_id?: string;
  prompt: string;
  reasoning_effort?: string | null;
  label?: string | null;
  allow_user_gated_effort?: boolean;
  requested_at_ms: number;
}

function ensureFollowupId(item: PendingFollowup): PendingFollowup {
  if (typeof item.followup_id !== "string" || !item.followup_id.trim()) {
    item.followup_id = `fu_${randomBytes(4).toString("hex")}`;
  }
  return item;
}

function makeFollowupView(
  item: PendingFollowup,
  index: number,
): QueuedFollowupView {
  ensureFollowupId(item);
  return {
    followup_id: item.followup_id as string,
    index,
    prompt: item.prompt,
    reasoning_effort: item.reasoning_effort ?? null,
    label: item.label ?? null,
    requested_at_ms: item.requested_at_ms,
  };
}

export function isNonRetryableWorkerError(
  error: string | null | undefined,
): boolean {
  if (!error) return false;
  const text = error.toLowerCase();
  return [
    /cyber_policy/,
    /invalid_prompt/,
    /safety filter/,
    /\bhttp\s*(400|401|403|404)\b/,
    /\bstatus\s*(400|401|403|404)\b/,
    /knows no model/,
    /model not found/,
    /does not support sandbox/,
    /full-access mode .* is disabled/,
    /\bunauthorized\b/,
    /\bforbidden\b/,
    /authentication failed/,
    /invalid api key/,
  ].some((pattern) => pattern.test(text));
}

export function isTerminalStatus(status: JobStatus): boolean {
  return status === "done" || status === "error" || status === "cancelled";
}

const USAGE_TOKEN_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "reasoning_tokens",
] as const;

function usageComponentsTotal(usage: TokenUsage | null | undefined): number {
  if (!usage) return 0;
  return (
    Math.max(0, usage.input_tokens ?? 0) +
    Math.max(0, usage.cache_read_tokens ?? 0) +
    Math.max(0, usage.output_tokens ?? 0)
  );
}

function addUsageTotals(
  base: TokenUsage | null | undefined,
  extra: TokenUsage | null | undefined,
): TokenUsage | null {
  if (!base && !extra) return null;
  const result: TokenUsage = { ...(base ?? {}) };
  for (const key of USAGE_TOKEN_KEYS) {
    const extraValue = extra?.[key];
    if (typeof extraValue === "number" && Number.isFinite(extraValue)) {
      result[key] =
        Math.max(0, result[key] ?? 0) + Math.max(0, extraValue);
    }
  }
  const baseTotal = base?.total_tokens;
  const extraTotal = extra?.total_tokens;
  if (baseTotal !== undefined || extraTotal !== undefined) {
    const baseEffective =
      baseTotal !== undefined
        ? Math.max(0, baseTotal)
        : usageComponentsTotal(base);
    const extraEffective =
      extraTotal !== undefined
        ? Math.max(0, extraTotal)
        : usageComponentsTotal(extra);
    result.total_tokens = baseEffective + extraEffective;
  }
  return result;
}

function makeActivity(title: string, text: string): string {
  const cleanTitle = singleLine(title) || "event";
  const cleanText = singleLine(text);
  const combined = cleanText ? `${cleanTitle}: ${cleanText}` : cleanTitle;
  if (combined.length <= MAX_ACTIVITY_CHARS) return combined;
  return `${combined.slice(0, MAX_ACTIVITY_CHARS - 1)}…`;
}

export interface JobParams {
  job_id: string;
  prompt: string;
  label: string | null;
  backend: Backend;
  harness_id?: string;
  profile_id?: string;
  model: string;
  reasoning_effort: string | null;
  workdir: string | null;
  worktree: string | null;
  order: number;
  now: () => number;
  started_at_ms?: number;
  from_history?: boolean;
  originSandbox?: SandboxMode;
  effectiveSandbox?: SandboxMode;
  originWorktreeFlag?: boolean;
  intendedResumeSessionId?: string | null;
  context_files?: string[];
  protected_collab_group_id?: string | null;
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  role?: "execution" | "advisor" | null;
  agent_name?: string | null;
  fallbackCandidate?: FallbackCandidate | null;
  onSession?: (sessionId: string) => void | boolean;
  onActivity?: () => void;
}

export class Job implements StreamSink {
  readonly job_id: string;
  readonly prompt: string;
  readonly label: string | null;
  backend: Backend;
  harness_id: string;
  model: string;
  profile_id?: string;
  reasoning_effort: string | null;
  readonly workdir: string | null;
  readonly order: number;

  worktree: string | null;
  private _status: JobStatus = "queued";
  session_id: string | null = null;
  started_at_ms: number;
  finished_at_ms: number | null = null;
  run_started_at_ms: number | null = null;
  first_token_at_ms: number | null = null;
  generation_ms: number | null = null;
  private genSpanStartMs: number | null = null;
  final_output: string | null = null;
  error: string | null = null;
  exit_code: number | null = null;
  usage: TokenUsage | null = null;
  committedUsage: TokenUsage | null = null;
  private currentAttemptUsage: TokenUsage | null = null;
  priorAttempts: AttemptUsageRecord[] = [];
  from_history = false;
  events: StreamEvent[] = [];
  lastSeq = 0;
  last_activity = "queued";
  last_event_at_ms: number;
  fallback_used = false;
  fallback_from: string | null = null;
  fallbackCandidate: FallbackCandidate | null = null;
  context_files?: string[];
  protected_collab_group_id: string | null = null;
  collab_group_id: string | null = null;
  collab_peer_handle: string | null = null;
  replacingForSteer = false;
  conversation_id: string | null = null;
  conversation_title: string | null = null;
  role: "execution" | "advisor" | null = null;
  agent_name: string | null = null;
  child: ChildProcess | null = null;
  lastSpawnedChild: ChildProcess | null = null;
  cancelled = false;
  private _pendingFollowups: PendingFollowup[] = [];
  transport: TransportMode | null = null;
  steered_live_count = 0;
  liveTurnHandle: LiveTurnHandle | null = null;
  interruptingPreserveSession = false;
  steered_to_job_id: string | null = null;
  steered_from_job_id: string | null = null;
  originSandbox?: SandboxMode;
  effectiveSandbox?: SandboxMode;
  originWorktreeFlag: boolean;
  intendedResumeSessionId: string | null = null;

  readonly done: Promise<void>;
  private resolveDoneFn!: () => void;
  private readonly now: () => number;
  private readonly onSession: ((sessionId: string) => void | boolean) | undefined;
  private readonly onActivity: (() => void) | undefined;
  private readonly cancelController = new AbortController();

  constructor(params: JobParams) {
    this.job_id = params.job_id;
    this.prompt = params.prompt;
    this.label = params.label;
    this.backend = params.backend;
    this.harness_id = params.harness_id ?? params.backend;
    this.model = params.model;
    this.profile_id = params.profile_id;
    this.reasoning_effort = params.reasoning_effort;
    this.workdir = params.workdir;
    this.worktree = params.worktree;
    this.order = params.order;
    this.now = params.now;
    this.onSession = params.onSession;
    this.onActivity = params.onActivity;
    this.started_at_ms = params.started_at_ms ?? params.now();
    this.last_event_at_ms = this.started_at_ms;
    if (params.context_files !== undefined) {
      this.context_files = [...params.context_files];
    }
    this.collab_group_id = params.collab_group_id?.trim() || null;
    this.protected_collab_group_id = this.collab_group_id ?? (params.protected_collab_group_id?.trim() || null);
    this.collab_peer_handle = params.collab_peer_handle?.trim() || null;
    this.conversation_id = params.conversation_id?.trim() || null;
    this.conversation_title = params.conversation_title?.trim() || null;
    this.role = params.role ?? null;
    this.agent_name = params.agent_name?.trim() || null;
    this.fallbackCandidate = params.fallbackCandidate ?? null;
    this.from_history = params.from_history === true;
    this.originSandbox = params.originSandbox;
    this.effectiveSandbox = params.effectiveSandbox;
    this.originWorktreeFlag = params.originWorktreeFlag === true;
    this.intendedResumeSessionId =
      params.intendedResumeSessionId?.trim() || null;
    this.done = new Promise<void>((resolve) => {
      this.resolveDoneFn = resolve;
    });
  }

  get status(): JobStatus {
    return this._status;
  }

  get isCancelled(): boolean {
    return this.status === "cancelled";
  }

  get pendingFollowups(): PendingFollowup[] {
    return this._pendingFollowups;
  }

  set pendingFollowups(items: PendingFollowup[]) {
    this._pendingFollowups = (Array.isArray(items) ? items : []).map(
      ensureFollowupId,
    );
  }

  set status(value: JobStatus) {
    if (
      value === "running" &&
      this.run_started_at_ms === null &&
      !this.from_history
    ) {
      this.run_started_at_ms = this.now();
    }
    if (isTerminalStatus(value)) {
      this.markGenerationEnd();
    }
    this._status = value;
  }

  resolveDone(): void {
    this.resolveDoneFn();
  }

  get cancelSignal(): AbortSignal {
    return this.cancelController.signal;
  }

  abort(): void {
    if (!this.cancelController.signal.aborted) {
      this.cancelController.abort();
    }
  }

  addEvent(kind: EventKind, title: string, text: string): void {
    const safeTitle = title || kind;
    const fullText = text ?? "";
    this.lastSeq += 1;
    const now = this.now();
    const event: StreamEvent = {
      seq: this.lastSeq,
      ts_ms: now,
      kind,
      title: safeTitle,
      text: fullText,
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS_PER_JOB) {
      this.events.splice(0, this.events.length - MAX_EVENTS_PER_JOB);
    }
    if (
      this.status === "running" &&
      this.first_token_at_ms === null &&
      isSubstantiveEventKind(kind)
    ) {
      this.first_token_at_ms = now;
    }
    this.last_activity = makeActivity(safeTitle, fullText);
    this.last_event_at_ms = now;
    this.notifyActivity();
  }

  updateActivity(text: string): void {
    this.last_event_at_ms = this.now();
    const clean = singleLine(text);
    if (!clean) return;
    this.last_activity =
      clean.length <= MAX_ACTIVITY_CHARS
        ? clean
        : `${clean.slice(0, MAX_ACTIVITY_CHARS - 1)}…`;
    this.notifyActivity();
  }

  private notifyActivity(): void {
    try {
      this.onActivity?.();
    } catch {
      // Activity observers must never disrupt job execution.
    }
  }

  sessionLocation() {
    if (!this.workdir && !this.worktree && !this.originWorktreeFlag) return {};
    return {
      workdir: this.workdir,
      created_at_ms: this.started_at_ms,
      updated_at_ms: this.finished_at_ms ?? this.last_event_at_ms,
      origin_worktree: this.originWorktreeFlag,
    };
  }

  setSessionId(sessionId: string): void {
    const id = sessionId.trim();
    if (!id || id === this.session_id) return;
    if (this.onSession?.(id) !== false) this.session_id = id;
  }

  setUsage(usage: TokenUsage | null | undefined): void {
    if (!usage) return;
    this.currentAttemptUsage = { ...usage };
    this.usage = addUsageTotals(this.committedUsage, this.currentAttemptUsage);
  }

  get final_attempt_usage(): TokenUsage | null {
    return this.currentAttemptUsage ? { ...this.currentAttemptUsage } : null;
  }

  get prior_attempts(): AttemptUsageRecord[] {
    return this.priorAttempts;
  }

  hydrateAttemptUsage(
    finalAttemptUsage: TokenUsage | null | undefined,
    priorAttempts: ReadonlyArray<AttemptUsageRecord> | undefined,
  ): void {
    if (finalAttemptUsage) {
      this.currentAttemptUsage = { ...finalAttemptUsage };
    }
    if (Array.isArray(priorAttempts)) {
      this.priorAttempts = priorAttempts.map((attempt) => ({
        backend: attempt.backend,
        harness_id: attempt.harness_id,
        model: attempt.model,
        usage: { ...attempt.usage },
      }));
    }
  }

  beginNewAttempt(now: number): void {
    this.markGenerationEnd();
    if (this.currentAttemptUsage) {
      this.priorAttempts.push({
        backend: this.backend,
        harness_id: this.harness_id,
        model: this.model,
        usage: { ...this.currentAttemptUsage },
      });
    }
    if (this.usage) {
      this.committedUsage = { ...this.usage };
    }
    this.currentAttemptUsage = null;
    this.first_token_at_ms = null;
    this.generation_ms = null;
    this.genSpanStartMs = null;
    this.run_started_at_ms = now;
    this.liveTurnHandle = null;
    this.interruptingPreserveSession = false;
  }

  markFirstToken(): void {
    if (this._status !== "running") return;
    if (this.first_token_at_ms === null) {
      this.first_token_at_ms = this.now();
    }
    this.markGenerationStart();
  }

  markGenerationStart(): void {
    if (this._status !== "running") return;
    if (this.genSpanStartMs === null) {
      this.genSpanStartMs = this.now();
    }
  }

  markGenerationEnd(): void {
    if (this.genSpanStartMs === null) return;
    const elapsed = Math.max(0, this.now() - this.genSpanStartMs);
    this.generation_ms = (this.generation_ms ?? 0) + elapsed;
    this.genSpanStartMs = null;
  }

  effectiveGenerationMs(now: number = this.now()): number | null {
    const active =
      this.genSpanStartMs !== null && !isTerminalStatus(this._status)
        ? Math.max(0, now - this.genSpanStartMs)
        : 0;
    const total = (this.generation_ms ?? 0) + active;
    return total > 0 ? Math.round(total) : null;
  }

  setChild(child: ChildProcess | null): void {
    this.child = child;
    if (child) {
      this.lastSpawnedChild = child;
    }
  }

  setLiveTurnHandle(handle: LiveTurnHandle | null): void {
    this.liveTurnHandle = handle;
    this.notifyActivity();
  }

  queueFollowup(followup: PendingFollowup): void {
    if (this.pendingFollowups.length >= MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${this.job_id} already has ${MAX_PENDING_FOLLOWUPS} queued follow-ups. Wait for the current turn to finish before queueing more.`,
      );
    }
    ensureFollowupId(followup);
    this.pendingFollowups.push(followup);
    this.addEvent(
      "status",
      "Follow-up queued",
      `Queued follow-up: ${followup.prompt}`,
    );
  }

  queuedFollowupViews(): QueuedFollowupView[] {
    return this.pendingFollowups.map((item, index) =>
      makeFollowupView(item, index),
    );
  }

  summary(now: number = this.now()): JobSummary {
    const endMs = this.finished_at_ms ?? now;
    const elapsedSeconds = Math.max(0, (endMs - this.started_at_ms) / 1000);
    const genMs = this.effectiveGenerationMs(now);
    const telemetry = computeJobTelemetry(
      {
        backend: this.backend,
        started_at_ms: this.started_at_ms,
        run_started_at_ms: this.run_started_at_ms,
        first_token_at_ms: this.first_token_at_ms,
        generation_ms: genMs,
        finished_at_ms: this.finished_at_ms,
        event_count: Math.max(this.lastSeq, this.events.length),
        events: this.events,
        usage: this.usage,
        tps_output_tokens:
          this.currentAttemptUsage?.output_tokens ??
          this.usage?.output_tokens,
      },
      now,
    );
    return {
      job_id: this.job_id,
      label: this.label,
      backend: this.backend,
      harness_id: this.harness_id,
      model: this.model,
      profile_id: this.profile_id,
      reasoning_effort: this.reasoning_effort,
      status: this.status,
      workdir: this.workdir,
      worktree: this.worktree,
      session_id: this.session_id,
      prompt_preview: this.prompt.slice(0, PROMPT_PREVIEW_CHARS),
      started_at_ms: this.started_at_ms,
      finished_at_ms: this.finished_at_ms,
      elapsed_seconds: Math.round(elapsedSeconds * 100) / 100,
      event_count: this.events.length,
      last_activity: this.last_activity,
      last_event_at_ms: this.last_event_at_ms,
      idle_seconds: isTerminalStatus(this.status)
        ? 0
        : Math.max(0, Math.round((now - this.last_event_at_ms) / 1000)),
      usage: this.usage ? { ...this.usage } : null,
      from_history: this.from_history,
      pending_followups: this.pendingFollowups.length,
      steered_to_job_id: this.steered_to_job_id,
      steered_from_job_id: this.steered_from_job_id,
      fallback_used: this.fallback_used,
      fallback_from: this.fallback_from,
      fallback_candidate: this.fallbackCandidate ?? null,
      ...(this.protected_collab_group_id ? { protected_collab_group_id: this.protected_collab_group_id } : {}),
      ...(this.collab_group_id ? { collab_group_id: this.collab_group_id } : {}),
      ...(this.collab_peer_handle ? { collab_peer_handle: this.collab_peer_handle } : {}),
      conversation_id: this.conversation_id,
      conversation_title: this.conversation_title,
      role: this.role,
      agent_name: this.agent_name,
      sandbox: this.effectiveSandbox ?? this.originSandbox ?? null,
      run_started_at_ms: this.run_started_at_ms,
      first_token_at_ms: this.first_token_at_ms,
      generation_ms: genMs,
      ttft_ms: telemetry.ttft_ms,
      output_tps: telemetry.output_tps,
      cache_hit_pct: telemetry.cache_hit_pct,
      transport: this.transport,
      live_steerable:
        this.status === "running" && Boolean(this.liveTurnHandle?.supportsLiveSteer),
      steered_live_count: this.steered_live_count,
    };
  }

  detail(now: number = this.now()): JobDetail {
    const detail: JobDetail = {
      ...this.summary(now),
      prompt: this.prompt,
      final_output: this.final_output,
      error: this.error,
      queued_followups: this.queuedFollowupViews(),
    };
    if (this.context_files !== undefined) {
      detail.context_files = [...this.context_files];
    }
    return detail;
  }

  historySnapshot(
    options: {
      persistThinking?: boolean;
      omitEvents?: boolean;
      transcriptSource?: "cli" | "plugin";
    } = {},
  ): JobSnapshot {
    const persistThinking = options.persistThinking === true;
    const omitEvents = options.omitEvents === true;
    const snapshotEvents = omitEvents
      ? undefined
      : persistThinking
        ? this.events.map((event) => ({ ...event }))
        : this.events
            .filter((event) => event.kind !== "thinking")
            .map((event) => ({ ...event }));
    return {
      job_id: this.job_id,
      label: this.label,
      backend: this.backend,
      harness_id: this.harness_id,
      model: this.model,
      profile_id: this.profile_id,
      reasoning_effort: this.reasoning_effort,
      status: this.status,
      workdir: this.workdir,
      worktree: this.worktree,
      session_id: this.session_id,
      prompt_preview: this.prompt.slice(0, PROMPT_PREVIEW_CHARS),
      started_at_ms: this.started_at_ms,
      finished_at_ms: this.finished_at_ms,
      elapsed_seconds: this.summary().elapsed_seconds,
      event_count: this.events.length,
      last_activity: this.last_activity,
      usage: this.usage ? { ...this.usage } : null,
      prompt: this.prompt,
      final_output: this.final_output,
      error: this.error,
      events: snapshotEvents,
      ...(options.transcriptSource !== undefined
        ? { transcript_source: options.transcriptSource }
        : omitEvents
          ? { transcript_source: "cli" as const }
          : {}),
      pending_followups: this.pendingFollowups.length,
      steered_to_job_id: this.steered_to_job_id,
      steered_from_job_id: this.steered_from_job_id,
      last_event_at_ms: this.last_event_at_ms,
      fallback_used: this.fallback_used,
      fallback_from: this.fallback_from,
      final_attempt_usage: this.currentAttemptUsage
        ? { ...this.currentAttemptUsage }
        : null,
      prior_attempts:
        this.priorAttempts.length > 0
          ? this.priorAttempts.map((attempt) => ({
              ...attempt,
              usage: { ...attempt.usage },
            }))
          : undefined,
      origin_worktree: this.originWorktreeFlag,
      ...(this.context_files !== undefined
        ? { context_files: [...this.context_files] }
        : {}),
      ...(this.protected_collab_group_id ? { protected_collab_group_id: this.protected_collab_group_id } : {}),
      ...(this.collab_group_id ? { collab_group_id: this.collab_group_id } : {}),
      ...(this.collab_peer_handle ? { collab_peer_handle: this.collab_peer_handle } : {}),
      ...(this.conversation_id !== null
        ? { conversation_id: this.conversation_id }
        : {}),
      ...(this.conversation_title !== null
        ? { conversation_title: this.conversation_title }
        : {}),
      ...(this.role !== null ? { role: this.role } : {}),
      ...(this.agent_name !== null ? { agent_name: this.agent_name } : {}),
      ...(this.originSandbox !== undefined
        ? { origin_sandbox: this.originSandbox }
        : {}),
      ...(this.effectiveSandbox !== undefined
        ? { effective_sandbox: this.effectiveSandbox }
        : {}),
      checkpoint: !isTerminalStatus(this._status) ? true : undefined,
      run_started_at_ms: this.run_started_at_ms,
      first_token_at_ms: this.first_token_at_ms,
      transport: this.transport,
      steered_live_count: this.steered_live_count,
      ...(this.effectiveGenerationMs() !== null
        ? { generation_ms: this.effectiveGenerationMs() }
        : {}),
    };
  }
}

export function hydrateHistoryJob(
  job: Job,
  snapshot: JobSnapshot,
  options: { persistThinking?: boolean } = {},
): void {
  const persistThinking = options.persistThinking === true;
  job.status = snapshot.status;
  job.finished_at_ms = snapshot.finished_at_ms ?? null;
  job.final_output = snapshot.final_output ?? null;
  job.error = snapshot.error ?? null;
  job.session_id = snapshot.session_id ?? null;
  job.usage = snapshot.usage ? { ...snapshot.usage } : null;
  job.steered_to_job_id = snapshot.steered_to_job_id ?? null;
  job.steered_from_job_id = snapshot.steered_from_job_id ?? null;
  job.last_activity = snapshot.last_activity ?? "Restored from history";
  job.last_event_at_ms =
    typeof snapshot.last_event_at_ms === "number"
      ? snapshot.last_event_at_ms
      : snapshot.finished_at_ms ?? snapshot.started_at_ms;
  job.fallback_used = snapshot.fallback_used === true;
  job.fallback_from =
    typeof snapshot.fallback_from === "string" ? snapshot.fallback_from : null;
  job.run_started_at_ms =
    typeof snapshot.run_started_at_ms === "number"
      ? snapshot.run_started_at_ms
      : null;
  job.first_token_at_ms =
    typeof snapshot.first_token_at_ms === "number"
      ? snapshot.first_token_at_ms
      : null;
  job.generation_ms =
    typeof snapshot.generation_ms === "number" && snapshot.generation_ms > 0
      ? snapshot.generation_ms
      : null;
  job.transport = snapshot.transport ?? null;
  job.steered_live_count =
    typeof snapshot.steered_live_count === "number" &&
    Number.isFinite(snapshot.steered_live_count)
      ? Math.max(0, Math.floor(snapshot.steered_live_count))
      : 0;
  job.originWorktreeFlag =
    snapshot.origin_worktree === true || Boolean(snapshot.worktree);
  job.hydrateAttemptUsage(
    snapshot.final_attempt_usage,
    snapshot.prior_attempts,
  );
  if (Array.isArray(snapshot.events)) {
    const events = persistThinking
      ? snapshot.events
      : snapshot.events.filter((event) => event.kind !== "thinking");
    job.events = events.map((event) => ({ ...event }));
    job.lastSeq = job.events.reduce(
      (max, event) => Math.max(max, event.seq ?? 0),
      0,
    );
  }
}

export interface JobLifecycleHooks {
  isWorktreePinned?: (worktreePath: string) => boolean;
  authorizeAttempt?: (prep: PreparedRun) => string | null;
  onWorkspacePrepared?: (job: Job, prep: PreparedRun) => void;
  onJobStarted?: (job: Job) => void;
  onJobUpdated?: (job: Job) => void;
  onJobSession?: (job: Job, sessionId: string) => void | boolean;
  onJobCancelled?: (job: Job, info: { preservingSession: boolean; replacing: boolean }) => void;
  onJobSettled?: (job: Job, info: { hasPendingFollowup: boolean; replacing: boolean }) => void;
}

export interface JobManagerOptions {
  lifecycleHooks?: JobLifecycleHooks;
  maxWorkers?: number;
  maxStoredJobs?: number;
  sessions?: SessionStore;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  history?: HistoryStore;
  isHistoryEnabled?: () => boolean;
  redactSecrets?: () => string[];
  persistThinking?: () => boolean;
  maxHistoryJobs?: number;
  onJobTerminal?: (job: Job) => void;
  onJobStateChange?: (job: Job) => void;
  hasCliTranscript?: (job: Job) => boolean;
}

export interface CreateJobParams {
  prompt: string;
  label: string | null;
  backend: Backend;
  harness_id?: string;
  model: string;
  profile_id?: string;
  reasoning_effort: string | null;
  workdir: string | null;
  worktree?: string | null;
  originSandbox?: SandboxMode;
  effectiveSandbox?: SandboxMode;
  originWorktreeFlag?: boolean;
  intendedResumeSessionId?: string | null;
  context_files?: string[];
  protected_collab_group_id?: string | null;
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  role?: "execution" | "advisor" | null;
  agent_name?: string | null;
  fallbackCandidate?: FallbackCandidate | null;
}

export type CreateJobInput = CreateJobParams;

const RETRY_SESSION_WORK_EVENT_KINDS = new Set<string>([
  "tool_call",
  "tool_result",
  "thinking",
  "command",
]);

export interface FailedSessionCandidate {
  sessionId: string;
  harnessId: string;
  model: string;
  workScore: number;
}

/**
 * Score the substantive work performed by a single attempt. Uses monotonic
 * `event.seq` (not array indices) so trimming `job.events` at MAX_EVENTS_PER_JOB
 * never corrupts the count for a long-running attempt.
 */
export function computeAttemptWorkScore(
  job: Job,
  attemptSeqStart: number,
): number {
  const outputTokens = job.final_attempt_usage?.output_tokens ?? 0;
  let substantiveEvents = 0;
  for (const event of job.events) {
    if (event.seq <= attemptSeqStart) continue;
    if (RETRY_SESSION_WORK_EVENT_KINDS.has(event.kind)) {
      substantiveEvents += 1;
    }
  }
  return outputTokens * 1000 + substantiveEvents;
}

function recordFailedAttemptSession(
  job: Job,
  outcome: RunOutcome,
  attemptSeqStart: number,
  best: FailedSessionCandidate | null,
): FailedSessionCandidate | null {
  if (outcome.isError !== true) return best;
  const sessionId = job.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim()) return best;
  const score = computeAttemptWorkScore(job, attemptSeqStart);
  if (
    !best ||
    best.harnessId !== job.harness_id ||
    best.model !== job.model ||
    score > best.workScore
  ) {
    return {
      sessionId,
      harnessId: job.harness_id,
      model: job.model,
      workScore: score,
    };
  }
  return best;
}

export class JobManager {
  readonly jobs = new Map<string, Job>();
  private lifecycleHooks?: JobLifecycleHooks;

  setLifecycleHooks(hooks?: JobLifecycleHooks): void {
    this.lifecycleHooks = hooks;
  }
  readonly semaphore: Semaphore;
  readonly sessions: SessionStore;
  readonly sessionPool = new LiveSessionPool();
  readonly maxWorkers: number;
  readonly maxStoredJobs: number;
  history: HistoryStore | undefined;
  readonly maxHistoryJobs: number;
  hasCliTranscript?: (job: Job) => boolean;

  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private isHistoryEnabled: (() => boolean) | undefined;
  private redactSecrets: (() => string[]) | undefined;
  private persistThinkingProvider: (() => boolean) | undefined;
  private readonly activeRuns = new Map<string, Promise<void>>();
  private orderCounter = 0;
  private onJobTerminal: ((job: Job) => void) | undefined;
  private onJobStateChange: ((job: Job) => void) | undefined;
  private shuttingDown = false;
  private lastActiveHistoryPersistAt = Number.NEGATIVE_INFINITY;

  private static readonly ACTIVE_HISTORY_PERSIST_INTERVAL_MS = 15000;

  constructor(options: JobManagerOptions = {}) {
    this.lifecycleHooks = options.lifecycleHooks;
    this.env = options.env ?? process.env;
    this.maxWorkers = options.maxWorkers ?? getMaxWorkers(this.env);
    this.semaphore = new Semaphore(this.maxWorkers);
    this.sessions = options.sessions ?? new SessionStore();
    this.maxStoredJobs = Math.max(1, options.maxStoredJobs ?? MAX_STORED_JOBS);
    this.now = options.now ?? (() => Date.now());
    this.history = options.history;
    this.isHistoryEnabled = options.isHistoryEnabled;
    this.redactSecrets = options.redactSecrets;
    this.persistThinkingProvider = options.persistThinking;
    if (this.history && this.isHistoryEnabled) {
      this.history.setEnabledPredicate(this.isHistoryEnabled);
    }
    this.maxHistoryJobs = Math.max(1, options.maxHistoryJobs ?? MAX_HISTORY_JOBS);
    this.onJobTerminal = options.onJobTerminal;
    this.onJobStateChange = options.onJobStateChange;
    this.hasCliTranscript = options.hasCliTranscript;
  }

  setHasCliTranscriptProvider(fn?: (job: Job) => boolean): void {
    this.hasCliTranscript = fn;
  }

  setJobTerminalHandler(fn: ((job: Job) => void) | undefined): void {
    this.onJobTerminal = fn;
  }

  setJobStateChangeHandler(fn: ((job: Job) => void) | undefined): void {
    this.onJobStateChange = fn;
  }

  private emitJobStateChange(job: Job): void {
    try {
      this.onJobStateChange?.(job);
    } catch {
      // Never let external state observers disrupt job lifecycle.
    }
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  queueFollowup(
    job: Job,
    followup: PendingFollowup,
    options?: { position?: "back" | "front" },
  ): QueuedFollowupView {
    const position = options?.position === "front" ? "front" : "back";
    if (job.pendingFollowups.length >= MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${job.job_id} already has ${MAX_PENDING_FOLLOWUPS} queued follow-ups. Wait for the current turn to finish before queueing more.`,
      );
    }
    job.pendingFollowups.forEach(ensureFollowupId);
    const item = ensureFollowupId(followup);
    if (position === "front") {
      job.pendingFollowups.unshift(item);
    } else {
      job.pendingFollowups.push(item);
    }
    job.addEvent(
      "status",
      position === "front" ? "Steer queued next" : "Follow-up queued",
      `Queued follow-up: ${item.prompt}`,
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    const index = position === "front" ? 0 : job.pendingFollowups.length - 1;
    return makeFollowupView(item, index);
  }

  private locatePendingFollowup(
    job: Job,
    selector: { followup_id?: string | null; index?: number | null },
  ): number {
    job.pendingFollowups.forEach(ensureFollowupId);
    const id =
      typeof selector.followup_id === "string"
        ? selector.followup_id.trim()
        : "";
    if (id) {
      const idx = job.pendingFollowups.findIndex(
        (item) => item.followup_id === id,
      );
      if (idx < 0) {
        throw new Error(
          `Queued follow-up with followup_id '${id}' was not found on job ${job.job_id}.`,
        );
      }
      return idx;
    }
    const rawIndex = selector.index;
    if (typeof rawIndex === "number" && Number.isInteger(rawIndex)) {
      if (rawIndex < 0 || rawIndex >= job.pendingFollowups.length) {
        throw new Error(
          `Follow-up index ${rawIndex} is out of range for job ${job.job_id} (queue length: ${job.pendingFollowups.length}).`,
        );
      }
      return rawIndex;
    }
    throw new Error(
      `Provide a non-empty followup_id or a 0-based followup_index for job ${job.job_id}.`,
    );
  }

  editPendingFollowup(
    job: Job,
    selector: { followup_id?: string | null; index?: number | null },
    patch: {
      prompt?: string;
      reasoning_effort?: string | null;
      has_reasoning_effort?: boolean;
      label?: string | null;
      has_label?: boolean;
      allow_user_gated_effort?: boolean;
      new_index?: number | null;
    },
    validate?: (item: Readonly<PendingFollowup>) => void,
  ): QueuedFollowupView {
    const idx = this.locatePendingFollowup(job, selector);
    const len = job.pendingFollowups.length;
    if (patch.new_index !== undefined && patch.new_index !== null) {
      if (
        !Number.isInteger(patch.new_index) ||
        patch.new_index < 0 ||
        patch.new_index >= len
      ) {
        throw new Error(
          `new_index ${String(patch.new_index)} is out of range for job ${job.job_id} (queue length: ${len}).`,
        );
      }
    }
    const item = { ...job.pendingFollowups[idx]! };
    if (patch.prompt !== undefined) item.prompt = patch.prompt;
    if (patch.has_reasoning_effort) {
      item.reasoning_effort = patch.reasoning_effort ?? null;
    } else if (patch.reasoning_effort !== undefined) {
      item.reasoning_effort = patch.reasoning_effort;
    }
    if (patch.has_label) {
      item.label = patch.label ?? null;
    } else if (patch.label !== undefined) {
      item.label = patch.label;
    }
    if (patch.allow_user_gated_effort !== undefined) {
      item.allow_user_gated_effort = patch.allow_user_gated_effort;
    }
    validate?.(item);
    job.pendingFollowups[idx] = item;
    let finalIndex = idx;
    if (patch.new_index !== undefined && patch.new_index !== null) {
      job.pendingFollowups.splice(idx, 1);
      job.pendingFollowups.splice(patch.new_index, 0, item);
      finalIndex = patch.new_index;
    }
    job.addEvent(
      "status",
      "Follow-up updated",
      `Updated queued follow-up ${item.followup_id}: ${item.prompt}`,
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return makeFollowupView(item, finalIndex);
  }

  removePendingFollowup(
    job: Job,
    selector: { followup_id?: string | null; index?: number | null },
  ): QueuedFollowupView {
    const idx = this.locatePendingFollowup(job, selector);
    const item = job.pendingFollowups[idx]!;
    const view = makeFollowupView(item, idx);
    job.pendingFollowups.splice(idx, 1);
    job.addEvent(
      "status",
      "Follow-up removed",
      `Removed queued follow-up ${item.followup_id}: ${item.prompt}`,
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return view;
  }

  replacePendingFollowups(
    job: Job,
    items: PendingFollowup[],
  ): QueuedFollowupView[] {
    if (items.length > MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${job.job_id} cannot have more than ${MAX_PENDING_FOLLOWUPS} queued follow-ups.`,
      );
    }
    job.pendingFollowups = items.map((item) =>
      ensureFollowupId({ ...item }),
    );
    job.addEvent(
      "status",
      "Follow-up queue updated",
      `Queue replaced with ${job.pendingFollowups.length} follow-up(s).`,
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return job.queuedFollowupViews();
  }

  clearPendingFollowups(job: Job): number {
    const cleared = job.pendingFollowups.length;
    if (cleared === 0) return 0;
    job.pendingFollowups = [];
    job.addEvent(
      "status",
      "Follow-up queue cleared",
      `Cleared ${cleared} queued follow-up(s).`,
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return cleared;
  }

  private maybePersistActiveHistory(job: Job): void {
    if (job.status !== "running") return;
    const now = this.now();
    if (
      now - this.lastActiveHistoryPersistAt <
      JobManager.ACTIVE_HISTORY_PERSIST_INTERVAL_MS
    ) {
      return;
    }
    this.lastActiveHistoryPersistAt = now;
    this.persistHistorySoon();
  }

  attachHistory(
    history: HistoryStore,
    isEnabled?: () => boolean,
  ): void {
    this.history = history;
    this.isHistoryEnabled = isEnabled;
    if (isEnabled) {
      history.setEnabledPredicate(isEnabled);
    }
  }

  setRedactionSecretsProvider(fn: (() => string[]) | undefined): void {
    this.redactSecrets = fn;
  }

  setPersistThinkingProvider(fn: (() => boolean) | undefined): void {
    this.persistThinkingProvider = fn;
  }

  get size(): number {
    return this.jobs.size;
  }

  nowMs(): number {
    return this.now();
  }

  get(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  isJobActive(jobId: string): boolean {
    return this.activeRuns.has(jobId);
  }

  listSummaries(now: number = this.now()): JobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.order - a.order)
      .map((job) => job.summary(now));
  }

  getSemaphoreSnapshot() {
    return this.semaphore.snapshot();
  }

  markReplacing(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) job.replacingForSteer = true;
  }

  private recordJobSession(job: Job, sessionId: string): boolean {
    const existing = this.sessions.get(sessionId, sessionScope(job));
    const group = job.collab_group_id ?? job.protected_collab_group_id;
    if ((existing?.conversation_id && existing.conversation_id !== job.conversation_id) ||
        (existing?.collab_group_id && group && existing.collab_group_id !== group) ||
        (existing?.collab_peer_handle && job.collab_peer_handle && existing.collab_peer_handle !== job.collab_peer_handle)) {
      return false;
    }
    if (this.lifecycleHooks?.onJobSession?.(job, sessionId) === false) return false;
    job.protected_collab_group_id ??= job.collab_group_id ?? existing?.collab_group_id ?? null;
    this.sessions.set(sessionId, {
      backend: job.backend,
      model: job.model,
      harness_id: job.harness_id,
      profile_id: job.profile_id,
      reasoning_effort: job.reasoning_effort,
      sandbox: job.originSandbox,
      role: job.role,
      ...job.sessionLocation(),
      worktree: job.worktree,
      agent_name: job.agent_name,
      conversation_id: existing?.conversation_id ?? job.conversation_id ?? undefined,
      conversation_title: job.conversation_title ?? existing?.conversation_title,
      collab_group_id: existing?.collab_group_id ?? job.protected_collab_group_id ?? undefined,
      collab_peer_handle: existing?.collab_peer_handle ?? job.collab_peer_handle ?? undefined,
    });
    this.persistHistorySoon();
    return true;
  }

  createJob(
    params: CreateJobParams,
    options?: { protectJobIds?: Iterable<string> },
  ): Job {
    const protectedSet = options?.protectJobIds
      ? new Set(options.protectJobIds)
      : undefined;
    this.pruneForNewJob(protectedSet);
    const jobId = randomBytes(6).toString("hex");
    const order = ++this.orderCounter;
    const job = new Job({
      job_id: jobId,
      prompt: params.prompt,
      label: params.label,
      backend: params.backend,
      harness_id: params.harness_id ?? params.backend,
      model: params.model,
      profile_id: params.profile_id,
      reasoning_effort: params.reasoning_effort,
      workdir: params.workdir,
      worktree: params.worktree ?? null,
      order,
      now: this.now,
      originSandbox: params.originSandbox,
      effectiveSandbox: params.effectiveSandbox,
      originWorktreeFlag: params.originWorktreeFlag,
      intendedResumeSessionId: params.intendedResumeSessionId ?? null,
      context_files: params.context_files,
      protected_collab_group_id: params.protected_collab_group_id,
      collab_group_id: params.collab_group_id,
      collab_peer_handle: params.collab_peer_handle,
      conversation_id: params.conversation_id ?? null,
      conversation_title: params.conversation_title ?? null,
      role: params.role ?? null,
      agent_name: params.agent_name ?? null,
      fallbackCandidate: params.fallbackCandidate ?? null,
      onSession: sessionId => this.recordJobSession(job, sessionId),
      onActivity: () => {
        this.maybePersistActiveHistory(job);
      },
    });
    const effortNote = job.reasoning_effort ? ` · ${job.reasoning_effort}` : "";
    job.addEvent(
      "status",
      "Queued",
      `Waiting for a worker slot (${job.backend} · ${job.model}${effortNote}).`,
    );
    this.jobs.set(jobId, job);
    this.emitJobStateChange(job);
    return job;
  }

  loadHistory(snapshots: JobSnapshot[]): number {
    if (snapshots.length === 0) return 0;
    let persistThinking = false;
    try {
      persistThinking = this.persistThinkingProvider?.() === true;
    } catch {
      persistThinking = false;
    }
    const ordered = [...snapshots].sort((a, b) => {
      const aTime = a.finished_at_ms ?? a.started_at_ms;
      const bTime = b.finished_at_ms ?? b.started_at_ms;
      return aTime - bTime;
    });
    let loaded = 0;
    for (const snapshot of ordered) {
      if (this.jobs.has(snapshot.job_id)) continue;
      if (this.jobs.size >= this.maxStoredJobs) break;
      const crashRecovered =
        snapshot.status === "running" || snapshot.status === "queued";
      const effectiveSnapshot: JobSnapshot = crashRecovered
        ? {
            ...snapshot,
            status: "error",
            finished_at_ms:
              snapshot.last_event_at_ms ?? snapshot.started_at_ms,
            error:
              "Interrupted by unexpected server crash or restart. Resume the session to continue.",
          }
        : snapshot;
      const job = new Job({
        job_id: snapshot.job_id,
        prompt: snapshot.prompt ?? "",
        label: snapshot.label ?? null,
        backend: snapshot.backend,
        harness_id: snapshot.harness_id ?? snapshot.backend,
        model: snapshot.model,
        profile_id: snapshot.profile_id,
        reasoning_effort: snapshot.reasoning_effort ?? null,
        workdir: snapshot.workdir ?? null,
        worktree: snapshot.worktree ?? null,
        order: ++this.orderCounter,
        now: this.now,
        started_at_ms: snapshot.started_at_ms,
        from_history: true,
        context_files: Array.isArray(snapshot.context_files)
          ? snapshot.context_files.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : undefined,
        protected_collab_group_id: typeof snapshot.protected_collab_group_id === "string"
          ? snapshot.protected_collab_group_id : null,
        collab_group_id: typeof snapshot.collab_group_id === "string" ? snapshot.collab_group_id : null,
        collab_peer_handle: typeof snapshot.collab_peer_handle === "string" ? snapshot.collab_peer_handle : null,
        conversation_id:
          typeof snapshot.conversation_id === "string"
            ? snapshot.conversation_id
            : null,
        conversation_title:
          typeof snapshot.conversation_title === "string"
            ? snapshot.conversation_title
            : null,
        role:
          snapshot.role === "execution" || snapshot.role === "advisor"
            ? snapshot.role
            : null,
        agent_name:
          typeof snapshot.agent_name === "string"
            ? snapshot.agent_name
            : null,
        originSandbox: snapshot.origin_sandbox,
        effectiveSandbox: snapshot.effective_sandbox,
        originWorktreeFlag: Boolean(
          snapshot.origin_worktree || snapshot.worktree,
        ),
      });
      hydrateHistoryJob(job, effectiveSnapshot, { persistThinking });
      if (crashRecovered) {
        job.addEvent(
          "status",
          "Crash recovered",
          job.error ??
            "Interrupted by unexpected server crash or restart. Resume the session to continue.",
        );
      }
      job.resolveDone();
      this.jobs.set(job.job_id, job);
      if (job.session_id) {
        const existing = this.sessions.get(job.session_id, sessionScope(job));
        this.sessions.set(job.session_id, {
          backend: job.backend,
          model: job.model,
          harness_id: job.harness_id,
          profile_id: job.profile_id,
          reasoning_effort: job.reasoning_effort,
          sandbox: job.originSandbox,
          role: job.role,
          ...job.sessionLocation(),
          worktree: job.worktree,
          agent_name: job.agent_name,
          collab_group_id: job.protected_collab_group_id ?? existing?.collab_group_id ?? undefined,
          collab_peer_handle: job.collab_peer_handle ?? existing?.collab_peer_handle ?? undefined,
          conversation_id: job.conversation_id ?? existing?.conversation_id ?? null,
          conversation_title: job.conversation_title,
        });
      }
      loaded += 1;
    }
    return loaded;
  }

  exportHistorySnapshots(limit: number = this.maxHistoryJobs): JobSnapshot[] {
    const secrets = this.redactSecrets?.() ?? [];
    let persistThinking = false;
    try {
      persistThinking = this.persistThinkingProvider?.() === true;
    } catch {
      persistThinking = false;
    }
    return [...this.jobs.values()]
      .filter(
        (job) =>
          isTerminalStatus(job.status) ||
          ((job.status === "running" || job.status === "queued") &&
            (job.run_started_at_ms !== null || job.session_id !== null)),
      )
      .sort((a, b) => {
        const aFinished = a.finished_at_ms ?? a.started_at_ms;
        const bFinished = b.finished_at_ms ?? b.started_at_ms;
        return bFinished - aFinished;
      })
      .slice(0, this.maxHistoryJobs)
      .map((job) => {
        const omitEvents =
          isTerminalStatus(job.status) &&
          Boolean(job.session_id && job.session_id.trim()) &&
          this.hasCliTranscript?.(job) === true;
        return redactSnapshotSecrets(
          job.historySnapshot({
            persistThinking,
            ...(omitEvents
              ? { omitEvents: true, transcriptSource: "cli" as const }
              : isTerminalStatus(job.status)
                ? { transcriptSource: "plugin" as const }
                : {}),
          }),
          secrets,
        );
      })
      .slice(0, Math.max(1, limit));
  }

  persistHistorySoon(removedJobIds: string[] = []): void {
    if (!this.history) return;
    if (this.isHistoryEnabled && !this.isHistoryEnabled()) return;
    this.history.schedule(
      this.exportHistorySnapshots(),
      removedJobIds,
    );
  }

  flushHistory(): void {
    this.history?.flush();
  }

  startJob(job: Job, prep: PreparedRun): Promise<void> {
    job.collab_group_id ??= prep.collab_group_id ?? prep.collab?.groupId ?? null;
    job.protected_collab_group_id ??= job.collab_group_id;
    job.collab_peer_handle ??= prep.collab_peer_handle ?? prep.collab?.peerHandle ?? null;
    const shutdownReason = "Interrupted by server shutdown / reload.";
    if (this.shuttingDown) {
      this.cancelForShutdown(job, shutdownReason);
      return Promise.resolve();
    }
    const run = (async (): Promise<void> => {
      let release: ReleaseFn | null = null;
      try {
        release = await this.semaphore.acquire(job.cancelSignal, job.job_id);
        if (this.shuttingDown) {
          this.cancelForShutdown(job, shutdownReason);
          return;
        }
        if (job.status !== "queued" || job.cancelled) return;
        const initialAuthError = this.lifecycleHooks?.authorizeAttempt?.(prep);
        if (initialAuthError) {
          this.finishJob(job, { finalOutput: job.final_output, isError: true, error: initialAuthError, exitCode: null, noRetryOrFallback: true });
          this.settleJob(job);
          return;
        }
        if (prep.prepareWorkspace) {
          const workspace = prep.prepareWorkspace();
          prep.worktree = workspace.worktree;
          prep.cwd = workspace.cwd;
          job.worktree = workspace.worktree;
          if (job.cancelled || job.isCancelled || this.shuttingDown) {
            if (workspace.worktree) {
              removeTempWorktree(workspace.worktree);
              job.worktree = null;
            }
            return;
          }
          this.lifecycleHooks?.onWorkspacePrepared?.(job, prep);
        }
        job.status = "running";
        this.lifecycleHooks?.onJobStarted?.(job);
        const effortNote = prep.reasoning_effort
          ? ` · effort ${prep.reasoning_effort}`
          : "";
        job.addEvent(
          "status",
          "Started",
          `Running ${prep.backend} worker (${prep.model}${effortNote}).`,
        );
        this.emitJobStateChange(job);
        let activePrep = prep;
        let bestFailedSameWorkerSession: FailedSessionCandidate | null = null;
        const runOptions = {
          sessionPool: this.sessionPool,
          preserveSessionOnAbort: () => job.interruptingPreserveSession,
          authorizeAttempt: this.lifecycleHooks?.authorizeAttempt,
        };
        let attemptSeqStart = job.lastSeq;
        let outcome = await runPreparedJob(
          job,
          activePrep,
          this.env,
          runOptions,
        );
        bestFailedSameWorkerSession = recordFailedAttemptSession(
          job,
          outcome,
          attemptSeqStart,
          bestFailedSameWorkerSession,
        );
        const maxRetries = Math.max(
          0,
          Math.min(3, prep.maxRetries ?? (prep.fallbackPrep ? 1 : 0)),
        );
        for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
          if (
            outcome.noRetryOrFallback === true ||
            outcome.isError !== true ||
            job.cancelled ||
            this.shuttingDown
          ) {
            break;
          }
          if (job.child) {
            await waitForChildExit(job.child, 3000);
          }
          if (job.cancelled || this.shuttingDown) return;

          const autoFallbackAvailable =
            !job.fallback_used && Boolean(prep.fallbackPrep);
          if (
            isNonRetryableWorkerError(outcome.error) &&
            !autoFallbackAvailable
          ) {
            break;
          }

          if (!job.fallback_used && prep.fallbackPrep) {
            let nextPrep: PreparedRun | null = null;
            try {
              nextPrep = prep.fallbackPrep(job.worktree);
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : String(error);
              job.addEvent(
                "status",
                "Fallback skipped",
                `Automatic fallback unavailable: ${reason}`,
              );
              nextPrep = null;
            }
            if (!nextPrep && isNonRetryableWorkerError(outcome.error)) break;
            if (nextPrep) {
              if (job.worktree) {
                nextPrep.worktree = job.worktree;
                nextPrep.cwd = prep.cwd;
              }
              const fallbackFrom = `${job.harness_id} · ${job.model}`;
              await this.sessionPool.evict(job.harness_id, job.session_id);
              const fbAuthError = this.lifecycleHooks?.authorizeAttempt?.(nextPrep);
              if (fbAuthError) {
                outcome = { finalOutput: job.final_output, isError: true, error: fbAuthError, exitCode: null, noRetryOrFallback: true };
                break;
              }
              job.fallback_used = true;
              job.fallback_from = fallbackFrom;
              bestFailedSameWorkerSession = null;
              job.session_id = null;
              job.addEvent(
                "status",
                "Fallback triggered",
                `Primary worker (${fallbackFrom}) failed: ${outcome.error ?? "Worker failed."}. Falling back to ${nextPrep.harness_id} · ${nextPrep.model}.`,
              );
              // Record the primary attempt's usage/backend before switching
              // the job to the fallback harness/model (Opus M3).
              job.beginNewAttempt(this.now());
              job.backend = nextPrep.backend;
              job.harness_id = nextPrep.harness_id;
              job.model = nextPrep.model;
              job.profile_id = nextPrep.profile_id;
              job.reasoning_effort = nextPrep.reasoning_effort;
              if (nextPrep.role) job.role = nextPrep.role;
              job.originSandbox = nextPrep.originSandbox ?? nextPrep.sandbox;
              job.effectiveSandbox = nextPrep.sandbox;
              this.lifecycleHooks?.onJobUpdated?.(job);
              activePrep = nextPrep;
              attemptSeqStart = job.lastSeq;
              outcome = await runPreparedJob(
                job,
                activePrep,
                this.env,
                runOptions,
              );
              bestFailedSameWorkerSession = recordFailedAttemptSession(
                job,
                outcome,
                attemptSeqStart,
                bestFailedSameWorkerSession,
              );
              if (job.isCancelled) return;
              continue;
            }
          }

          // No fallback available (or fallback already tried and retries remain):
          // retry the active worker up to maxRetries.
          if (prep.useWorktree && !job.worktree) {
            // Never retry outside isolation if worktree creation failed.
            break;
          }
          await this.sessionPool.evict(job.harness_id, job.session_id);
          const retryAuthError = this.lifecycleHooks?.authorizeAttempt?.(activePrep);
          if (retryAuthError) {
            outcome = { finalOutput: job.final_output, isError: true, error: retryAuthError, exitCode: null, noRetryOrFallback: true };
            break;
          }
          job.session_id = null;
          job.addEvent(
            "status",
            `Retry ${attempt}/${maxRetries}`,
            `Worker (${job.harness_id} · ${job.model}) failed: ${outcome.error ?? "Worker failed."}. Retrying (${attempt}/${maxRetries})…`,
          );
          job.beginNewAttempt(this.now());
          attemptSeqStart = job.lastSeq;
          outcome = await runPreparedJob(
            job,
            activePrep,
            this.env,
            runOptions,
          );
          bestFailedSameWorkerSession = recordFailedAttemptSession(
            job,
            outcome,
            attemptSeqStart,
            bestFailedSameWorkerSession,
          );
          if (job.isCancelled) return;
        }
        if (job.isCancelled) return;
        if (
          outcome.isError === true &&
          bestFailedSameWorkerSession !== null &&
          bestFailedSameWorkerSession.harnessId === job.harness_id &&
          bestFailedSameWorkerSession.model === job.model &&
          job.session_id !== bestFailedSameWorkerSession.sessionId
        ) {
          const preserved = bestFailedSameWorkerSession;
          job.setSessionId(preserved.sessionId);
          job.addEvent(
            "status",
            "Session preserved",
            `Restored earlier productive session ${preserved.sessionId} after retry failed without further progress.`,
          );
        }
        this.finishJob(job, outcome);
        this.settleJob(job);
      } catch (error) {
        if (job.status === "cancelled" || job.cancelled) return;
        const message = errorMessage(error);
        job.addEvent("error", "Worker error", message);
        this.finishJob(job, {
          finalOutput: job.final_output,
          error: message,
          isError: true,
          exitCode: null,
        });
        this.settleJob(job);
      } finally {
        if (
          job.cancelled &&
          !job.interruptingPreserveSession &&
          job.lastSpawnedChild &&
          job.lastSpawnedChild.exitCode === null &&
          job.lastSpawnedChild.signalCode === null
        ) {
          await waitForChildExit(job.lastSpawnedChild, 3000);
        }
        job.lastSpawnedChild = null;
        release?.();
        job.resolveDone();
      }
    })();
    this.activeRuns.set(job.job_id, run);
    void run.then(
      () => {
        if (this.activeRuns.get(job.job_id) === run) {
          this.activeRuns.delete(job.job_id);
        }
      },
      () => {
        if (this.activeRuns.get(job.job_id) === run) {
          this.activeRuns.delete(job.job_id);
        }
      },
    );
    return run;
  }

  async interruptJobForSteer(
    job: Job,
    reason = "Interrupted for steering.",
    options?: { preserveQueue?: boolean },
  ): Promise<boolean> {
    if (isTerminalStatus(job.status)) return true;
    const preserveQueue = options?.preserveQueue === true;
    job.interruptingPreserveSession = true;
    job.cancelled = true;
    if (!preserveQueue) {
      job.pendingFollowups = [];
    }
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? reason;
    job.addEvent("status", "Cancelled", reason);
    this.lifecycleHooks?.onJobCancelled?.(job, {
      preservingSession: true, replacing: job.replacingForSteer,
    });
    this.emitJobStateChange(job);
    job.abort();
    if (!job.liveTurnHandle && job.child) {
      terminateChild(job.child);
    }
    const active = this.activeRuns.get(job.job_id);
    if (active) {
      let settled = false;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (didSettle: boolean): void => {
          if (done) return;
          done = true;
          settled = didSettle;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => finish(false), 1800);
        timer.unref?.();
        void active.then(
          () => finish(true),
          () => finish(true),
        );
      });
      if (!settled) {
        job.interruptingPreserveSession = false;
        await this.sessionPool.evict(job.harness_id, job.session_id);
        if (job.child) terminateChild(job.child);
        return await this.awaitJobSettled(job.job_id, 2500);
      }
    }
    return await this.awaitJobSettled(job.job_id, 2500);
  }

  cancelJob(
    job: Job,
    reason?: string,
  ): { cancelled: boolean; status: JobStatus } {
    if (isTerminalStatus(job.status)) {
      return { cancelled: false, status: job.status };
    }
    job.interruptingPreserveSession = false;
    void this.sessionPool.evict(job.harness_id, job.session_id);
    const normalizedReason = reason?.trim() || "Cancelled by user.";
    const hadLiveHandle = Boolean(job.liveTurnHandle);
    const child = job.child;
    job.cancelled = true;
    job.pendingFollowups = [];
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? normalizedReason;
    job.addEvent("status", "Cancelled", normalizedReason);
    this.lifecycleHooks?.onJobCancelled?.(job, {
      preservingSession: false, replacing: job.replacingForSteer,
    });
    this.emitJobStateChange(job);
    job.abort();
    if (child && !hadLiveHandle) {
      terminateChild(child);
    } else if (child) {
      const safetyTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          terminateChild(child);
        }
      }, 80);
      safetyTimer.unref?.();
    }
    this.persistHistorySoon();
    // Tie job.done settlement to actual child exit when a run is active (H2).
    const hasLiveChild =
      Boolean(child) && child!.exitCode === null && child!.signalCode === null;
    if (!this.activeRuns.has(job.job_id) || !hasLiveChild) {
      job.resolveDone();
    }
    return { cancelled: true, status: "cancelled" };
  }

  private isWorktreeReferencedByAnyJob(worktreePath: string): boolean {
    const needle = normalizeWorktreePath(worktreePath);
    if (!needle) return false;
    const descendantPrefix = needle.endsWith("/") ? needle : `${needle}/`;
    for (const job of this.jobs.values()) {
      for (const candidate of [job.worktree, job.workdir]) {
        if (!candidate) continue;
        const norm = normalizeWorktreePath(candidate);
        if (norm && (norm === needle || norm.startsWith(descendantPrefix))) {
          return true;
        }
      }
    }
    return false;
  }

  private cleanupUnreferencedCandidateWorktrees(
    candidates: Iterable<{ worktree: string; workdir: string | null }>,
  ): void {
    const seen = new Map<string, { worktree: string; workdir: string | null }>();
    for (const c of candidates) {
      const key = normalizeWorktreePath(c.worktree);
      if (!key || seen.has(key)) continue;
      seen.set(key, c);
    }
    for (const candidate of seen.values()) {
      const wt = candidate.worktree;
      if (this.lifecycleHooks?.isWorktreePinned?.(wt)) continue;
      if (this.isWorktreeReferencedByAnyJob(wt)) continue;
      if (isWorktreeDirty(wt, candidate.workdir)) continue;
      removeTempWorktree(wt);
    }
  }

  deleteJobs(jobIds: readonly string[]): string[] {
    const removedIds: string[] = [];
    const candidateSessionIds: { sessionId: string; scope: string }[] = [];
    const candidateWorktrees: Array<{
      worktree: string;
      workdir: string | null;
    }> = [];
    for (const rawId of jobIds) {
      if (typeof rawId !== "string" || !rawId) continue;
      const jobId = rawId;
      if (removedIds.includes(jobId)) continue;
      const job = this.jobs.get(jobId);
      if (!job) continue;
      if (!isTerminalStatus(job.status) || this.activeRuns.has(jobId)) continue;
      this.jobs.delete(jobId);
      removedIds.push(jobId);
      if (job.session_id) candidateSessionIds.push({ sessionId: job.session_id, scope: sessionScope(job) });
      if (job.worktree) candidateWorktrees.push({ worktree: job.worktree, workdir: job.workdir });
    }
    this.cleanupUnreferencedCandidateWorktrees(candidateWorktrees);
    for (const { sessionId, scope } of candidateSessionIds) {
      const stillReferenced = [...this.jobs.values()].some(job => job.session_id &&
        sessionScope(job) === scope && normalizeSessionKey(job.session_id) === normalizeSessionKey(sessionId));
      if (!stillReferenced) this.sessions.delete(sessionId, scope);
    }
    this.persistHistorySoon(removedIds);
    this.flushHistory();
    return removedIds;
  }

  clearFinished(): number {
    let removed = 0;
    const removedIds: string[] = [];
    const candidateWorktrees: Array<{
      worktree: string;
      workdir: string | null;
    }> = [];
    for (const [jobId, job] of this.jobs) {
      if (isTerminalStatus(job.status) && !this.activeRuns.has(jobId)) {
        if (job.worktree) {
          candidateWorktrees.push({
            worktree: job.worktree,
            workdir: job.workdir,
          });
        }
        this.jobs.delete(jobId);
        removedIds.push(jobId);
        removed += 1;
      }
    }
    this.cleanupUnreferencedCandidateWorktrees(candidateWorktrees);
    if (removed > 0) this.persistHistorySoon(removedIds);
    return removed;
  }

  async awaitJobSettled(jobId: string, timeoutMs = 4000): Promise<boolean> {
    const boundedMs = Math.max(0, timeoutMs);
    const deadline = Date.now() + boundedMs;
    const job = this.jobs.get(jobId);
    const active = this.activeRuns.get(jobId);
    if (active) {
      let timedOut = false;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (didTimeout: boolean): void => {
          if (settled) return;
          settled = true;
          timedOut = didTimeout;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => finish(true), boundedMs);
        timer.unref?.();
        void active.then(
          () => finish(false),
          () => finish(false),
        );
      });
      if (timedOut) return false;
    }
    const child = job?.child ?? null;
    if (!child) return true;
    const remainingMs = Math.max(0, deadline - Date.now());
    await waitForChildExit(child, remainingMs);
    return child.exitCode !== null || child.signalCode !== null;
  }

  private cancelForShutdown(job: Job, reason: string): void {
    if (isTerminalStatus(job.status)) return;
    job.cancelled = true;
    job.pendingFollowups = [];
    job.abort();
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? reason;
    job.addEvent("status", "Shutdown", reason);
    this.lifecycleHooks?.onJobCancelled?.(job, {
      preservingSession: false, replacing: job.replacingForSteer,
    });
    this.emitJobStateChange(job);
    job.resolveDone();
    if (job.child) terminateChild(job.child);
    this.persistHistorySoon();
  }

  shutdown(): void {
    const reason = "Interrupted by server shutdown / reload.";
    this.shuttingDown = true;
    for (const job of this.jobs.values()) {
      job.pendingFollowups = [];
    }
    for (const job of this.jobs.values()) {
      this.cancelForShutdown(job, reason);
    }
    void this.sessionPool.closeAll();
    retryTempCleanup();
  }

  async shutdownAndWait(timeoutMs = 2500): Promise<void> {
    const reason = "Interrupted by server shutdown / reload.";
    const activeRuns = [...this.activeRuns.values()];
    const children: ChildProcess[] = [];
    for (const job of this.jobs.values()) {
      if (job.child) children.push(job.child);
    }
    this.shuttingDown = true;
    for (const job of this.jobs.values()) {
      job.pendingFollowups = [];
    }
    for (const job of this.jobs.values()) {
      this.cancelForShutdown(job, reason);
    }
    const poolClose = this.sessionPool.closeAll(timeoutMs);
    this.flushHistory();
    const live = children.filter(
      (child) => child.exitCode === null && child.signalCode === null,
    );
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const tasks: Array<Promise<unknown>> = [
      poolClose.then(
        () => undefined,
        () => undefined,
      ),
      ...activeRuns.map((run) => run.then(() => undefined, () => undefined)),
      ...live.map((child) =>
        waitForChildExit(child, Math.max(0, deadline - Date.now())),
      ),
    ];
    if (tasks.length === 0) return;
    const boundedMs = Math.max(0, timeoutMs);
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, boundedMs);
      timer.unref?.();
      void Promise.all(tasks).then(finish, finish);
    });
    retryTempCleanup();
  }

  private settleJob(job: Job): void {
    this.lifecycleHooks?.onJobSettled?.(job, {
      hasPendingFollowup: job.pendingFollowups.length > 0,
      replacing: job.replacingForSteer,
    });
    this.notifyJobTerminal(job);
  }

  private notifyJobTerminal(job: Job): void {
    if (this.shuttingDown) return;
    if (job.status !== "done" && job.status !== "error") return;
    if (job.pendingFollowups.length === 0) return;
    try {
      this.onJobTerminal?.(job);
    } catch (error) {
      job.pendingFollowups = [];
      job.addEvent(
        "error",
        "Follow-up skipped",
        `Queued follow-up skipped: ${errorMessage(error)}`,
      );
    }
  }

  private finishJob(job: Job, outcome: RunOutcome): void {
    if (job.status === "cancelled") return;
    job.finished_at_ms = this.now();
    job.final_output = outcome.finalOutput;
    job.exit_code = outcome.exitCode;
    if (outcome.isError) {
      job.status = "error";
      job.error = outcome.error || outcome.finalOutput || "Worker failed.";
      job.addEvent("status", "Failed", job.error);
    } else {
      job.status = "done";
      job.error = null;
      const elapsed = job.summary().elapsed_seconds;
      job.addEvent("status", "Completed", `Completed in ${elapsed}s.`);
    }
    this.emitJobStateChange(job);
    this.persistHistorySoon();
  }

  private collectProtectedChainIds(extra?: ReadonlySet<string>): Set<string> {
    const protectedIds = new Set<string>(extra);
    for (const job of this.jobs.values()) {
      if (!isTerminalStatus(job.status) || this.activeRuns.has(job.job_id)) {
        let cursor: Job | undefined = job;
        let hops = 0;
        while (cursor && hops < 64) {
          protectedIds.add(cursor.job_id);
          cursor = cursor.steered_from_job_id
            ? this.jobs.get(cursor.steered_from_job_id)
            : undefined;
          hops += 1;
        }
      }
    }
    return protectedIds;
  }

  private pruneForNewJob(extraProtected?: ReadonlySet<string>): void {
    if (this.jobs.size < this.maxStoredJobs) return;
    const protectedIds = this.collectProtectedChainIds(extraProtected);
    const finished = [...this.jobs.values()]
      .filter(
        (job) =>
          isTerminalStatus(job.status) &&
          !this.activeRuns.has(job.job_id) &&
          !protectedIds.has(job.job_id),
      )
      .sort((a, b) => {
        const aFinished = a.finished_at_ms ?? a.started_at_ms;
        const bFinished = b.finished_at_ms ?? b.started_at_ms;
        return aFinished - bFinished;
      });
    const prunedWorktrees: Array<{
      worktree: string;
      workdir: string | null;
    }> = [];
    for (const job of finished) {
      if (this.jobs.size < this.maxStoredJobs) break;
      if (job.worktree) {
        prunedWorktrees.push({
          worktree: job.worktree,
          workdir: job.workdir,
        });
      }
      this.jobs.delete(job.job_id);
    }
    this.cleanupUnreferencedCandidateWorktrees(prunedWorktrees);
    if (this.jobs.size >= this.maxStoredJobs) {
      throw new Error(
        "Job queue is full. Wait for a job to finish before retrying.",
      );
    }
  }
}

export type { SandboxMode };
