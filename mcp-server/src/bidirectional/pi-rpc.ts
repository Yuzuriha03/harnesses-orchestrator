import type { PreparedRun, SandboxMode } from "../types.ts";
import { PiStreamParser } from "../backends/pi.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";
import {
  StdioChild,
  asRecord,
  firstString,
  isPlainObject,
  makeErrorTurnResult,
  trackTurnActivity,
  type LiveBidirectionalSession,
  type LiveTurnResult,
  type TrackedJob,
} from "./line-channel.ts";

const HANDSHAKE_TIMEOUT_MS = 10_000;
const INTERRUPT_WAIT_MS = 1500;
const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ActiveTurn {
  parser: PiStreamParser;
  tracker: TrackedJob;
  job: BidirectionalJobTarget;
  prep: PreparedRun;
  accepted: boolean;
  handled: boolean;
  settled: boolean;
  resolve: (result: LiveTurnResult) => void;
  settleWaiters: Set<() => void>;
}

export interface PiRpcSessionOptions {
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export class PiRpcSession implements LiveBidirectionalSession {
  readonly protocol = "pi-rpc" as const;
  readonly supportsLiveSteer = true;

  private readonly stdio: StdioChild;
  private cwd: string;
  private sandbox: SandboxMode | null = null;
  private model = "";
  private effort: string | null = null;
  private sessionIdValue: string | null = null;
  private initialized = false;
  private handshakeDone = false;
  private closed = false;
  private nextReq = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private activeTurn: ActiveTurn | null = null;

  constructor(options: PiRpcSessionOptions) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "pi-rpc",
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }

  get child() {
    return this.stdio.child;
  }

  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  isAlive(): boolean {
    return !this.closed && this.stdio.isAlive();
  }

  canReuseFor(prep: PreparedRun): boolean {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if (
      prep.resumeSessionId &&
      this.sessionIdValue &&
      prep.resumeSessionId !== this.sessionIdValue
    ) {
      return false;
    }
    return true;
  }

