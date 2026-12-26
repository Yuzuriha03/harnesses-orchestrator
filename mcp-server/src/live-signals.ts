import fs from "node:fs";
import path from "node:path";
import type { JobStatus } from "./types.ts";
import { atomicWriteFileSync } from "./user-config.ts";
import { clipText } from "./util.ts";
import { redactTextSecrets } from "./history.ts";

export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isLostSignal(status: unknown, pid: unknown): boolean {
  return (status === "running" || status === "queued") &&
    typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid);
}

function isTerminalJobStatus(status: JobStatus): boolean {
  return status === "done" || status === "error" || status === "cancelled";
}

export const LIVE_SIGNALS_DIRNAME = "live";
const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_SIGNAL_FILES = 200;
const SIGNAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface LiveJobSignal {
  job_id: string;
  conversation_id?: string | null;
  status: JobStatus;
  terminal: boolean;
  agent_name: string | null;
  label: string | null;
  backend: string;
  model: string;
  session_id: string | null;
  worktree: string | null;
  elapsed_seconds: number;
  started_at_ms: number;
  finished_at_ms: number | null;
  updated_at_ms: number;
  last_activity: string;
  error: string | null;
  server_pid?: number;
}

export interface LiveSignalJobLike {
  job_id: string;
  conversation_id?: string | null;
  status: JobStatus;
  agent_name: string | null;
  label: string | null;
  backend: string;
  model: string;
  session_id: string | null;
  worktree: string | null;
  started_at_ms: number;
  finished_at_ms: number | null;
  last_activity: string;
  error: string | null;
  summary: () => { elapsed_seconds: number };
}

export function isSafeJobId(jobId: string): boolean {
  return SAFE_JOB_ID_RE.test(jobId);
}

export interface LiveSignalStoreOptions {
  dir: string;
  redactSecrets?: () => string[];
  now?: () => number;
}

export class LiveSignalStore {
  readonly dir: string;
  private redactSecrets?: () => string[];
  private readonly now: () => number;
  private writesSincePrune = 0;

  constructor(options: LiveSignalStoreOptions) {
    this.dir = path.resolve(options.dir);
    this.redactSecrets = options.redactSecrets;
    this.now = options.now ?? (() => Date.now());
  }

  setRedactionSecretsProvider(fn: (() => string[]) | undefined): void {
    this.redactSecrets = fn;
  }

  signalPath(jobId: string): string | null {
    if (!isSafeJobId(jobId)) return null;
    return path.join(this.dir, `${jobId}.json`);
  }

  writeJob(job: LiveSignalJobLike): void {
    const filePath = this.signalPath(job.job_id);
    if (!filePath) return;
    try {
      const secrets = this.redactSecrets?.() ?? [];
      const safeActivity = clipText(
        redactTextSecrets(job.last_activity || "", secrets),
        240,
      );
      const safeError = job.error
        ? clipText(redactTextSecrets(job.error, secrets), 400)
        : null;
      const payload: LiveJobSignal = {
        job_id: job.job_id,
        conversation_id: job.conversation_id ?? null,
        status: job.status,
        terminal: isTerminalJobStatus(job.status),
        agent_name: job.agent_name ?? null,
        label: job.label ?? null,
        backend: job.backend,
        model: job.model,
        session_id: job.session_id ?? null,
        worktree: job.worktree ?? null,
        elapsed_seconds: job.summary().elapsed_seconds,
        started_at_ms: job.started_at_ms,
        finished_at_ms: job.finished_at_ms ?? null,
        updated_at_ms: this.now(),
        last_activity: safeActivity,
        error: safeError,
        server_pid: process.pid,
      };
      atomicWriteFileSync(filePath, `${JSON.stringify(payload)}\n`);
      this.writesSincePrune += 1;
      if (this.writesSincePrune >= 25) {
        this.writesSincePrune = 0;
        this.pruneStale();
      }
    } catch {
      // Best-effort IPC signal; never disrupt worker execution.
    }
  }

  pruneStale(): void {
    try {
      if (!fs.existsSync(this.dir)) return;
      const entries = fs
        .readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith(".json") &&
          (!d.name.startsWith(".") || d.name.startsWith(".hook-state-")));
      if (entries.length === 0) return;
      const cutoff = this.now() - SIGNAL_TTL_MS;
      const dated: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const entry of entries) {
        const filePath = path.join(this.dir, entry.name);
        try {
          const stat = fs.statSync(filePath);
          if (stat.mtimeMs < cutoff) {
            fs.rmSync(filePath, { force: true });
          } else if (!entry.name.startsWith(".")) {
            dated.push({ filePath, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // Ignore races with concurrent writers/cleanups.
        }
      }
      if (dated.length > MAX_SIGNAL_FILES) {
        dated.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = dated.length - MAX_SIGNAL_FILES;
        for (const { filePath } of dated.slice(0, excess)) {
          try {
            fs.rmSync(filePath, { force: true });
          } catch {
            // Ignore races.
          }
        }
      }
    } catch {
      // Best-effort cleanup.
    }
  }
}
