import fs from "node:fs";
import path from "node:path";
import type {
  Backend,
  JobStatus,
  SandboxMode,
  StreamEvent,
  TokenUsage,
  TransportMode,
} from "./types.ts";
import { atomicWriteFileSync } from "./user-config.ts";
import { clipText } from "./util.ts";

export const HISTORY_FILENAME = "history.json";
export const MAX_HISTORY_JOBS = 50;
export const MAX_HISTORY_PROMPT_CHARS = 4000;
export const MAX_HISTORY_OUTPUT_CHARS = 8000;
export const MAX_HISTORY_ERROR_CHARS = 4000;
export const MAX_HISTORY_EVENTS = 50;
export const MAX_HISTORY_EVENT_TEXT_CHARS = 1000;

export interface AttemptUsageRecord {
  backend: Backend;
  harness_id: string;
  model: string;
  usage: TokenUsage;
}

export interface JobSnapshot {
  job_id: string;
  label: string | null;
  backend: Backend;
  harness_id: string;
  model: string;
  profile_id?: string;
  reasoning_effort: string | null;
  status: JobStatus;
  workdir: string | null;
  worktree: string | null;
  session_id: string | null;
  prompt_preview: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  elapsed_seconds: number;
  event_count: number;
  last_activity: string;
  usage: TokenUsage | null;
  final_attempt_usage?: TokenUsage | null;
  prior_attempts?: AttemptUsageRecord[];
  prompt: string;
  final_output: string | null;
  error: string | null;
  events?: StreamEvent[];
  pending_followups?: number;
  steered_to_job_id?: string | null;
  steered_from_job_id?: string | null;
  last_event_at_ms?: number;
  fallback_used?: boolean;
  fallback_from?: string | null;
  context_files?: string[];
  conversation_id?: string | null;
  conversation_title?: string | null;
  role?: "execution" | "advisor" | null;
  agent_name?: string | null;
  origin_sandbox?: SandboxMode;
  effective_sandbox?: SandboxMode;
  origin_worktree?: boolean;
  run_started_at_ms?: number | null;
  first_token_at_ms?: number | null;
  generation_ms?: number | null;
  transport?: TransportMode | null;
  steered_live_count?: number;
  checkpoint?: boolean;
  transcript_source?: "cli" | "plugin";
}

export function truncateHistoryText(
  text: string | null | undefined,
  maxChars: number,
): string | null {
  if (text === null || text === undefined) return null;
  if (text.length <= maxChars) return text;
  const suffix = "\n…[truncated]";
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export function truncateSnapshot(snapshot: JobSnapshot): JobSnapshot {
  return {
    ...snapshot,
    prompt: clipText(snapshot.prompt ?? "", MAX_HISTORY_PROMPT_CHARS),
    final_output: truncateHistoryText(
      snapshot.final_output,
      MAX_HISTORY_OUTPUT_CHARS,
    ),
    error: truncateHistoryText(snapshot.error, MAX_HISTORY_ERROR_CHARS),
    events: snapshot.events
      ? snapshot.events.slice(-MAX_HISTORY_EVENTS).map((event) => ({
          ...event,
          text: clipText(event.text ?? "", MAX_HISTORY_EVENT_TEXT_CHARS),
        }))
      : undefined,
  };
}

function isSnapshotLike(value: unknown): value is JobSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.job_id === "string" &&
    typeof record.backend === "string" &&
    typeof record.model === "string" &&
    typeof record.status === "string" &&
    typeof record.started_at_ms === "number"
  );
}

const REDACTED_SECRET = "[REDACTED]";

const SECRET_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj|live|test|svcacct)-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])gh[pou]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9])Bearer [A-Za-z0-9._-]{16,}/g,
];

const UNREDACTED_ID_KEYS = new Set<string>([
  "job_id",
  "session_id",
  "worktree",
  "harness_id",
  "profile_id",
  "parent_job_id",
  "interrupted_job_id",
  "steered_to_job_id",
  "steered_from_job_id",
  "conversation_id",
]);

