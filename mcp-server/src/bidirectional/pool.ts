import type {
  AcpMcpServerStdio,
  BidirectionalProtocol,
  CollabAttemptBinding,
  LiveTurnHandle,
} from "../types.ts";
import type {
  BidirectionalTurnResult,
  LiveSessionPoolLike,
  RunBidirectionalTurnOptions,
} from "./contracts.ts";
import { markBidirectionalUnsupported } from "./capabilities.ts";
import {
  makeErrorTurnResult,
  trackTurnActivity,
  type LiveBidirectionalSession,
  type LiveTurnResult,
} from "./line-channel.ts";
import { PiRpcSession } from "./pi-rpc.ts";
import { CodexAppServerSession } from "./codex-app-server.ts";
import { StreamJsonSession } from "./stream-json.ts";
import { DroidJsonRpcSession } from "./droid-jsonrpc.ts";
import { AcpPersistentSession } from "./acp-persistent.ts";

declare module "./contracts.ts" {
  interface RunBidirectionalTurnOptions {
    collabBinding?: CollabAttemptBinding | null;
  }
}

interface IdleEntry {
  key: string;
  harnessId: string;
  sessionId: string;
  session: LiveBidirectionalSession;
}

export interface LiveSessionPoolCheckout {
  checkout(
    harnessId: string,
    sessionId: string | null | undefined,
  ): LiveBidirectionalSession | null;
  checkin(
    harnessId: string,
    sessionId: string,
    session: LiveBidirectionalSession,
  ): Promise<void>;
}

async function safeClose(
  session: LiveBidirectionalSession | null | undefined,
  timeoutMs = 2500,
): Promise<void> {
  if (!session) return;
  try {
    await session.close(timeoutMs);
  } catch {
    // Best-effort teardown.
  }
}

export class LiveSessionPool implements LiveSessionPoolLike {
  readonly maxIdleSessions: number;
  private readonly idle = new Map<string, IdleEntry>();
  private readonly observedSessions = new WeakSet<object>();

  constructor(options?: { maxIdleSessions?: number }) {
    this.maxIdleSessions = Math.max(1, options?.maxIdleSessions ?? 16);
  }

  get size(): number {
    return this.idle.size;
  }

  private keyFor(harnessId: string, sessionId: string): string {
    return `${harnessId}::${sessionId}`;
  }

  private observeExit(session: LiveBidirectionalSession): void {
    if (this.observedSessions.has(session)) return;
    this.observedSessions.add(session);
    const remove = (): void => {
      for (const [key, entry] of [...this.idle.entries()]) {
        if (entry.session === session) this.idle.delete(key);
      }
    };
    try {
      session.child.on("exit", remove);
      session.child.on("close", remove);
    } catch {
      // Child may already be gone.
    }
  }

  checkout(
    harnessId: string,
    sessionId: string | null | undefined,
  ): LiveBidirectionalSession | null {
    if (!harnessId || !sessionId) return null;
    const key = this.keyFor(harnessId, sessionId);
    const entry = this.idle.get(key);
    if (!entry) return null;
    this.idle.delete(key);
    if (!entry.session.isAlive()) {
      void safeClose(entry.session);
      return null;
    }
    return entry.session;
  }

  async checkin(
    harnessId: string,
    sessionId: string,
    session: LiveBidirectionalSession,
  ): Promise<void> {
    const trimmedSessionId =
      typeof sessionId === "string" ? sessionId.trim() : "";
    if (
      !harnessId ||
      !trimmedSessionId ||
      !session ||
      !session.isAlive()
    ) {
      await safeClose(session);
      return;
    }
    const key = this.keyFor(harnessId, trimmedSessionId);
    const toClose: LiveBidirectionalSession[] = [];
    const existing = this.idle.get(key);
    if (existing) {
      this.idle.delete(key);
      if (existing.session !== session) {
        toClose.push(existing.session);
      }
    }
    this.idle.set(key, {
      key,
      harnessId,
      sessionId: trimmedSessionId,
      session,
    });
    this.observeExit(session);
    while (this.idle.size > this.maxIdleSessions) {
      const oldest = this.idle.values().next().value as IdleEntry | undefined;
      if (!oldest) break;
      this.idle.delete(oldest.key);
      if (oldest.session === session && this.idle.size === 0) {
        // Defensive: never evict the just-checked-in session on a 1-slot pool.
        this.idle.set(key, {
          key,
          harnessId,
          sessionId: trimmedSessionId,
          session,
        });
        break;
      }
      toClose.push(oldest.session);
    }
    if (toClose.length > 0) {
      await Promise.all(toClose.map((displaced) => safeClose(displaced)));
    }
  }

  async evict(
    harnessId: string,
    sessionId: string | null | undefined,
  ): Promise<void> {
    if (!harnessId || !sessionId) return;
    const key = this.keyFor(harnessId, sessionId);
    const entry = this.idle.get(key);
    if (!entry) return;
    this.idle.delete(key);
    await safeClose(entry.session);
  }

