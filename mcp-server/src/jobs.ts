import { randomBytes } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type {
  Backend,
  EventKind,
  JobDetail,
  JobStatus,
  JobSummary,
  PreparedRun,
  RunOutcome,
  SandboxMode,
  StreamEvent,
  StreamSink,
} from "./types.ts";
import {
  getMaxWorkers,
  MAX_ACTIVITY_CHARS,
  MAX_EVENT_TEXT_CHARS,
  MAX_EVENTS_PER_JOB,
  MAX_STORED_JOBS,
  PROMPT_PREVIEW_CHARS,
} from "./config.ts";
import { Semaphore, type ReleaseFn } from "./semaphore.ts";
import { SessionStore } from "./sessions.ts";
import { terminateChild, waitForChildExit } from "./process-utils.ts";
import { runPreparedJob } from "./runner.ts";
import { clipText, errorMessage, singleLine } from "./util.ts";

export function isTerminalStatus(status: JobStatus): boolean {
  return status === "done" || status === "error" || status === "cancelled";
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
  model: string;
  reasoning_effort: string | null;
  workdir: string | null;
  worktree: string | null;
  order: number;
  now: () => number;
  onSession?: (sessionId: string) => void;
}

export class Job implements StreamSink {
  readonly job_id: string;
  readonly prompt: string;
  readonly label: string | null;
  readonly backend: Backend;
  readonly model: string;
  readonly reasoning_effort: string | null;
  readonly workdir: string | null;
  readonly order: number;

  worktree: string | null;
  status: JobStatus = "queued";
  session_id: string | null = null;
  started_at_ms: number;
  finished_at_ms: number | null = null;
  final_output: string | null = null;
  error: string | null = null;
  exit_code: number | null = null;
  events: StreamEvent[] = [];
  lastSeq = 0;
  last_activity = "queued";
  child: ChildProcess | null = null;
  cancelled = false;

  readonly done: Promise<void>;
  private resolveDoneFn: () => void;
  private readonly now: () => number;
  private readonly onSession: ((sessionId: string) => void) | undefined;
  private readonly cancelController = new AbortController();

  constructor(params: JobParams) {
    this.job_id = params.job_id;
    this.prompt = params.prompt;
    this.label = params.label;
    this.backend = params.backend;
    this.model = params.model;
    this.reasoning_effort = params.reasoning_effort;
    this.workdir = params.workdir;
    this.worktree = params.worktree;
    this.order = params.order;
    this.now = params.now;
    this.onSession = params.onSession;
    this.started_at_ms = params.now();
    this.done = new Promise<void>((resolve) => {
      this.resolveDoneFn = resolve;
    });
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
    const clipped = clipText(text ?? "", MAX_EVENT_TEXT_CHARS);
    this.lastSeq += 1;
    const event: StreamEvent = {
      seq: this.lastSeq,
      ts_ms: this.now(),
      kind,
      title: safeTitle,
      text: clipped,
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS_PER_JOB) {
      this.events.splice(0, this.events.length - MAX_EVENTS_PER_JOB);
    }
    this.last_activity = makeActivity(safeTitle, clipped);
  }

  updateActivity(text: string): void {
    const clean = singleLine(text);
    if (!clean) return;
    this.last_activity =
      clean.length <= MAX_ACTIVITY_CHARS
        ? clean
        : `${clean.slice(0, MAX_ACTIVITY_CHARS - 1)}…`;
  }

  setSessionId(sessionId: string): void {
    const id = sessionId.trim();
    if (!id || id === this.session_id) return;
    this.session_id = id;
    this.onSession?.(id);
  }

  setChild(child: ChildProcess): void {
    this.child = child;
  }

  summary(now: number = this.now()): JobSummary {
    const endMs = this.finished_at_ms ?? now;
    const elapsedSeconds = Math.max(0, (endMs - this.started_at_ms) / 1000);
    return {
      job_id: this.job_id,
      label: this.label,
      backend: this.backend,
      model: this.model,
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
    };
  }

  detail(now: number = this.now()): JobDetail {
    return {
      ...this.summary(now),
      prompt: this.prompt,
      final_output: this.final_output,
      error: this.error,
    };
  }
}

export interface JobManagerOptions {
  maxWorkers?: number;
  maxStoredJobs?: number;
  sessions?: SessionStore;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface CreateJobParams {
  prompt: string;
  label: string | null;
  backend: Backend;
  model: string;
  reasoning_effort: string | null;
  workdir: string | null;
  worktree?: string | null;
}

export class JobManager {
  readonly jobs = new Map<string, Job>();
  readonly semaphore: Semaphore;
  readonly sessions: SessionStore;
  readonly maxWorkers: number;
  readonly maxStoredJobs: number;

  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;
  private orderCounter = 0;

