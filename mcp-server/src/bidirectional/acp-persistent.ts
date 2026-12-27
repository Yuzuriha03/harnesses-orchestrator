import { SERVER_INFO } from "../config.ts";
import type { PreparedRun, AcpMcpServerStdio, SandboxMode, TokenUsage } from "../types.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";
import {
  acpSetupTimeoutMs, isMismatchedAcpSession, AcpToolCallMetadata, chooseAcpPermissionOption,
  rejectAcpPermissionRequest, type AcpPermissionDecision,
} from "../backends/acp.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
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

const MAX_THOUGHT_BUFFER_BYTES = 64 * 1024;
const MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_TRACKED_TOOLS = 2000;
const INTERRUPT_WAIT_MS = 1500;

function sliceToByteLimit(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}

function appendBoundedText(
  current: string,
  addition: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  if (!addition) return { value: current, truncated: false };
  const currentBytes = Buffer.byteLength(current, "utf8");
  if (currentBytes >= maxBytes) {
    return { value: current, truncated: true };
  }
  const remaining = maxBytes - currentBytes;
  if (Buffer.byteLength(addition, "utf8") <= remaining) {
    return { value: current + addition, truncated: false };
  }
  return {
    value: current + sliceToByteLimit(addition, remaining),
    truncated: true,
  };
}

function chunkText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return contentToText(value);
}

function toolOutputText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return contentToText(value);
  if (isPlainObject(value)) {
    if (
      value.text !== undefined ||
      value.content !== undefined ||
      value.output !== undefined
    ) {
      return contentToText(value);
    }
    return formatToolArgs(value);
  }
  return contentToText(value);
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveTurn {
  job: BidirectionalJobTarget;
  prep: PreparedRun;
  tracker: TrackedJob;
  resolve: (result: LiveTurnResult) => void;
  settleWaiters: Set<() => void>;
  settled: boolean;
  promptId: number;
  promptSent: boolean;
  thoughtBuffer: string;
  streamText: string;
  fullText: string;
  finalMessage: string;
  error: string;
  usage: TokenUsage | null;
  bufferTruncationNotified: boolean;
  lastEmittedMessage: string;
  seenToolResults: Set<string>;
}