  async evictBySessionId(
    sessionId: string | null | undefined,
  ): Promise<void> {
    if (!sessionId) return;
    const matches: IdleEntry[] = [];
    for (const [key, entry] of [...this.idle.entries()]) {
      if (entry.sessionId === sessionId) {
        this.idle.delete(key);
        matches.push(entry);
      }
    }
    await Promise.all(matches.map((entry) => safeClose(entry.session)));
  }

  async closeAll(timeoutMs = 2500): Promise<void> {
    const entries = [...this.idle.values()];
    this.idle.clear();
    await Promise.all(
      entries.map((entry) => safeClose(entry.session, timeoutMs)),
    );
  }
}

export function createLiveBidirectionalSession(
  protocol: BidirectionalProtocol,
  options: {
    command: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    mcpServers?: AcpMcpServerStdio[];
    allowedCollabTools?: ReadonlySet<string>;
  },
): LiveBidirectionalSession {
  switch (protocol) {
    case "pi-rpc":
      return new PiRpcSession(options);
    case "codex-app-server":
      return new CodexAppServerSession(options);
    case "claude-stream-json":
    case "qwen-stream-json":
    case "amp-stream-json":
      return new StreamJsonSession({
        ...options,
        protocol,
      });
    case "droid-jsonrpc":
      return new DroidJsonRpcSession(options);
    case "acp":
      return new AcpPersistentSession(options);
    default: {
      const exhaustive: never = protocol;
      throw new Error(
        `Unsupported bidirectional protocol: ${String(exhaustive)}`,
      );
    }
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function buildFallbackResult(
  options: RunBidirectionalTurnOptions,
  reason: string,
): BidirectionalTurnResult {
  const { prep, spec } = options;
  if (!spec.allowOneShotFallback) {
    return {
      kind: "completed",
      outcome: {
        finalOutput: null,
        error: reason || "Bidirectional session failed before turn start.",
        isError: true,
        exitCode: 1,
        transport: spec.protocol,
      },
    };
  }
  try {
    spec.validateOneShotFallback?.();
  } catch (error) {
    return {
      kind: "completed",
      outcome: {
        finalOutput: null,
        error: errorText(error),
        isError: true,
        exitCode: 1,
        transport: spec.protocol,
      },
    };
  }
  if (spec.skipCapabilityCacheOnFailure !== true) {
    markBidirectionalUnsupported(prep.backend, spec.resolvedPath);
  }
  return {
    kind: "fallback_oneshot",
    reason: reason || "Bidirectional session failed before turn start.",
  };
}

function safePreserveOnAbort(
  options: RunBidirectionalTurnOptions,
): boolean {
  try {
    return options.preserveSessionOnAbort?.() === true;
  } catch {
    return false;
  }
}

export async function runBidirectionalTurn(
  options: RunBidirectionalTurnOptions,
): Promise<BidirectionalTurnResult> {
  const { job, prep, spec, env } = options;
  const cancelSignal = job.cancelSignal;
  if (prep.disableSessionPool && prep.resumeSessionId && options.sessionPool) {
    await options.sessionPool.evict(prep.harness_id, prep.resumeSessionId);
  }
  const postEvictAuthError = options.authorizeAttempt?.(prep);
  if (postEvictAuthError) {
    job.addEvent("error", "Attempt blocked", postEvictAuthError);
    return {
      kind: "completed",
      outcome: {
        finalOutput: job.final_output ?? null,
        error: postEvictAuthError,
        isError: true,
        exitCode: null,
        noRetryOrFallback: true,
        transport: spec.protocol,
      },
    };
  }
  if (job.cancelled || cancelSignal?.aborted) {
    const error = job.error ?? "Cancelled.";
    job.error = error;
    return {
      kind: "completed",
      outcome: {
        finalOutput: job.final_output ?? null,
        error,
        isError: true,
        exitCode: null,
        transport: spec.protocol,
      },
    };
  }

  let session: LiveBidirectionalSession | null = null;
  const pool = prep.disableSessionPool || options.collabBinding ? null : options.sessionPool;
  const checkoutCapable =
    pool && typeof (pool as Partial<LiveSessionPoolCheckout>).checkout === "function"
      ? (pool as unknown as LiveSessionPoolCheckout)
      : null;

  if (checkoutCapable && prep.resumeSessionId) {
    const candidate = checkoutCapable.checkout(
      prep.harness_id,
      prep.resumeSessionId,
    );
    if (candidate) {
      if (candidate.isAlive() && candidate.canReuseFor(prep)) {
        session = candidate;
        if (session.sessionId) {
          job.setSessionId(session.sessionId);
        }
      } else {
        await safeClose(candidate);
        const postCloseAuthError = options.authorizeAttempt?.(prep);
        if (postCloseAuthError) {
          job.addEvent("error", "Attempt blocked", postCloseAuthError);
          return {
            kind: "completed",
            outcome: {
              finalOutput: job.final_output ?? null,
              error: postCloseAuthError,
              isError: true,
              exitCode: null,
              noRetryOrFallback: true,
              transport: spec.protocol,
            },
          };
        }
      }
    }
  }

  if (!session) {
    try {
      const command = options.collabBinding ? spec.createCommand(options.collabBinding) : spec.createCommand();
      session = createLiveBidirectionalSession(spec.protocol, {
        command,
        cwd: prep.cwd,
        env,
        ...(options.collabBinding && {
          allowedCollabTools: options.collabBinding.allowedCollabTools,
          mcpServers: spec.protocol === "acp" ? options.collabBinding.acpMcpServers : undefined,
        }),
      });
    } catch (error) {
      return buildFallbackResult(options, errorText(error));
    }
  }

  job.setChild(session.child);
  const turnHandle: LiveTurnHandle = {
    protocol: spec.protocol,
    supportsLiveSteer: session.supportsLiveSteer,
    steerLive: (prompt: string) => session!.steerLive(prompt),
    interruptTurn: (opts?: { preserveSession?: boolean }) =>
      session!.interruptTurn(opts),
  };
  job.setLiveTurnHandle?.(turnHandle);

  let cancelTeardownPromise: Promise<void> | null = null;
  let abortHandled = false;
  const onAbort = (): void => {
    if (abortHandled || !session) return;
    abortHandled = true;
    const activeSession = session;
    if (safePreserveOnAbort(options)) {
      void activeSession
        .interruptTurn({ preserveSession: true })
        .then((settled) => {
          if (!settled) return safeClose(activeSession);
          return undefined;
        })
        .catch(() => safeClose(activeSession));
    } else {
      cancelTeardownPromise = activeSession
        .interruptTurn({ preserveSession: false })
        .catch(() => false)
        .then(() => {
          const closing = safeClose(activeSession);
          return Promise.race([
            closing,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 150);
              t.unref?.();
            }),
          ]);
        });
    }
  };

  if (cancelSignal) {
    if (cancelSignal.aborted) {
      onAbort();
    } else {
      cancelSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const tracker = trackTurnActivity(job);
  const liveCollab = spec.protocol === "codex-app-server" && turnHandle.supportsLiveSteer
    ? prep.collab : null;
  let result: LiveTurnResult;
  try {
    liveCollab?.registerLiveSteer?.(notice => turnHandle.steerLive(notice));
    result = await session.runTurn(tracker.sink, prep);
  } catch (error) {
    result = makeErrorTurnResult(errorText(error), {
      preTurnFailure: !tracker.activityEmitted(),
    });
  } finally {
    if (cancelSignal) {
      cancelSignal.removeEventListener("abort", onAbort);
    }
    job.setLiveTurnHandle?.(null);
    job.setChild(null);
    liveCollab?.registerLiveSteer?.(null);
  }

  const cancelledNow = Boolean(job.cancelled || cancelSignal?.aborted);
  const activityEmitted =
    tracker.activityEmitted() || result.turnAccepted === true;
  const shouldFallback =
    !cancelledNow &&
    spec.allowOneShotFallback === true &&
    result.preTurnFailure === true &&
    !activityEmitted;

  if (shouldFallback) {
    await safeClose(session);
    return buildFallbackResult(
      options,
      result.error || "Bidirectional handshake failed before turn start.",
    );
  }

  const error = cancelledNow
    ? (job.error ?? "Cancelled.")
    : (result.error ?? (result.isError ? "Bidirectional turn failed." : null));
  const isError = Boolean(cancelledNow || result.isError || error);
  const finalOutput = result.finalOutput ?? job.final_output ?? null;
  const exitCode = result.exitCode ?? (isError ? 1 : 0);
  job.final_output = finalOutput;
  job.error = error;

  const cancelled = Boolean(job.cancelled || cancelSignal?.aborted);
  const preserveOnAbort = cancelled ? safePreserveOnAbort(options) : false;
  const checkinCapable =
    pool &&
    typeof (pool as Partial<LiveSessionPoolCheckout>).checkin === "function"
      ? (pool as unknown as LiveSessionPoolCheckout)
      : null;
  const sessionId = session.sessionId?.trim() ?? "";
  const canReuse =
    Boolean(checkinCapable) &&
    session.isAlive() &&
    sessionId.length > 0 &&
    (!cancelled || preserveOnAbort);

  if (canReuse && checkinCapable) {
    try {
      await checkinCapable.checkin(prep.harness_id, sessionId, session);
    } catch {
      await safeClose(session);
    }
  } else if (cancelled && !preserveOnAbort) {
    if (cancelTeardownPromise) {
      await cancelTeardownPromise;
    } else {
      const closing = safeClose(session);
      await Promise.race([
        closing,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 150);
          t.unref?.();
        }),
      ]);
    }
  } else {
    await safeClose(session);
  }

  return {
    kind: "completed",
    outcome: {
      finalOutput,
      error,
      isError,
      exitCode,
      transport: spec.protocol,
    },
  };
}