  constructor(options: JobManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.maxWorkers = options.maxWorkers ?? getMaxWorkers(this.env);
    this.semaphore = new Semaphore(this.maxWorkers);
    this.sessions = options.sessions ?? new SessionStore();
    this.maxStoredJobs = Math.max(1, options.maxStoredJobs ?? MAX_STORED_JOBS);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.jobs.size;
  }

  get(jobId: string): Job | undefined {
    return this.jobs.get(jobId);
  }

  listSummaries(now: number = this.now()): JobSummary[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.order - a.order)
      .map((job) => job.summary(now));
  }

  createJob(params: CreateJobParams): Job {
    this.pruneForNewJob();
    const jobId = randomBytes(6).toString("hex");
    const order = ++this.orderCounter;
    const job = new Job({
      job_id: jobId,
      prompt: params.prompt,
      label: params.label,
      backend: params.backend,
      model: params.model,
      reasoning_effort: params.reasoning_effort,
      workdir: params.workdir,
      worktree: params.worktree ?? null,
      order,
      now: this.now,
      onSession: (sessionId) => {
        this.sessions.set(sessionId, {
          backend: job.backend,
          model: job.model,
        });
      },
    });
    const effortNote = job.reasoning_effort ? ` · ${job.reasoning_effort}` : "";
    job.addEvent(
      "status",
      "Queued",
      `Waiting for a worker slot (${job.backend} · ${job.model}${effortNote}).`,
    );
    this.jobs.set(jobId, job);
    return job;
  }

  startJob(job: Job, prep: PreparedRun): Promise<void> {
    const run = async (): Promise<void> => {
      let release: ReleaseFn | null = null;
      try {
        release = await this.semaphore.acquire(job.cancelSignal);
        if (job.status !== "queued" || job.cancelled) return;
        if (prep.prepareWorkspace) {
          const workspace = prep.prepareWorkspace();
          prep.worktree = workspace.worktree;
          prep.cwd = workspace.cwd;
          job.worktree = workspace.worktree;
        }
        job.status = "running";
        const effortNote = prep.reasoning_effort
          ? ` · effort ${prep.reasoning_effort}`
          : "";
        job.addEvent(
          "status",
          "Started",
          `Running ${prep.backend} worker (${prep.model}${effortNote}).`,
        );
        const outcome = await runPreparedJob(job, prep, this.env);
        if (job.status === "cancelled") return;
        this.finishJob(job, outcome);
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
      } finally {
        release?.();
        job.resolveDone();
      }
    };
    return run();
  }

  cancelJob(job: Job): { cancelled: boolean; status: JobStatus } {
    if (isTerminalStatus(job.status)) {
      return { cancelled: false, status: job.status };
    }
    job.cancelled = true;
    job.abort();
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? "Cancelled by user.";
    job.addEvent("status", "Cancelled", "Job cancelled by user.");
    const child = job.child;
    if (child) terminateChild(child);
    job.resolveDone();
    return { cancelled: true, status: "cancelled" };
  }

  clearFinished(): number {
    let removed = 0;
    for (const [jobId, job] of this.jobs) {
      if (isTerminalStatus(job.status)) {
        this.jobs.delete(jobId);
        removed += 1;
      }
    }
    return removed;
  }

  shutdown(): void {
    for (const job of this.jobs.values()) {
      if (isTerminalStatus(job.status)) continue;
      job.cancelled = true;
      job.abort();
      job.status = "cancelled";
      job.finished_at_ms = this.now();
      job.resolveDone();
      if (job.child) terminateChild(job.child);
    }
  }

  async shutdownAndWait(timeoutMs = 2500): Promise<void> {
    const children: ChildProcess[] = [];
    for (const job of this.jobs.values()) {
      if (job.child) children.push(job.child);
    }
    this.shutdown();
    const live = children.filter(
      (child) => child.exitCode === null && child.signalCode === null,
    );
    if (live.length === 0) return;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    await Promise.all(
      live.map((child) =>
        waitForChildExit(child, Math.max(0, deadline - Date.now())),
      ),
    );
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
  }

  private pruneForNewJob(): void {
    if (this.jobs.size < this.maxStoredJobs) return;
    const finished = [...this.jobs.values()]
      .filter((job) => isTerminalStatus(job.status))
      .sort((a, b) => {
        const aFinished = a.finished_at_ms ?? a.started_at_ms;
        const bFinished = b.finished_at_ms ?? b.started_at_ms;
        return aFinished - bFinished;
      });
    for (const job of finished) {
      if (this.jobs.size < this.maxStoredJobs) break;
      this.jobs.delete(job.job_id);
    }
    if (this.jobs.size >= this.maxStoredJobs) {
      throw new Error(
        "Job queue is full. Wait for a job to finish before retrying.",
      );
    }
  }
}

export type { SandboxMode };