export interface AcpPersistentSessionOptions {
  setupTimeoutMs?: number;
  mcpServers?: AcpMcpServerStdio[];
  allowedCollabTools?: ReadonlySet<string>;
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export class AcpPersistentSession implements LiveBidirectionalSession {
  readonly protocol = "acp" as const;
  readonly supportsLiveSteer = false;

  private readonly stdio: StdioChild;
  private cwd: string;
  private sandbox: SandboxMode | null = null;
  private model = "";
  private sessionIdValue: string | null = null;
  private setupDone = false;
  private replayingHistory = false;
  private closed = false;
  private nextId = 1;
  private toolCallSeq = 0;
  private readonly toolNames = new Map<string, string>();
  private readonly pending = new Map<string, PendingRequest>();
  private activeTurn: ActiveTurn | null = null;

  private readonly mcpServers: AcpMcpServerStdio[];
  private readonly allowedCollabTools?: ReadonlySet<string>;
  private readonly toolCallMetadata?: AcpToolCallMetadata;

  private readonly setupTimeoutMs: number;

  constructor(options: AcpPersistentSessionOptions) {
    this.setupTimeoutMs = acpSetupTimeoutMs(options.setupTimeoutMs ?? options.env.HARNESSES_ACP_SETUP_TIMEOUT_MS);
    this.mcpServers = options.mcpServers ?? [];
    this.allowedCollabTools = options.allowedCollabTools;
    if (this.allowedCollabTools) this.toolCallMetadata = new AcpToolCallMetadata();
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "acp",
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
    if (this.mcpServers.length > 0 || prep.collab) return false;
    if (!this.isAlive()) return false;
    if (!this.setupDone || !this.sessionIdValue) return false;
    if (prep.cwd !== this.cwd) return false;
    const requestedModel = prep.model.trim();
    const wantsDefault =
      !requestedModel || requestedModel.toLowerCase() === "default";
    if (wantsDefault && this.model !== "") {
      // Cannot reliably reset an ACP session back to the agent default after
      // session/set_model selected a specific model; cold-start instead.
      return false;
    }
    if (
      prep.resumeSessionId &&
      prep.resumeSessionId !== this.sessionIdValue
    ) {
      return false;
    }
    return true;
  }

  private deadMessage(): string {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr;
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `ACP process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "ACP process is not available.";
  }

  private requestWithId(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      this.pending.set(String(id), { resolve, reject });
      const ok = this.stdio.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
      if (!ok) {
        this.pending.delete(String(id));
        reject(new Error(`Failed to write ACP request '${method}'.`));
      }
    });
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId++;
    return this.requestWithId(id, method, params);
  }

  private handleResponse(msg: Record<string, unknown>): void {
    const rawId = msg.id;
    if (rawId === undefined || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (msg.error !== undefined && msg.error !== null) {
      const errorRecord = asRecord(msg.error);
      const detail = extractErrorDetail(msg.error) || "ACP error.";
      const error = new Error(detail) as Error & { code?: number | string };
      if (errorRecord.code !== undefined) {
        error.code = errorRecord.code as number | string;
      }
      entry.reject(error);
      return;
    }
    entry.resolve(msg.result !== undefined ? msg.result : msg);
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
    const method = typeof msg.method === "string" ? msg.method : "";
    const hasId = msg.id !== undefined && msg.id !== null;
    if (method && hasId) {
      this.handleReverseRequest(msg, method);
      return;
    }
    if (hasId) {
      this.handleResponse(msg);
      return;
    }
    if (method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleReverseRequest(
    msg: Record<string, unknown>,
    method: string,
  ): void {
    if (method === "session/request_permission") {
      const params = asRecord(msg.params);
      const turn = this.activeTurn;
      const turnActive = Boolean(turn && !turn.settled);
      const sandbox: SandboxMode = turnActive
        ? (turn!.prep.sandbox ?? this.sandbox ?? "read-only")
        : "read-only";
      const cwd = turnActive ? (turn!.prep.cwd ?? this.cwd) : this.cwd;
      let decision: AcpPermissionDecision = { outcome: "cancelled" };
      if (isMismatchedAcpSession(params.sessionId, this.sessionIdValue)) {
        decision = rejectAcpPermissionRequest(params);
      } else if (turnActive) {
        decision = chooseAcpPermissionOption(
          this.toolCallMetadata?.resolveForCollab(params, this.allowedCollabTools, this.sessionIdValue) ?? params,
          sandbox, cwd, this.allowedCollabTools,
        );
      }
      this.stdio.writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: decision },
      });
      return;
    }
    this.stdio.writeJson({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: "Method not supported by client",
      },
    });
  }

  private ingestTurnUsage(turn: ActiveTurn, raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    turn.usage = mergeUsage(turn.usage, normalized);
    if (turn.usage) turn.job.setUsage?.(turn.usage);
  }

  private flushThought(turn: ActiveTurn): void {
    const text = turn.thoughtBuffer.trim();
    turn.thoughtBuffer = "";
    if (!text) return;
    turn.job.addEvent("thinking", "Thinking", text);
    turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }

  private flushMessage(turn: ActiveTurn): void {
    const text = turn.streamText.trim();
    turn.streamText = "";
    if (!text || text === turn.lastEmittedMessage) return;
    turn.lastEmittedMessage = text;
    turn.job.addEvent("message", "Assistant message", text);
    turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
  }

  private notifyBufferTruncation(turn: ActiveTurn): void {
    if (turn.bufferTruncationNotified) return;
    turn.bufferTruncationNotified = true;
    const detail =
      "ACP output exceeded buffer limits; further text was truncated.";
    turn.job.addEvent("status", "ACP output truncated", detail);
    turn.job.updateActivity(detail);
  }

  private setToolName(id: string, name: string): void {
    if (!this.toolNames.has(id) && this.toolNames.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.toolNames.keys().next().value as string | undefined;
      if (oldest !== undefined) this.toolNames.delete(oldest);
    }
    this.toolNames.set(id, name);
  }

  private markToolResultSeen(turn: ActiveTurn, key: string): boolean {
    if (turn.seenToolResults.has(key)) return false;
    if (turn.seenToolResults.size >= MAX_TRACKED_TOOLS) {
      const oldest = turn.seenToolResults.values().next().value as
        | string
        | undefined;
      if (oldest !== undefined) turn.seenToolResults.delete(oldest);
    }
    turn.seenToolResults.add(key);
    return true;
  }

  private handleSessionUpdate(rawParams: unknown): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled || !turn.promptSent) return;
    if (this.replayingHistory) return;
    const params = isPlainObject(rawParams) ? rawParams : {};
    const update = isPlainObject(params.update) ? params.update : params;
    const kindRaw = update.sessionUpdate ?? update.type ?? "";
    const kind = typeof kindRaw === "string" ? kindRaw : "";
    if (!isMismatchedAcpSession(params.sessionId, this.sessionIdValue)) this.toolCallMetadata?.remember(update, this.sessionIdValue);

    if (isPlainObject(update.usage)) {
      this.ingestTurnUsage(turn, update.usage);
    }

    if (kind === "agent_thought_chunk" || kind === "thought") {
      const text = chunkText(update.content ?? update.text);
      if (text) {
        turn.job.markFirstToken?.();
        const appended = appendBoundedText(
          turn.thoughtBuffer,
          text,
          MAX_THOUGHT_BUFFER_BYTES,
        );
        turn.thoughtBuffer = appended.value;
        if (appended.truncated) this.notifyBufferTruncation(turn);
        turn.job.updateActivity("Thinking...");
      }
      return;
    }

    if (kind === "agent_message_chunk" || kind === "textDelta") {
      const text = chunkText(update.content ?? update.text);
      if (!text) return;
      turn.job.markFirstToken?.();
      this.flushThought(turn);
      const streamAppended = appendBoundedText(
        turn.streamText,
        text,
        MAX_STREAM_BUFFER_BYTES,
      );
      turn.streamText = streamAppended.value;
      const fullAppended = appendBoundedText(
        turn.fullText,
        text,
        MAX_STREAM_BUFFER_BYTES,
      );
      turn.fullText = fullAppended.value;
      if (streamAppended.truncated || fullAppended.truncated) {
        this.notifyBufferTruncation(turn);
      }
      turn.job.updateActivity(
        `Writing: ${turn.streamText.trim().slice(0, 120)}`,
      );
      return;
    }

    if (kind === "tool_call") {
      this.flushThought(turn);
      this.flushMessage(turn);
      const rawName = update.kind ?? update.name ?? update.title ?? "tool";
      const name =
        typeof rawName === "string" && rawName.trim() ? rawName : "tool";
      const rawId =
        update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
      const id =
        typeof rawId === "string" && rawId.trim()
          ? rawId
          : String(rawId ?? `tool-${++this.toolCallSeq}`);
      this.setToolName(id, name);
      let payload: Record<string, unknown> = {};
      if (typeof update.title === "string" && update.title.trim()) {
        payload.title = update.title;
      }
      const rawInput = update.rawInput;
      if (isPlainObject(rawInput)) {
        payload = { ...payload, ...rawInput };
      } else if (rawInput !== undefined) {
        payload = { ...payload, input: rawInput };
      }
      turn.job.markGenerationEnd?.();
      turn.job.addEvent(
        "tool_call",
        `Tool call: ${name}`,
        formatToolArgs(payload),
      );
      turn.job.updateActivity(`Calling tool: ${name}`);
      return;
    }

    if (kind === "tool_call_update") {
      const statusRaw = update.status;
      const status =
        typeof statusRaw === "string" ? statusRaw.toLowerCase() : "";
      const terminal =
        status === "completed" || status === "failed" || status === "error";
      const rawOutput =
        update.rawOutput ?? update.content ?? update.output ?? update.result;
      if (!terminal && (rawOutput === undefined || status === "in_progress")) {
        return;
      }
      if (!terminal && rawOutput === undefined) return;
      const rawId =
        update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
      const id =
        typeof rawId === "string" && rawId.trim()
          ? rawId
          : rawId !== undefined && rawId !== null
            ? String(rawId)
            : "";
      const mappedName = id ? this.toolNames.get(id) : undefined;
      const fallbackName =
        (typeof update.kind === "string" && update.kind) ||
        (typeof update.name === "string" && update.name) ||
        (typeof update.title === "string" && update.title) ||
        "tool";
      const resolvedName = mappedName || fallbackName;
      const dedupeKey = id || resolvedName;
      if (!this.markToolResultSeen(turn, dedupeKey)) return;
      const isError = status === "failed" || status === "error";
      const explicitError =
        update.error !== undefined ? contentToText(update.error) : "";
      const text =
        toolOutputText(rawOutput) ||
        explicitError ||
        (isError ? "Tool returned an error." : "Tool completed.");
      turn.job.addEvent(
        "tool_result",
        `${isError ? "Tool error" : "Tool result"}: ${resolvedName}`,
        text,
      );
      turn.job.updateActivity(
        isError
          ? `Tool failed: ${resolvedName}`
          : `Tool finished: ${resolvedName}`,
      );
      turn.job.markGenerationStart?.();
      return;
    }

    if (kind === "usage_update") {
      this.ingestTurnUsage(turn, update.usage ?? update.tokens ?? update);
    }
  }

  private setTurnError(turn: ActiveTurn, detail: string): void {
    const normalized = detail.trim();
    if (!normalized || normalized === turn.error) return;
    turn.error = normalized;
    turn.job.addEvent("error", "ACP error", normalized);
    turn.job.updateActivity(`Error: ${normalized}`);
  }

  private finishTurn(turn: ActiveTurn, result: LiveTurnResult): void {
    if (turn.settled) return;
    turn.settled = true;
    this.toolCallMetadata?.clear();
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

  private handlePromptResult(
    turn: ActiveTurn,
    rawResult: unknown,
  ): void {
    turn.job.markGenerationEnd?.();
    const result = isPlainObject(rawResult) ? rawResult : {};
    if (result.usage !== undefined) this.ingestTurnUsage(turn, result.usage);
    this.flushThought(turn);
    this.flushMessage(turn);
    const text = turn.fullText.trim();
    if (text) turn.finalMessage = text;

    const stopReason =
      typeof result.stopReason === "string" ? result.stopReason : undefined;
    const normalizedStop = stopReason?.trim().toLowerCase() ?? "";
    if (normalizedStop === "refusal") {
      this.setTurnError(turn, "ACP agent refused the request.");
    } else if (
      normalizedStop === "cancelled" ||
      normalizedStop === "canceled"
    ) {
      this.setTurnError(turn, "ACP prompt cancelled.");
    } else if (
      normalizedStop &&
      normalizedStop !== "end_turn" &&
      normalizedStop !== "stop_sequence" &&
      normalizedStop !== "completed" &&
      normalizedStop !== "stop"
    ) {
      this.setTurnError(
        turn,
        `ACP prompt ended with non-success stopReason '${stopReason}'.`,
      );
    }
    const error = turn.error.trim();
    this.finishTurn(turn, {
      finalOutput: turn.finalMessage.trim() || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: true,
      usage: turn.usage,
    });
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const detail =
      this.stdio.spawnError?.message ||
      this.stdio.stderrText.trim() ||
      `ACP process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.promptSent && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.promptSent,
          exitCode: code ?? 1,
        }),
      );
    }
  }

  private isMethodNotFound(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const code = (error as { code?: unknown }).code;
    return code === -32601 || code === "-32601";
  }

  private async applyModel(
    model: string,
    job: BidirectionalJobTarget,
    initial: boolean,
  ): Promise<void> {
    const trimmed = model.trim();
    const shouldSet = Boolean(trimmed) && trimmed.toLowerCase() !== "default";
    const nextModel = shouldSet ? trimmed : "";
    if (!initial && nextModel === this.model) return;
    if (!shouldSet) {
      this.model = "";
      return;
    }
    try {
      await this.request("session/set_model", {
        sessionId: this.sessionIdValue,
        modelId: trimmed,
      });
      this.model = nextModel;
    } catch (error) {
      if (this.isMethodNotFound(error)) {
        const detail =
          "ACP agent does not support session/set_model (-32601); using the agent default model.";
        job.addEvent("status", "ACP model selection", detail);
        job.updateActivity(detail);
        this.model = nextModel;
        return;
      }
      throw error;
    }
  }

  private async ensureSession(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<void> {
    if (this.setupDone && this.sessionIdValue) return;
    if (!this.isAlive()) throw new Error(this.deadMessage());
    const initResult = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "harnesses-orchestrator",
        version: SERVER_INFO.version,
      },
    });
    const initRec = isPlainObject(initResult) ? initResult : {};
    const agentCapabilities = isPlainObject(initRec.agentCapabilities)
      ? initRec.agentCapabilities
      : {};
    if (prep.resumeSessionId && agentCapabilities.loadSession === false) {
      throw new Error("ACP agent does not advertise session/load capability.");
    }

    let sessionResult: unknown;
    if (prep.resumeSessionId) {
      this.replayingHistory = true;
      try {
        sessionResult = await this.request("session/load", {
          sessionId: prep.resumeSessionId,
          cwd: prep.cwd,
          mcpServers: this.mcpServers,
        });
      } finally {
        this.replayingHistory = false;
      }
    } else {
      sessionResult = await this.request("session/new", {
        cwd: prep.cwd,
        mcpServers: this.mcpServers,
      });
    }
    const sessionRec = isPlainObject(sessionResult) ? sessionResult : {};
    const candidate =
      typeof sessionRec.sessionId === "string" && sessionRec.sessionId.trim()
        ? sessionRec.sessionId.trim()
        : prep.resumeSessionId ?? null;
    if (!candidate) {
      throw new Error("ACP session did not return a sessionId.");
    }
    this.sessionIdValue = candidate;
    this.cwd = prep.cwd;
    await this.applyModel(prep.model, job, true);
    this.setupDone = true;
  }

  async runTurn(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<LiveTurnResult> {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.setupDone,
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
    this.sandbox = prep.sandbox;
    this.cwd = prep.cwd;

    this.toolCallMetadata?.clear();
    const timer = setTimeout(() => {
      for (const request of this.pending.values()) request.reject(new Error("ACP setup timed out."));
      void this.close(250);
    }, this.setupTimeoutMs);
    timer.unref();
    try {
      await this.ensureSession(job, prep);
      await this.applyModel(prep.model, job, false);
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
    } finally {
      clearTimeout(timer);
    }

    if (!this.sessionIdValue) {
      return makeErrorTurnResult("ACP session is not initialized.", {
        preTurnFailure: true,
        handshakeFailed: true,
      });
    }
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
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

    const tracker = trackTurnActivity(job);
    let resolveTurn!: (result: LiveTurnResult) => void;
    const promise = new Promise<LiveTurnResult>((resolve) => {
      resolveTurn = resolve;
    });
    const promptId = this.nextId++;
    const turn: ActiveTurn = {
      job,
      prep,
      tracker,
      resolve: resolveTurn,
      settleWaiters: new Set(),
      settled: false,
      promptId,
      promptSent: false,
      thoughtBuffer: "",
      streamText: "",
      fullText: "",
      finalMessage: "",
      error: "",
      usage: null,
      bufferTruncationNotified: false,
      lastEmittedMessage: "",
      seenToolResults: new Set(),
    };
    this.activeTurn = turn;
    turn.promptSent = true;

    try {
      job.setSessionId(this.sessionIdValue);
      job.updateActivity(`Session ${this.sessionIdValue}`);
      const result = await this.requestWithId(promptId, "session/prompt", {
        sessionId: this.sessionIdValue,
        prompt: [{ type: "text", text: prep.prompt }],
      });
      if (turn.settled) return promise;
      this.handlePromptResult(turn, result);
      return promise;
    } catch (error) {
      if (turn.settled) return promise;
      const detail = error instanceof Error ? error.message : String(error);
      this.setTurnError(turn, detail || "ACP prompt failed.");
      turn.job.markGenerationEnd?.();
      this.flushThought(turn);
      this.flushMessage(turn);
      const text = turn.fullText.trim();
      if (text) turn.finalMessage = text;
      const errorText = turn.error.trim();
      this.finishTurn(turn, {
        finalOutput: turn.finalMessage.trim() || null,
        error: errorText || "ACP prompt failed.",
        isError: true,
        exitCode: 1,
        turnAccepted: true,
        usage: turn.usage,
      });
      return promise;
    }
  }

  async steerLive(_prompt: string): Promise<boolean> {
    return false;
  }

  async interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean> {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (!this.sessionIdValue) return false;
    this.stdio.writeJson({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionIdValue },
    });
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
    if (!this.closed) {
      this.closed = true;
      this.toolCallMetadata?.clear();
      const detail = "ACP session closed.";
      for (const [id, entry] of [...this.pending.entries()]) {
        this.pending.delete(id);
        entry.reject(new Error(detail));
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure =
          !turn.promptSent && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            preTurnFailure,
            turnAccepted: turn.promptSent,
          }),
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
}

export function createAcpPersistentSession(
  options: AcpPersistentSessionOptions,
): AcpPersistentSession {
  return new AcpPersistentSession(options);
}