  private deadMessage(): string {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2000);
    const code = this.stdio.exitCode;
    const signal = this.stdio.exitSignal;
    if (this.stdio.exited) {
      return `Pi RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Pi RPC process is not available.";
  }

  private allocateId(): string {
    return `req_${this.nextReq++}`;
  }

  private sendRaw(command: Record<string, unknown>): boolean {
    const id = this.allocateId();
    return this.stdio.writeJson({ id, ...command });
  }

  private sendRequest(
    type: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const id = this.allocateId();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      const entry: PendingRequest = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`Pi RPC '${type}' request timed out.`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      const ok = this.stdio.writeJson({ id, type, ...(payload ?? {}) });
      if (!ok) {
        this.clearPending(id);
        reject(new Error(`Failed to write Pi RPC '${type}' request.`));
      }
    });
  }

  private clearPending(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.pending.delete(id);
  }

  private handleResponse(msg: Record<string, unknown>): void {
    const rawId = msg.id;
    if (rawId === undefined || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(msg);
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const msg = parsed;
    if (msg.type === "response") {
      this.handleResponse(msg);
      return;
    }
    if (msg.type === "extension_ui_request") {
      const method = typeof msg.method === "string" ? msg.method : "";
      if (DIALOG_METHODS.has(method)) {
        this.stdio.writeJson({
          type: "extension_ui_response",
          id: msg.id,
          cancelled: true,
        });
      }
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    try {
      turn.parser.feedLine(line);
    } catch {
      // Parser errors must never terminate the session.
    }
    if (msg.type === "agent_settled") {
      this.finishFromSettled(turn);
    }
  }

  private finishFromSettled(turn: ActiveTurn): void {
    if (turn.settled) return;
    try {
      turn.parser.finalize();
    } catch {
      // ignore
    }
    const text = turn.parser.finalMessage.trim();
    const error = turn.parser.error.trim();
    this.finishTurn(turn, {
      finalOutput: text || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.parser.usage,
    });
  }

  private finishTurn(turn: ActiveTurn, result: LiveTurnResult): void {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
        // ignore
      }
    }
    turn.settleWaiters.clear();
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const detail =
      this.stdio.spawnError?.message ||
      this.stdio.stderrText.trim().slice(-2000) ||
      `Pi RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1,
        }),
      );
    }
  }

  private async ensureHandshake(job: BidirectionalJobTarget): Promise<void> {
    if (this.handshakeDone) {
      if (this.sessionIdValue) job.setSessionId(this.sessionIdValue);
      return;
    }
    if (!this.isAlive()) throw new Error(this.deadMessage());
    let response: Record<string, unknown>;
    try {
      response = await this.sendRequest(
        "get_state",
        undefined,
        HANDSHAKE_TIMEOUT_MS,
      );
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (response.success !== true) {
      const detail =
        typeof response.error === "string" && response.error.trim()
          ? response.error.trim()
          : "Pi RPC get_state failed.";
      throw new Error(detail);
    }
    const data = asRecord(response.data);
    const sessionId = firstString(
      data.sessionId,
      data.session_id,
      data.id,
    );
    if (sessionId) {
      this.sessionIdValue = sessionId;
      job.setSessionId(sessionId);
    }
    this.handshakeDone = true;
  }

  private splitModel(model: string): { provider: string; modelId: string } {
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) {
      return {
        provider: model.slice(0, slash),
        modelId: model.slice(slash + 1),
      };
    }
    return { provider: "", modelId: model };
  }

  private async syncWarmTurnSettings(prep: PreparedRun): Promise<string | null> {
    if (
      prep.model &&
      prep.model.toLowerCase() !== "default" &&
      prep.model !== this.model
    ) {
      const { provider, modelId } = this.splitModel(prep.model);
      const response = await this.sendRequest("set_model", {
        provider,
        modelId,
      });
      if (response.success !== true) {
        return (
          (typeof response.error === "string" && response.error.trim()) ||
          `Pi RPC set_model failed for '${prep.model}'.`
        );
      }
      this.model = prep.model;
    }
    const nextEffort = prep.reasoning_effort ?? null;
    if (nextEffort !== this.effort) {
      const response = await this.sendRequest("set_thinking_level", {
        level: nextEffort,
      });
      if (response.success !== true) {
        return (
          (typeof response.error === "string" && response.error.trim()) ||
          `Pi RPC set_thinking_level failed for '${nextEffort ?? "null"}'.`
        );
      }
      this.effort = nextEffort;
    }
    return null;
  }

  async runTurn(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<LiveTurnResult> {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.handshakeDone,
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false,
      };
    }
    if (!this.initialized) {
      this.initialized = true;
      this.cwd = prep.cwd;
      this.sandbox = prep.sandbox;
      this.model = prep.model;
      this.effort = prep.reasoning_effort ?? null;
    }

    try {
      await this.ensureHandshake(job);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (job.cancelled || job.cancelSignal?.aborted) {
        return {
          finalOutput: null,
          error: "Cancelled.",
          isError: true,
          exitCode: 1,
          preTurnFailure: false,
          turnAccepted: false,
        };
      }
      return makeErrorTurnResult(detail, {
        preTurnFailure: true,
        handshakeFailed: true,
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false,
      };
    }

    try {
      const syncError = await this.syncWarmTurnSettings(prep);
      if (syncError) {
        return makeErrorTurnResult(syncError);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return makeErrorTurnResult(detail);
    }

    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
      });
    }

    const tracker = trackTurnActivity(job);
    const parser = new PiStreamParser(tracker.sink);
    let resolveTurn!: (result: LiveTurnResult) => void;
    const promise = new Promise<LiveTurnResult>((resolve) => {
      resolveTurn = resolve;
    });
    const turn: ActiveTurn = {
      parser,
      tracker,
      job,
      prep,
      accepted: false,
      handled: false,
      settled: false,
      resolve: resolveTurn,
      settleWaiters: new Set(),
    };
    this.activeTurn = turn;

    void this.sendRequest("prompt", { message: prep.prompt })
      .then(async (promptResponse) => {
        if (turn.settled) return;
        if (promptResponse.success !== true) {
          const detail =
            typeof promptResponse.error === "string" && promptResponse.error.trim()
              ? promptResponse.error.trim()
              : "Pi RPC prompt failed.";
          this.finishTurn(
            turn,
            makeErrorTurnResult(detail, { turnAccepted: false }),
          );
          return;
        }

        const data = asRecord(promptResponse.data);
        if (data.disposition === "handled") {
          turn.accepted = true;
          turn.handled = true;
          try {
            const last = await this.sendRequest("get_last_assistant_text");
            if (turn.settled) return;
            if (last.success === true) {
              const lastData = asRecord(last.data);
              const text = firstString(
                lastData.text,
                lastData.message,
                lastData.content,
              );
              this.finishTurn(turn, {
                finalOutput: text || null,
                error: null,
                isError: false,
                exitCode: 0,
                turnAccepted: true,
              });
            } else {
              const detail =
                (typeof last.error === "string" && last.error.trim()) ||
                "Pi RPC get_last_assistant_text failed.";
              this.finishTurn(
                turn,
                makeErrorTurnResult(detail, { turnAccepted: true }),
              );
            }
          } catch (error) {
            if (turn.settled) return;
            const detail = error instanceof Error ? error.message : String(error);
            this.finishTurn(
              turn,
              makeErrorTurnResult(detail, { turnAccepted: true }),
            );
          }
          return;
        }

        turn.accepted = true;
      })
      .catch((error) => {
        if (turn.settled) return;
        const detail = error instanceof Error ? error.message : String(error);
        const preTurnFailure =
          !turn.accepted && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            preTurnFailure,
            turnAccepted: turn.accepted,
            exitCode: 1,
          }),
        );
      });
    return promise;
  }

  async steerLive(prompt: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled || !turn.accepted) {
      return false;
    }
    try {
      const response = await this.sendRequest("steer", { message: prompt });
      return response.success === true;
    } catch {
      return false;
    }
  }

  async interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean> {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    this.sendRaw({ type: "abort_bash" });
    this.sendRaw({ type: "abort" });
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS;
    return await new Promise<boolean>((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = (): void => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }

  async close(timeoutMs = 2500): Promise<void> {
    if (this.closed) {
      await this.stdio.close(timeoutMs);
      return;
    }
    this.closed = true;
    const detail = "Pi RPC session closed.";
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== undefined) clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const preTurnFailure =
        !turn.accepted && !turn.tracker.activityEmitted();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
        }),
      );
    }
    await this.stdio.close(timeoutMs);
  }
}

export function createPiRpcSession(
  options: PiRpcSessionOptions,
): PiRpcSession {
  return new PiRpcSession(options);
}
