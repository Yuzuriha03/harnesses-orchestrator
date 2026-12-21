import type { PreparedRun, SandboxMode, TokenUsage } from "../types.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";
import {
  contentToText,
  extractErrorDetail,
  formatToolArgs,
} from "../util.ts";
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
import { evaluateCanUseToolDecision } from "./stream-json.ts";

const FACTORY_API_VERSION = "1.0.0";
const INTERRUPT_WAIT_MS = 1200;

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
  accepted: boolean;
  requestId: number | null;
  finalMessage: string;
  streamText: string;
  thinkingBuffer: string;
  lastError: string;
  emittedErrors: Set<string>;
  usage: TokenUsage | null;
  toolNames: Map<string, string>;
  seenToolResults: Set<string>;
  emittedMessages: Set<string>;
  emittedThinking: Set<string>;
}

function isCompletionType(type: string, status: string): boolean {
  const value = type.trim().toLowerCase();
  const lowerStatus = status.trim().toLowerCase();
  if (
    value === "idle" ||
    value === "turn_end" ||
    value === "turn_completed" ||
    value === "turn_complete" ||
    value === "completed" ||
    value === "done" ||
    value === "completion" ||
    value === "finished" ||
    value === "session_idle" ||
    value === "session_completed" ||
    value.endsWith(":turn_end") ||
    value.endsWith("turn_end") ||
    value.endsWith("turn_completed") ||
    value.endsWith("_idle")
  ) {
    return true;
  }
  if (lowerStatus === "idle" || lowerStatus === "turn_end") return true;
  if (
    lowerStatus === "completed" &&
    (!value || value === "session" || value === "turn" || value === "agent")
  ) {
    return true;
  }
  return false;
}

const DROID_READONLY_NAMES = new Set([
  "read",
  "readfile",
  "readmanyfiles",
  "grep",
  "grepsearch",
  "glob",
  "globsearch",
  "ls",
  "list",
  "listdirectory",
  "find",
  "view",
  "think",
  "todoread",
  "notebookread",
  "getfile",
]);

function isDroidReadOnlyTool(
  toolName: string,
  params: Record<string, unknown>,
): boolean {
  const candidates = [
    toolName,
    params.kind,
    params.action,
    params.operation,
    params.toolKind,
    params.tool_name,
  ]
    .filter((part): part is string => typeof part === "string")
    .map((part) => part.trim().toLowerCase().replace(/[^a-z0-9]/g, ""))
    .filter(Boolean);
  if (candidates.length === 0) return false;
  return candidates.every((name) => DROID_READONLY_NAMES.has(name));
}

export interface DroidJsonRpcSessionOptions {
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export class DroidJsonRpcSession implements LiveBidirectionalSession {
  readonly protocol = "droid-jsonrpc" as const;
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
  private nextId = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private activeTurn: ActiveTurn | null = null;

  constructor(options: DroidJsonRpcSessionOptions) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "droid-jsonrpc",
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
    if (prep.model !== this.model) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if ((prep.reasoning_effort ?? null) !== this.effort) return false;
    if (!this.sessionIdValue) return false;
    if (prep.resumeSessionId && prep.resumeSessionId !== this.sessionIdValue) {
      return false;
    }
    return true;
  }