function redactPatterns(text: string): string {
  if (!text) return text;
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    const fresh = new RegExp(pattern.source, pattern.flags);
    result = result.replace(fresh, REDACTED_SECRET);
  }
  return result;
}

function redactString(text: string, secrets: readonly string[]): string {
  if (!text) return text;
  let result = redactPatterns(text);
  for (const secret of secrets) {
    if (!secret) continue;
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED_SECRET);
    }
    if (/[\n\r"\\]/.test(secret)) {
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped && escaped !== secret && result.includes(escaped)) {
        result = result.split(escaped).join(REDACTED_SECRET);
      }
    }
  }
  return result;
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, secrets));
  }
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNREDACTED_ID_KEYS.has(key) && typeof entry === "string") {
        result[key] = entry;
      } else {
        result[key] = redactValue(entry, secrets);
      }
    }
    return result;
  }
  return value;
}

function orderSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))]
    .sort((a, b) => b.length - a.length);
}

export function redactTextSecrets(
  text: string,
  secrets: readonly string[],
): string {
  const ordered = orderSecrets(secrets);
  return redactString(text, ordered);
}

export function redactValueSecrets<T>(
  value: T,
  secrets: readonly string[],
): T {
  const ordered = orderSecrets(secrets);
  return redactValue(value, ordered) as T;
}

export function redactSnapshotSecrets(
  snapshot: JobSnapshot,
  secrets: readonly string[],
): JobSnapshot {
  const ordered = orderSecrets(secrets);
  return redactValue(snapshot, ordered) as JobSnapshot;
}

function sanitizeSnapshot(
  snapshot: JobSnapshot,
  secrets: readonly string[],
  persistThinking: boolean,
): JobSnapshot {
  const sanitized = truncateSnapshot(redactSnapshotSecrets(snapshot, secrets));
  if (!persistThinking && Array.isArray(sanitized.events)) {
    return {
      ...sanitized,
      events: sanitized.events.filter((event) => event.kind !== "thinking"),
    };
  }
  return sanitized;
}

function snapshotRecency(snapshot: JobSnapshot): number {
  return snapshot.finished_at_ms ?? snapshot.started_at_ms;
}

export interface HistoryStoreOptions {
  path: string;
  maxEntries?: number;
  debounceMs?: number;
  isEnabled?: () => boolean;
  redactSecrets?: () => string[];
  persistThinking?: () => boolean;
}

const HISTORY_LOCK_STALE_MS = 5000;

function acquireHistoryLock(lockPath: string): boolean {
  const dir = path.dirname(lockPath);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    // ignore
  }
  const deadline = Date.now() + 250;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code)
          : "";
      if (code !== "EEXIST") return false;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > HISTORY_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return false;
      const pauseUntil = Date.now() + 10;
      while (Date.now() < pauseUntil) {
        // brief spin wait for concurrent history writer
      }
    }
  }
}

function releaseHistoryLock(lockPath: string): void {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore lock cleanup failures
  }
}

export class HistoryStore {
  readonly path: string;
  readonly maxEntries: number;
  readonly debounceMs: number;
  private pending: JobSnapshot[] | null = null;
  private pendingRemoved = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private isEnabled: (() => boolean) | undefined;
  private redactSecrets: (() => string[]) | undefined;
  private persistThinking: (() => boolean) | undefined;

