import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type {
  BidirectionalProtocol,
  PreparedRun,
  SandboxMode,
  TokenUsage,
} from "../types.ts";
import {
  spawnProcess,
  terminateChild,
  terminateProcessGroup,
  waitForChildExit,
} from "../process-utils.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";

export const MAX_LINE_BYTES = 4 * 1024 * 1024;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

export function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

export function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function realpathOrResolve(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function resolveRealTarget(
  candidate: string,
  cwd: string,
): string | null {
  const absolute = path.resolve(cwd, candidate);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return suffix.length > 0
        ? path.join(real, ...suffix.reverse())
        : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

export function isPathInsideRealCwd(
  realCwd: string,
  resolvedTarget: string,
): boolean {
  const from = process.platform === "win32" ? realCwd.toLowerCase() : realCwd;
  const to =
    process.platform === "win32"
      ? resolvedTarget.toLowerCase()
      : resolvedTarget;
  const relative = path.relative(from, to);
  if (!relative) return true;
  if (path.isAbsolute(relative)) return false;
  if (relative === "..") return false;
  if (relative.startsWith(`..${path.sep}`)) return false;
  if (relative.startsWith("../") || relative.startsWith("..\\")) {
    return false;
  }
  return true;
}

export function isPathInsideCwd(cwd: string, candidate: string): boolean {
  if (!candidate) return false;
  const realCwd = realpathOrResolve(cwd);
  const resolved = resolveRealTarget(candidate, cwd);
  if (!resolved) return false;
  return isPathInsideRealCwd(realCwd, resolved);
}

/**
 * LF-only UTF-8 line reader. Unlike node:readline this never splits on
 * U+2028/U+2029, and bounds a single unterminated line to 4MB.
 */
export class LfLineReader {
  private readonly stream: Readable;
  private readonly onLine: (line: string) => void;
  private readonly maxLineBytes: number;
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private overflowing = false;
  private disposed = false;

  constructor(
    stream: Readable,
    onLine: (line: string) => void,
    options?: { maxLineBytes?: number },
  ) {
    this.stream = stream;
    this.onLine = onLine;
    this.maxLineBytes = Math.max(1024, options?.maxLineBytes ?? MAX_LINE_BYTES);
    this.stream.on("data", this.handleData);
    this.stream.on("end", this.handleEnd);
    this.stream.on("close", this.handleEnd);
    this.stream.on("error", this.handleError);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stream.off("data", this.handleData);
    this.stream.off("end", this.handleEnd);
    this.stream.off("close", this.handleEnd);
    this.stream.off("error", this.handleError);
  }

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.disposed) return;
    let text: string;
    if (typeof chunk === "string") {
      text = chunk;
    } else {
      text = this.decoder.write(chunk);
    }
    this.ingest(text);
  };

  private readonly handleEnd = (): void => {
    if (this.disposed) return;
    const tail = this.decoder.end();
    if (tail) this.ingest(tail);
    if (this.buffer.length > 0 && !this.overflowing) {
      const line = this.buffer;
      this.buffer = "";
      this.emitLine(line);
    }
    this.buffer = "";
    this.overflowing = false;
  };

  private readonly handleError = (): void => {
    // Stream errors are surfaced by the owning child process.
  };

  private ingest(text: string): void {
    if (!text) return;
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) {
        this.appendRemainder(text.slice(start));
        return;
      }
      const part = text.slice(start, nl);
      if (this.overflowing) {
        this.overflowing = false;
        this.buffer = "";
        start = nl + 1;
        continue;
      }
      const joined = this.buffer + part;
      this.buffer = "";
      if (this.byteLength(joined) > this.maxLineBytes) {
        start = nl + 1;
        continue;
      }
      this.emitLine(joined);
      start = nl + 1;
    }
  }

  private appendRemainder(text: string): void {
    if (!text) return;
    if (this.overflowing) return;
    if (this.byteLength(this.buffer) + this.byteLength(text) > this.maxLineBytes) {
      this.buffer = "";
      this.overflowing = true;
      return;
    }
    this.buffer += text;
  }

  private byteLength(text: string): number {
    if (text.length <= this.maxLineBytes) {
      // Fast path: char count is a lower bound on byte length.
      if (text.length < 1024) return text.length;
      return Buffer.byteLength(text, "utf8");
    }
    return Buffer.byteLength(text, "utf8");
  }

  private emitLine(raw: string): void {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    try {
      this.onLine(line);
    } catch {
      // Consumer callbacks must never tear down the line reader.
    }
  }

  end(): void {
    this.handleEnd();
    this.dispose();
  }
}