  private deadMessage(): string {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2000);
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `Droid JSON-RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Droid JSON-RPC process is not available.";
  }

  private writeMessage(
    payload: Record<string, unknown>,
  ): boolean {
    return this.stdio.writeJson({
      jsonrpc: "2.0",
      factoryApiVersion: FACTORY_API_VERSION,
      ...payload,
    });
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
      const ok = this.writeMessage({
        type: "request",
        id,
        method,
        params,
      });
      if (!ok) {
        this.pending.delete(String(id));
        reject(new Error(`Failed to write Droid request '${method}'.`));
      }
    });
  }

  private request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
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
      const detail = extractErrorDetail(msg.error) || "Droid RPC error.";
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
    if (method) {
      if (msg.id !== undefined && msg.id !== null) {
        this.handleReverseRequest(msg, method);
      } else {
        this.handleNotification(method, asRecord(msg.params));
      }
      return;
    }
    if (msg.id !== undefined && msg.id !== null) {
      this.handleResponse(msg);
      return;
    }
    if (
      msg.type === "notification" ||
      msg.type === "event" ||
      msg.type === "droid.session_notification"
    ) {
      const params = asRecord(msg.params ?? msg);
      this.handleNotification(
        firstString(msg.method, msg.event, msg.name, String(msg.type)),
        params,
      );
    }
  }

  private handleReverseRequest(
    msg: Record<string, unknown>,
    method: string,
  ): void {
    const id = msg.id;
    const params = asRecord(msg.params);
    const turn = this.activeTurn;
    const turnActive = Boolean(turn && !turn.settled);
    const sandbox: SandboxMode = turnActive
      ? (turn!.prep.sandbox ?? this.sandbox ?? "read-only")
      : "read-only";
    const cwd = turnActive ? (turn!.prep.cwd ?? this.cwd) : this.cwd;
    const respondResult = (result: unknown): void => {
      this.writeMessage({
        type: "response",
        id,
        result,
      });
    };
    const respondError = (code: number, message: string): void => {
      this.writeMessage({
        type: "response",
        id,
        error: { code, message },
      });
    };

    if (method === "droid.request_permission") {
      if (!turnActive) {
        respondResult({
          allowed: false,
          approved: false,
          decision: "deny",
        });
        return;
      }
      const toolName = firstString(
        params.toolName,
        params.tool_name,
        params.name,
        asRecord(params.tool).name,
        params.tool,
        params.kind,
        params.action,
      );
      const nestedInput = asRecord(params.input);
      const syntheticInput: Record<string, unknown> = {
        ...params,
        ...nestedInput,
      };
      let allow = false;
      if (sandbox === "danger-full-access") {
        allow = true;
      } else if (isDroidReadOnlyTool(toolName, params)) {
        allow = true;
      } else if (sandbox === "read-only") {
        allow = false;
      } else {
        const decision = evaluateCanUseToolDecision(
          "workspace-write",
          cwd,
          toolName,
          syntheticInput,
        );
        allow = decision.behavior === "allow";
      }
      respondResult({
        allowed: allow,
        approved: allow,
        decision: allow ? "allow" : "deny",
      });
      return;
    }

    if (method === "droid.ask_user") {
      respondResult({ cancelled: true, answer: null });
      return;
    }

    respondError(-32601, "Method not supported by client");
  }

  private unwrapNotification(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    let payload: Record<string, unknown> = params;
    for (const key of ["notification", "event", "update", "data"]) {
      const nested = payload[key];
      if (isPlainObject(nested)) {
        payload = { ...payload, ...nested };
      }
    }
    return payload;
  }

  private handleNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    const payload = this.unwrapNotification(params);
    const turn = this.activeTurn;

    const sessionId = firstString(
      payload.sessionId,
      payload.session_id,
      params.sessionId,
    );
    if (sessionId && !this.sessionIdValue) {
      this.sessionIdValue = sessionId;
      turn?.job.setSessionId(sessionId);
    }

    if (turn && !turn.settled) turn.accepted = true;

    const usageRaw =
      payload.usage ??
      payload.tokenUsage ??
      payload.token_usage ??
      payload.stats;
    if (usageRaw !== undefined) {
      const normalized = normalizeUsage(usageRaw);
      if (normalized && turn && !turn.settled) {
        turn.usage = mergeUsage(turn.usage, normalized);
        if (turn.usage) turn.job.setUsage?.(turn.usage);
      }
    }

    const type = firstString(payload.type, payload.kind, payload.event);
    const status = firstString(payload.status);
    const methodTail = method.includes(".")
      ? method.slice(method.lastIndexOf(".") + 1)
      : method;
    const kind = (type || (method !== "droid.session_notification" ? methodTail : status)).toLowerCase();

    if (payload.error !== undefined || kind.includes("error")) {
      const detail =
        extractErrorDetail(payload.error ?? payload.message ?? payload) ||
        "Droid error.";
      if (turn && !turn.settled) {
        turn.lastError = detail;
        if (!turn.emittedErrors.has(detail)) {
          turn.emittedErrors.add(detail);
          turn.job.addEvent("error", "Droid error", detail);
        }
        turn.job.updateActivity(`Error: ${detail}`);
      }
    }

    if (
      turn &&
      !turn.settled &&
      (kind === "tool_result" ||
        kind === "toolresult" ||
        kind === "tool_call_result" ||
        kind === "function_response" ||
        (kind.includes("tool") &&
          (kind.includes("result") || kind.includes("response"))))
    ) {
      this.handleToolResult(turn, payload);
      return;
    }

    if (
      turn &&
      !turn.settled &&
      (kind === "tool_call" ||
        kind === "toolcall" ||
        kind === "tool_use" ||
        kind === "function_call" ||
        (kind.includes("tool") &&
          (kind.includes("call") ||
            kind.includes("use") ||
            kind.includes("start"))))
    ) {
      this.handleToolCall(turn, payload);
      return;
    }

    if (
      turn &&
      (!turn.settled || turn.thinkingBuffer || turn.streamText) &&
      (kind.includes("thinking") ||
        kind.includes("thought") ||
        kind.includes("reasoning"))
    ) {
      this.handleThinking(turn, payload, kind);
      return;
    }

    if (
      turn &&
      (kind.includes("message") ||
        kind.includes("assistant") ||
        kind.includes("text") ||
        kind.includes("delta") ||
        kind.includes("completion") ||
        kind.includes("result") ||
        kind.includes("output")) &&
      !kind.includes("tool") &&
      !kind.includes("session") &&
      !kind.includes("usage") &&
      !kind.includes("token")
    ) {
      this.handleAssistantText(turn, payload, kind);
      if (!turn.settled && (kind === "result" || kind === "completion")) {
        this.finishFromCompletion(turn, payload);
        return;
      }
      if (turn.settled) return;
    }

    if (!turn || turn.settled) {
      if (isCompletionType(kind, status) && turn) {
        this.finishFromCompletion(turn, payload);
      }
      return;
    }

    if (isCompletionType(kind, status)) {
      this.finishFromCompletion(turn, payload);
      return;
    }

    if (kind === "error" || kind.endsWith("_error")) {
      this.finishTurn(
        turn,
        makeErrorTurnResult(turn.lastError || "Droid turn failed.", {
          turnAccepted: turn.accepted,
          exitCode: 1,
        }),
      );
    }
  }

  private flushThinking(turn: ActiveTurn): void {
    const text = turn.thinkingBuffer.trim();
    turn.thinkingBuffer = "";
    if (!text) return;
    if (turn.emittedThinking.has(text)) return;
    turn.emittedThinking.add(text);
    turn.job.addEvent("thinking", "Thinking", text);
  }

  private flushStreamText(turn: ActiveTurn): void {
    const text = turn.streamText.trim();
    turn.streamText = "";
    if (!text) return;
    if (turn.emittedMessages.has(text)) return;
    turn.emittedMessages.add(text);
    turn.finalMessage = text;
    turn.job.addEvent("message", "Assistant message", text);
    turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
  }

  private handleThinking(
    turn: ActiveTurn,
    payload: Record<string, unknown>,
    kind: string,
  ): void {
    const text = firstString(
      payload.delta,
      payload.text,
      payload.thinking,
      payload.thought,
    ) || contentToText(payload.content ?? payload.message ?? "").trim();
    if (!text) return;
    turn.job.markFirstToken?.();
    const isDelta = kind.includes("delta") || payload.delta !== undefined;
    if (isDelta) {
      turn.thinkingBuffer += text;
      turn.job.updateActivity(
        `Thinking: ${turn.thinkingBuffer.replace(/\s+/g, " ").trim().slice(0, 120)}`,
      );
      return;
    }
    this.flushThinking(turn);
    if (!turn.emittedThinking.has(text)) {
      turn.emittedThinking.add(text);
      turn.job.addEvent("thinking", "Thinking", text);
    }
    turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }

  private handleAssistantText(
    turn: ActiveTurn,
    payload: Record<string, unknown>,
    kind: string,
  ): void {
    const raw =
      payload.delta ??
      payload.text ??
      payload.content ??
      payload.message ??
      payload.result;
    let text = "";
    if (typeof raw === "string") text = raw;
    else if (raw !== undefined && raw !== null) text = contentToText(raw);
    if (!text.trim()) return;
    turn.job.markFirstToken?.();
    const isDelta =
      kind.includes("delta") ||
      payload.delta !== undefined ||
      kind.includes("chunk");
    if (isDelta) {
      turn.streamText += text;
      turn.job.updateActivity(
        `Writing: ${turn.streamText.replace(/\s+/g, " ").trim().slice(0, 120)}`,
      );
      return;
    }
    this.flushThinking(turn);
    const combined = turn.streamText
      ? `${turn.streamText}${text}`
      : text.trim();
    turn.streamText = "";
    if (!turn.emittedMessages.has(combined)) {
      turn.emittedMessages.add(combined);
      turn.finalMessage = combined;
      turn.job.addEvent("message", "Assistant message", combined);
      turn.job.updateActivity(`Message: ${combined.slice(0, 120)}`);
    }
  }

  private handleToolCall(
    turn: ActiveTurn,
    payload: Record<string, unknown>,
  ): void {
    this.flushThinking(turn);
    turn.job.markGenerationEnd?.();
    const name = firstString(
      payload.toolName,
      payload.tool_name,
      payload.name,
      asRecord(payload.tool).name,
      payload.tool,
      "tool",
    );
    const id = firstString(
      payload.toolCallId,
      payload.tool_call_id,
      payload.call_id,
      payload.id,
    );
    if (id) turn.toolNames.set(id, name);
    const args =
      payload.parameters ??
      payload.arguments ??
      payload.args ??
      payload.input ??
      {};
    turn.job.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args),
    );
    turn.job.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolResult(
    turn: ActiveTurn,
    payload: Record<string, unknown>,
  ): void {
    this.flushThinking(turn);
    const id = firstString(
      payload.toolCallId,
      payload.tool_call_id,
      payload.tool_use_id,
      payload.call_id,
      payload.id,
    );
    const name = firstString(
      payload.toolName,
      payload.tool_name,
      payload.name,
      id ? turn.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      payload.isError === true ||
      payload.is_error === true ||
      payload.success === false ||
      firstString(payload.status).toLowerCase() === "failed" ||
      firstString(payload.status).toLowerCase() === "error";
    const key = id || `${name}:${contentToText(payload.result ?? payload.output ?? payload.value ?? "")}`;
    if (turn.seenToolResults.has(key)) return;
    turn.seenToolResults.add(key);
    const raw =
      payload.value ??
      payload.result ??
      payload.output ??
      payload.content ??
      payload.error;
    const text =
      contentToText(raw ?? "").trim() ||
      (isError ? "Tool returned an error." : "Tool completed.");
    turn.job.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text,
    );
    turn.job.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`,
    );
    turn.job.markGenerationStart?.();
  }

  private finishFromCompletion(
    turn: ActiveTurn,
    payload: Record<string, unknown>,
  ): void {
    this.flushThinking(turn);
    const finalRaw =
      payload.finalText ??
      payload.result ??
      payload.text ??
      payload.message ??
      payload.summary;
    let text = "";
    if (typeof finalRaw === "string") text = finalRaw.trim();
    else if (finalRaw !== undefined && finalRaw !== null) {
      text = contentToText(finalRaw).trim();
    }
    if (text && !turn.emittedMessages.has(text)) {
      turn.emittedMessages.add(text);
      turn.finalMessage = text;
      turn.job.addEvent("message", "Assistant message", text);
    }
    this.flushStreamText(turn);
    const error = turn.lastError.trim();
    this.finishTurn(turn, {
      finalOutput: turn.finalMessage || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.usage,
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
      `Droid JSON-RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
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

  private async ensureHandshake(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<void> {
    if (this.handshakeDone) {
      if (this.sessionIdValue) job.setSessionId(this.sessionIdValue);
      return;
    }
    if (!this.isAlive()) throw new Error(this.deadMessage());
    const params: Record<string, unknown> = {};
    let result: unknown;
    if (prep.resumeSessionId) {
      params.sessionId = prep.resumeSessionId;
      params.cwd = prep.cwd;
      result = await this.request("droid.load_session", params);
    } else {
      params.cwd = prep.cwd;
      if (prep.model && prep.model !== "default") params.model = prep.model;
      if (prep.reasoning_effort) params.reasoningEffort = prep.reasoning_effort;
      result = await this.request("droid.initialize_session", params);
    }
    const resultRec = asRecord(result);
    const sessionRec = asRecord(resultRec.session);
    const sessionId = firstString(
      resultRec.sessionId,
      resultRec.session_id,
      sessionRec.id,
      prep.resumeSessionId ?? undefined,
    );
    if (!sessionId) {
      throw new Error("Droid session did not return a sessionId.");
    }
    this.sessionIdValue = sessionId;
    job.setSessionId(sessionId);
    this.handshakeDone = true;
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
      await this.ensureHandshake(job, prep);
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
    const turn: ActiveTurn = {
      job,
      prep,
      tracker,
      resolve: resolveTurn,
      settleWaiters: new Set(),
      settled: false,
      accepted: false,
      requestId: null,
      finalMessage: "",
      streamText: "",
      thinkingBuffer: "",
      lastError: "",
      emittedErrors: new Set(),
      usage: null,
      toolNames: new Map(),
      seenToolResults: new Set(),
      emittedMessages: new Set(),
      emittedThinking: new Set(),
    };
    this.activeTurn = turn;

    const requestId = this.nextId++;
    turn.requestId = requestId;
    void this.requestWithId(requestId, "droid.add_user_message", {
      sessionId: this.sessionIdValue,
      text: prep.prompt,
      message: prep.prompt,
    })
      .then((result) => {
        if (turn.settled) return;
        turn.accepted = true;
        if (typeof result === "string") {
          this.finishFromCompletion(turn, { finalText: result });
          return;
        }
        const resultRec = asRecord(result);
        if (
          typeof resultRec.text === "string" ||
          typeof resultRec.finalText === "string" ||
          typeof resultRec.message === "string" ||
          typeof resultRec.result === "string" ||
          typeof resultRec.content === "string"
        ) {
          this.finishFromCompletion(turn, resultRec);
        } else {
          this.finishFromCompletion(turn, {});
        }
      })
      .catch((error) => {
        if (turn.settled) return;
        const detail = error instanceof Error ? error.message : String(error);
        const hasRpcCode =
          typeof error === "object" &&
          error !== null &&
          typeof (error as { code?: unknown }).code === "number";
        const preTurnFailure =
          !hasRpcCode && !turn.accepted && !turn.tracker.activityEmitted();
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
    if (!this.isAlive() || !turn || turn.settled) return false;
    const id = this.nextId++;
    return this.writeMessage({
      type: "request",
      id,
      method: "droid.add_user_message",
      params: {
        sessionId: this.sessionIdValue,
        text: prompt,
        message: prompt,
      },
    });
  }

  async interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean> {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    void this.request("droid.interrupt_session", {
      sessionId: this.sessionIdValue,
    }).catch(() => {});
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
      const detail = "Droid JSON-RPC session closed.";
      for (const [id, entry] of [...this.pending.entries()]) {
        this.pending.delete(id);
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
    }
    await this.stdio.close(timeoutMs);
  }
}

export function createDroidJsonRpcSession(
  options: DroidJsonRpcSessionOptions,
): DroidJsonRpcSession {
  return new DroidJsonRpcSession(options);
}