  constructor(options: HistoryStoreOptions) {
    this.path = options.path;
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_HISTORY_JOBS);
    this.debounceMs = Math.max(0, options.debounceMs ?? 75);
    this.isEnabled = options.isEnabled;
    this.redactSecrets = options.redactSecrets;
    this.persistThinking = options.persistThinking;
  }

  setEnabledPredicate(fn: (() => boolean) | undefined): void {
    this.isEnabled = fn;
  }

  setRedactionSecretsProvider(fn: (() => string[]) | undefined): void {
    this.redactSecrets = fn;
  }

  setPersistThinkingProvider(fn: (() => boolean) | undefined): void {
    this.persistThinking = fn;
  }

  private secrets(): string[] {
    try {
      return this.redactSecrets?.() ?? [];
    } catch {
      return [];
    }
  }

  private shouldPersistThinking(): boolean {
    try {
      return this.persistThinking?.() === true;
    } catch {
      return false;
    }
  }

  private readExisting(): JobSnapshot[] {
    if (!fs.existsSync(this.path)) return [];
    try {
      const text = fs.readFileSync(this.path, "utf8");
      const parsed: unknown = JSON.parse(text);
      const jobs = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as Record<string, unknown>).jobs)
          ? ((parsed as Record<string, unknown>).jobs as unknown[])
          : [];
      return jobs.filter(isSnapshotLike);
    } catch {
      return [];
    }
  }

  private rewriteSanitizedHistory(snapshots: JobSnapshot[]): void {
    const payload = {
      version: 1,
      updated_at_ms: Date.now(),
      jobs: snapshots,
    };
    const lockPath = `${this.path}.lock`;
    const acquiredLock = acquireHistoryLock(lockPath);
    try {
      atomicWriteFileSync(this.path, `${JSON.stringify(payload)}\n`);
    } catch {
      // History persistence must never crash startup/loading.
    } finally {
      if (acquiredLock) releaseHistoryLock(lockPath);
    }
  }

  load(): JobSnapshot[] {
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    const rawSnapshots = this.readExisting();
    let changed = false;
    const sanitized = rawSnapshots.map((snapshot) => {
      const next = sanitizeSnapshot(snapshot, secrets, persistThinking);
      if (JSON.stringify(next) !== JSON.stringify(snapshot)) changed = true;
      return next;
    });
    const loaded = sanitized
      .sort((a, b) => snapshotRecency(b) - snapshotRecency(a))
      .slice(0, this.maxEntries);
    if (rawSnapshots.length > this.maxEntries) changed = true;
    if (changed) this.rewriteSanitizedHistory(loaded);
    return loaded;
  }

  schedule(snapshots: JobSnapshot[], removedJobIds: string[] = []): void {
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    this.pending = snapshots
      .map((snapshot) => sanitizeSnapshot(snapshot, secrets, persistThinking))
      .sort((a, b) => snapshotRecency(b) - snapshotRecency(a))
      .slice(0, this.maxEntries);
    for (const id of removedJobIds) {
      if (id) this.pendingRemoved.add(id);
    }
    for (const snapshot of this.pending) {
      this.pendingRemoved.delete(snapshot.job_id);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const pending = this.pending;
    const removed = this.pendingRemoved;
    this.pending = null;
    this.pendingRemoved = new Set();
    // Recheck inside flush so disabling persistence drops already-queued writes.
    if (this.isEnabled && !this.isEnabled()) return;
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    const lockPath = `${this.path}.lock`;
    const acquiredLock = acquireHistoryLock(lockPath);
    try {
      const byId = new Map<string, JobSnapshot>();
      for (const existing of this.readExisting()) {
        byId.set(existing.job_id, existing);
      }
      for (const id of removed) {
        byId.delete(id);
      }
      for (const snapshot of pending) {
        byId.set(snapshot.job_id, snapshot);
      }
      const jobs = [...byId.values()]
        .map((snapshot) => sanitizeSnapshot(snapshot, secrets, persistThinking))
        .sort((a, b) => snapshotRecency(b) - snapshotRecency(a))
        .slice(0, this.maxEntries);
      const payload = {
        version: 1,
        updated_at_ms: Date.now(),
        jobs,
      };
      try {
        atomicWriteFileSync(this.path, `${JSON.stringify(payload)}\n`);
      } catch {
        // History persistence must never crash the worker pool.
      }
    } finally {
      if (acquiredLock) releaseHistoryLock(lockPath);
    }
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.pendingRemoved = new Set();
    try {
      fs.rmSync(this.path, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}