export class StdioChild {
  readonly child: ChildProcess;
  readonly protocol: BidirectionalProtocol;
  stderrText = "";
  spawnError: Error | null = null;
  exited = false;
  processExited = false;
  exitCode: number | null = null;
  exitSignal: NodeJS.Signals | null = null;
  onLine: ((line: string) => void) | null = null;
  onExit:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | null = null;

  private readonly reader: LfLineReader;
  private readonly exitWaiters = new Set<() => void>();
  private closePromise: Promise<void> | null = null;

  constructor(
    command: string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      protocol: BidirectionalProtocol;
    },
  ) {
    if (!command || command.length === 0 || !command[0]) {
      throw new Error("Cannot spawn a bidirectional session with an empty command.");
    }
    this.protocol = options.protocol;
    this.child = spawnProcess(command, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdin?.on("error", () => {});
    this.child.stdout?.on("error", () => {});
    this.child.stderr?.on("error", () => {});

    const stdout = this.child.stdout;
    if (stdout) {
      this.reader = new LfLineReader(stdout, (line) => {
        this.onLine?.(line);
      });
    } else {
      // Shouldn't happen with stdio pipe, but keep a harmless reader.
      this.reader = new LfLineReader(
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        { on() {}, off() {} } as unknown as Readable,
        () => {},
      );
    }

    this.child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrText = (this.stderrText + text).slice(-65536);
    });

    this.child.on("error", (error: Error) => {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      if (!this.child.pid) this.finalize();
    });
    this.child.on("exit", (code, signal) => {
      this.processExited = true;
      this.exitCode = code ?? null;
      this.exitSignal = signal ?? null;
      this.notifyExitWaiters();
    });
    this.child.on("close", (code, signal) => {
      this.processExited = true;
      if (this.exitCode === null && code !== null && code !== undefined) {
        this.exitCode = code;
      }
      if (this.exitSignal === null && signal) {
        this.exitSignal = signal;
      }
      this.finalize();
    });
  }

  private notifyExitWaiters(): void {
    for (const waiter of [...this.exitWaiters]) {
      this.exitWaiters.delete(waiter);
      try {
        waiter();
      } catch {
        // ignore
      }
    }
  }

  private finalize(): void {
    if (this.exited) return;
    this.exited = true;
    if (this.exitCode === null && typeof this.child.exitCode === "number") {
      this.exitCode = this.child.exitCode;
    }
    if (this.exitSignal === null && this.child.signalCode) {
      this.exitSignal = this.child.signalCode;
    }
    try {
      this.reader.end();
    } catch {
      // ignore
    }
    try {
      this.child.stdin?.destroy();
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
    } catch {
      // ignore
    }
    this.notifyExitWaiters();
    try {
      this.onExit?.(this.exitCode, this.exitSignal);
    } catch {
      // ignore
    }
  }

  isAlive(): boolean {
    return (
      !this.exited &&
      !this.spawnError &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    );
  }

  writeLine(text: string): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    try {
      stdin.write(text.endsWith("\n") ? text : `${text}\n`);
      return true;
    } catch {
      return false;
    }
  }

  writeJson(value: unknown): boolean {
    return this.writeLine(JSON.stringify(value));
  }

  endStdin(): void {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // ignore
    }
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    if (
      this.exited ||
      this.processExited ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        this.exitWaiters.delete(onExit);
        this.child.off("exit", onExit);
        this.child.off("close", onExit);
        this.child.off("error", onExit);
        resolve(value);
      };
      const onExit = (): void => finish(true);
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      this.exitWaiters.add(onExit);
      this.child.once("exit", onExit);
      this.child.once("close", onExit);
      this.child.once("error", onExit);
    });
  }

  async close(timeoutMs = 2500): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.endStdin();
      let terminatedDirect = false;
      if (
        !this.exited &&
        this.child.exitCode === null &&
        this.child.signalCode === null
      ) {
        terminatedDirect = true;
        terminateChild(this.child);
        await waitForChildExit(this.child, timeoutMs);
      }
      if (
        !terminatedDirect ||
        process.platform !== "win32" ||
        (this.child.exitCode === null && this.child.signalCode === null)
      ) {
        try {
          terminateProcessGroup(this.child.pid);
        } catch {
          // ignore
        }
      }
      this.finalize();
    })();
    return this.closePromise;
  }
}

export interface LiveTurnResult {
  finalOutput: string | null;
  error: string | null;
  isError: boolean;
  exitCode: number | null;
  preTurnFailure?: boolean;
  handshakeFailed?: boolean;
  turnAccepted?: boolean;
  usage?: TokenUsage | null;
}

export interface LiveBidirectionalSession {
  readonly protocol: BidirectionalProtocol;
  readonly supportsLiveSteer: boolean;
  readonly child: ChildProcess;
  readonly sessionId: string | null;
  isAlive(): boolean;
  canReuseFor(prep: PreparedRun): boolean;
  runTurn(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<LiveTurnResult>;
  steerLive(prompt: string): Promise<boolean>;
  interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean>;
  close(timeoutMs?: number): Promise<void>;
}

export interface TrackedJob {
  sink: BidirectionalJobTarget;
  activityEmitted(): boolean;
  reset(): void;
}

/**
 * Wraps a job so a driver can tell whether any user-visible turn activity
 * (tool_call, tool_result, thinking, message) was emitted.
 */
export function trackTurnActivity(job: BidirectionalJobTarget): TrackedJob {
  let activity = false;
  const sink: BidirectionalJobTarget = {
    get job_id() {
      return job.job_id;
    },
    get status() {
      return job.status;
    },
    set status(value: string) {
      job.status = value;
    },
    get cancelled() {
      return job.cancelled;
    },
    get cancelSignal() {
      return job.cancelSignal;
    },
    get session_id() {
      return job.session_id;
    },
    set session_id(value: string | null) {
      job.session_id = value;
    },
    get final_output() {
      return job.final_output;
    },
    set final_output(value: string | null) {
      job.final_output = value;
    },
    get error() {
      return job.error;
    },
    set error(value: string | null) {
      job.error = value;
    },
    addEvent(kind, title, text) {
      if (
        kind === "tool_call" ||
        kind === "tool_result" ||
        kind === "thinking" ||
        kind === "message"
      ) {
        activity = true;
      }
      job.addEvent(kind, title, text);
    },
    updateActivity(text) {
      job.updateActivity(text);
    },
    setSessionId(sessionId) {
      job.setSessionId(sessionId);
    },
    setUsage(usage) {
      job.setUsage?.(usage);
    },
    markFirstToken() {
      job.markFirstToken?.();
    },
    markGenerationStart() {
      job.markGenerationStart?.();
    },
    markGenerationEnd() {
      job.markGenerationEnd?.();
    },
    setChild(child) {
      job.setChild(child);
    },
    setLiveTurnHandle(handle) {
      job.setLiveTurnHandle?.(handle);
    },
  };
  return {
    sink,
    activityEmitted: () => activity,
    reset: () => {
      activity = false;
    },
  };
}

export function makeErrorTurnResult(
  message: string,
  options?: {
    preTurnFailure?: boolean;
    handshakeFailed?: boolean;
    turnAccepted?: boolean;
    exitCode?: number | null;
  },
): LiveTurnResult {
  const error = message.trim() || "Bidirectional turn failed.";
  return {
    finalOutput: null,
    error,
    isError: true,
    exitCode: options?.exitCode ?? 1,
    preTurnFailure: options?.preTurnFailure === true,
    handshakeFailed: options?.handshakeFailed === true,
    turnAccepted: options?.turnAccepted === true,
  };
}

export function sandboxOrDefault(sandbox: SandboxMode | undefined): SandboxMode {
  return sandbox ?? "workspace-write";
}
