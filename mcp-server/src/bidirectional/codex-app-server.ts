import { SERVER_INFO } from "../config.ts";
import type { PreparedRun, SandboxMode, TokenUsage } from "../types.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";
import {
  contentToText,
  extractErrorDetail,
  formatJsonText,
  formatToolArgs,
} from "../util.ts";
import {
  StdioChild,
  asRecord,
  firstString,
  isPathInsideCwd,
  isPlainObject,
  makeErrorTurnResult,
  safeJsonStringify,
  trackTurnActivity,
  type LiveBidirectionalSession,
  type LiveTurnResult,
  type TrackedJob,
} from "./line-channel.ts";

const INTERRUPT_WAIT_MS = 1500;

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface TokenSnapshot {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

interface ActiveTurn {
  job: BidirectionalJobTarget;
  prep: PreparedRun;
  tracker: TrackedJob;
  resolve: (result: LiveTurnResult) => void;
  settleWaiters: Set<() => void>;
  settled: boolean;
  accepted: boolean;
  activeTurnId: string | null;
  finalMessage: string;
  itemText: Map<string, string>;
  reasoningBuffers: Map<string, string>;
  reasoningEmitted: Set<string>;
  emittedMessages: Set<string>;
  lastError: string;
  emittedErrors: Set<string>;
  baselineUsage: TokenSnapshot | null;
  turnUsage: TokenUsage | null;
}

function readFiniteNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    if (record[key] === undefined) continue;
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function parseTokenSnapshot(raw: unknown): TokenSnapshot | null {
  if (!isPlainObject(raw)) return null;
  const totalTokens = readFiniteNumber(raw, [
    "totalTokens",
    "total_tokens",
    "total",
  ]);
  const inputTokens = readFiniteNumber(raw, ["inputTokens", "input_tokens"]);
  const cachedInputTokens = readFiniteNumber(raw, [
    "cachedInputTokens",
    "cached_input_tokens",
    "cacheReadInputTokens",
  ]);
  const cacheWriteInputTokens = readFiniteNumber(raw, [
    "cacheWriteInputTokens",
    "cache_write_input_tokens",
    "cacheCreationInputTokens",
  ]);
  const outputTokens = readFiniteNumber(raw, ["outputTokens", "output_tokens"]);
  const reasoningOutputTokens = readFiniteNumber(raw, [
    "reasoningOutputTokens",
    "reasoning_output_tokens",
    "reasoningTokens",
  ]);
  if (
    totalTokens === undefined &&
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteInputTokens === undefined &&
    outputTokens === undefined &&
    reasoningOutputTokens === undefined
  ) {
    return null;
  }
  return {
    totalTokens: totalTokens ?? 0,
    inputTokens: inputTokens ?? 0,
    cachedInputTokens: cachedInputTokens ?? 0,
    cacheWriteInputTokens: cacheWriteInputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    reasoningOutputTokens: reasoningOutputTokens ?? 0,
  };
}

function subtractSnapshots(
  current: TokenSnapshot,
  baseline: TokenSnapshot | null,
): TokenSnapshot {
  const base = baseline ?? {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
  };
  return {
    totalTokens: Math.max(0, current.totalTokens - base.totalTokens),
    inputTokens: Math.max(0, current.inputTokens - base.inputTokens),
    cachedInputTokens: Math.max(
      0,
      current.cachedInputTokens - base.cachedInputTokens,
    ),
    cacheWriteInputTokens: Math.max(
      0,
      current.cacheWriteInputTokens - base.cacheWriteInputTokens,
    ),
    outputTokens: Math.max(0, current.outputTokens - base.outputTokens),
    reasoningOutputTokens: Math.max(
      0,
      current.reasoningOutputTokens - base.reasoningOutputTokens,
    ),
  };
}

function addSnapshots(a: TokenSnapshot, b: TokenSnapshot): TokenSnapshot {
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens,
  };
}

function snapshotToUsage(delta: TokenSnapshot): TokenUsage {
  const nonCachedInput = Math.max(
    0,
    delta.inputTokens - delta.cachedInputTokens,
  );
  return {
    input_tokens: nonCachedInput,
    cache_read_tokens: delta.cachedInputTokens,
    cache_creation_tokens: delta.cacheWriteInputTokens,
    output_tokens: delta.outputTokens,
    reasoning_tokens: delta.reasoningOutputTokens,
    total_tokens: delta.totalTokens,
  };
}

function sandboxPolicyFor(
  sandbox: SandboxMode,
  cwd: string,
): Record<string, unknown> {
  if (sandbox === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (sandbox === "read-only") {
    return { type: "readOnly", networkAccess: false };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [cwd],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function candidatePathsFromParams(params: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const seen = new Set<unknown>();
  const pathKeys = new Set([
    "path",
    "file_path",
    "filepath",
    "file",
    "files",
    "paths",
    "target_path",
    "targetpath",
    "new_path",
    "newpath",
    "old_path",
    "oldpath",
    "changes",
  ]);
  const collect = (value: unknown, keyHint: string, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === "string") {
      if (pathKeys.has(keyHint) && value.trim()) paths.push(value.trim());
      return;
    }
    if (typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") {
          if (pathKeys.has(keyHint) && entry.trim()) paths.push(entry.trim());
        } else if (isPlainObject(entry)) {
          const path = firstString(
            entry.path,
            entry.file_path,
            entry.filePath,
            entry.file,
            entry.target_path,
          );
          if (path) paths.push(path);
          else collect(entry, keyHint, depth + 1);
        }
      }
      return;
    }
    if (!isPlainObject(value)) return;
    const isPathMap =
      keyHint === "changes" || keyHint === "files" || keyHint === "paths";
    for (const [key, entry] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (
        isPathMap &&
        (key.includes("/") || key.includes("\\") || key.includes("."))
      ) {
        paths.push(key);
      }
      if (typeof entry === "string" && pathKeys.has(lower)) {
        if (entry.trim()) paths.push(entry.trim());
        continue;
      }
      if (pathKeys.has(lower) || isPlainObject(entry) || Array.isArray(entry)) {
        collect(entry, lower, depth + 1);
      }
    }
  };
  collect(params, "params", 0);
  // Support patch payloads carrying "*** Add/Update/Delete File:" and "*** Move/Rename/Copy to:" headers,
  // plus unified diff "--- a/..." / "+++ b/..." headers.
  for (const key of ["patch", "input", "diff"]) {
    const raw = params[key];
    if (typeof raw !== "string") continue;
    const headerRegex =
      /^\*\*\* (?:(?:Add|Update|Delete) File|(?:Move|Rename|Copy) to): (.+)$/gm;
    for (const match of raw.matchAll(headerRegex)) {
      const value = match[1]?.trim();
      if (value) paths.push(value);
    }
    const unknownStarHeaderRegex = /^\*\*\* (?!Begin Patch\b|End Patch\b|End of File\b)[^:\r\n]+: (.+)$/gm;
    for (const match of raw.matchAll(unknownStarHeaderRegex)) {
      const value = match[1]?.trim();
      if (value) paths.push(value);
    }
    const unifiedRegex = /^(?:\+\+\+|---) (?:[ab]\/)?([^\t\r\n]+)$/gm;
    for (const match of raw.matchAll(unifiedRegex)) {
      const value = match[1]?.trim();
      if (value && value !== "/dev/null" && value !== "dev/null") {
        paths.push(value);
      }
    }
  }
  return [...new Set(paths)];
}

export interface CodexAppServerSessionOptions {
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export class CodexAppServerSession implements LiveBidirectionalSession {
  readonly protocol = "codex-app-server" as const;
  readonly supportsLiveSteer = true;

  private readonly stdio: StdioChild;
  private cwd: string;
  private model = "";
  private sandbox: SandboxMode | null = null;
  private handshakeDone = false;
  private closed = false;
  private nextId = 1;
  private threadIdValue: string | null = null;
  private lastTotalUsage: TokenSnapshot | null = null;
  private usageMode: "total" | "last" | null = null;
  private resumedWithoutBaseline = false;
  private readonly pending = new Map<string, PendingRequest>();
  private activeTurn: ActiveTurn | null = null;

  constructor(options: CodexAppServerSessionOptions) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "codex-app-server",
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }

  get child() {
    return this.stdio.child;
  }

  get sessionId(): string | null {
    return this.threadIdValue;
  }

  isAlive(): boolean {
    return !this.closed && this.stdio.isAlive();
  }

  canReuseFor(prep: PreparedRun): boolean {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (!this.threadIdValue) return false;
    if (
      prep.resumeSessionId &&
      prep.resumeSessionId !== this.threadIdValue
    ) {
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
      return `Codex app-server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Codex app-server is not available.";
  }

  private request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      const entry: PendingRequest = { resolve, reject };
      this.pending.set(String(id), entry);
      const ok = this.stdio.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        params,
      });
      if (!ok) {
        this.clearPending(String(id));
        reject(new Error(`Failed to write Codex RPC '${method}' request.`));
      }
    });
  }

  private notify(method: string, params?: Record<string, unknown>): boolean {
    return this.stdio.writeJson({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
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
    this.clearPending(id);
    if (msg.error !== undefined && msg.error !== null) {
      const errorRecord = asRecord(msg.error);
      const detail = extractErrorDetail(msg.error) || "Codex RPC error.";
      const error = new Error(detail) as Error & { code?: number | string };
      if (errorRecord.code !== undefined) error.code = errorRecord.code as number | string;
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
    const prep = turnActive ? turn?.prep : undefined;
    const sandbox: SandboxMode =
      prep?.sandbox ?? this.sandbox ?? "read-only";
    const cwd = prep?.cwd ?? this.cwd;
    const respondResult = (result: unknown): void => {
      this.stdio.writeJson({ jsonrpc: "2.0", id, result });
    };
    const respondError = (code: number, message: string): void => {
      this.stdio.writeJson({ jsonrpc: "2.0", id, error: { code, message } });
    };

    if (!turnActive) {
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "execCommandApproval" ||
        method === "item/fileChange/requestApproval" ||
        method === "applyPatchApproval" ||
        method === "item/permissions/requestApproval"
      ) {
        respondResult({ decision: "decline" });
        return;
      }
      if (method === "item/tool/requestUserInput") {
        respondResult({ answers: {} });
        return;
      }
      if (method === "mcpServer/elicitation/request") {
        respondResult({ action: "decline" });
        return;
      }
      respondError(-32601, "Method not supported by client");
      return;
    }

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "execCommandApproval"
    ) {
      respondResult({
        decision: sandbox === "danger-full-access" ? "accept" : "decline",
      });
      return;
    }

    if (
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval"
    ) {
      if (sandbox === "danger-full-access") {
        respondResult({ decision: "accept" });
        return;
      }
      if (sandbox === "read-only") {
        respondResult({ decision: "decline" });
        return;
      }
      const candidates = candidatePathsFromParams(params);
      if (candidates.length === 0) {
        respondResult({ decision: "decline" });
        return;
      }
      const allInside = candidates.every((candidate) =>
        isPathInsideCwd(cwd, candidate),
      );
      respondResult({ decision: allInside ? "accept" : "decline" });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      respondResult({
        decision: sandbox === "danger-full-access" ? "accept" : "decline",
      });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      respondResult({ answers: {} });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      respondResult({ action: "decline" });
      return;
    }

    respondError(-32601, "Method not supported by client");
  }

  private handleNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method === "thread/tokenUsage/updated") {
      this.handleTokenUsage(params);
      return;
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    switch (method) {
      case "turn/started": {
        const turnRec = asRecord(params.turn);
        const id = firstString(turnRec.id, params.turnId);
        if (id) turn.activeTurnId = id;
        turn.accepted = true;
        turn.job.markGenerationStart?.();
        break;
      }
      case "item/agentMessage/delta": {
        const itemId = firstString(
          params.itemId,
          params.item_id,
          asRecord(params.item).id,
          "agent",
        );
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        turn.job.markFirstToken?.();
        const next = `${turn.itemText.get(itemId) ?? ""}${delta}`;
        turn.itemText.set(itemId, next);
        turn.job.updateActivity(
          `Writing: ${next.replace(/\s+/g, " ").trim().slice(0, 120)}`,
        );
        break;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const itemId = firstString(
          params.itemId,
          params.item_id,
          asRecord(params.item).id,
          "reasoning",
        );
        const delta =
          typeof params.delta === "string"
            ? params.delta
            : typeof params.text === "string"
              ? params.text
              : "";
        if (!delta) break;
        turn.job.markFirstToken?.();
        const next = `${turn.reasoningBuffers.get(itemId) ?? ""}${delta}`;
        turn.reasoningBuffers.set(itemId, next);
        turn.job.updateActivity(
          `Thinking: ${next.replace(/\s+/g, " ").trim().slice(0, 120)}`,
        );
        break;
      }
      case "item/started": {
        const item = asRecord(params.item ?? params);
        this.handleItemStarted(turn, item);
        break;
      }
      case "item/completed": {
        const item = asRecord(params.item ?? params);
        this.handleItemCompleted(turn, item);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(params.error ?? params.message ?? params) ||
          "Codex error.";
        turn.lastError = detail;
        if (!turn.emittedErrors.has(detail)) {
          turn.emittedErrors.add(detail);
          turn.job.addEvent("error", "Codex error", detail);
        }
        turn.job.updateActivity(`Error: ${detail}`);
        break;
      }
      case "turn/completed": {
        this.handleTurnCompleted(turn, params);
        break;
      }
      default:
        break;
    }
  }

  private handleTokenUsage(params: Record<string, unknown>): void {
    const tokenUsage = isPlainObject(params.tokenUsage)
      ? params.tokenUsage
      : params;
    const totalRaw = tokenUsage.total;
    const lastRaw = tokenUsage.last;
    const current = parseTokenSnapshot(totalRaw);
    const last = parseTokenSnapshot(lastRaw);
    const turn = this.activeTurn;

    if (current && this.usageMode !== "last") {
      this.usageMode = "total";
      if (!turn || turn.settled) {
        this.lastTotalUsage = current;
        this.resumedWithoutBaseline = false;
        return;
      }
      if (this.resumedWithoutBaseline && turn.baselineUsage === null) {
        turn.baselineUsage = last
          ? subtractSnapshots(current, last)
          : current;
        this.resumedWithoutBaseline = false;
      }
      const delta = subtractSnapshots(current, turn.baselineUsage);
      this.lastTotalUsage = current;
      const usage = snapshotToUsage(delta);
      turn.turnUsage = usage;
      turn.job.setUsage?.(usage);
      return;
    }
    if (last && this.usageMode !== "total") {
      this.usageMode = "last";
      if (!turn || turn.settled) {
        this.lastTotalUsage = addSnapshots(
          this.lastTotalUsage ?? {
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last,
        );
        return;
      }
      this.lastTotalUsage = addSnapshots(
        this.lastTotalUsage ?? {
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
        },
        last,
      );
      const usage = snapshotToUsage(last);
      turn.turnUsage = usage;
      turn.job.setUsage?.(usage);
    }
  }

  private flushReasoning(turn: ActiveTurn, onlyId?: string): void {
    const ids = onlyId ? [onlyId] : [...turn.reasoningBuffers.keys()];
    for (const id of ids) {
      const text = (turn.reasoningBuffers.get(id) ?? "").trim();
      turn.reasoningBuffers.delete(id);
      if (!text) continue;
      if (turn.reasoningEmitted.has(id)) continue;
      turn.reasoningEmitted.add(id);
      turn.job.addEvent("thinking", "Thinking", text);
    }
  }

  private handleItemStarted(
    turn: ActiveTurn,
    item: Record<string, unknown>,
  ): void {
    const type = firstString(item.type);
    const itemId = firstString(item.id, "item");
    if (type === "reasoning") {
      turn.job.updateActivity("Reasoning...");
      return;
    }
    if (type === "agentMessage") {
      turn.job.markFirstToken?.();
      const existing = turn.itemText.get(itemId);
      if (existing) {
        turn.job.updateActivity(
          `Writing: ${existing.replace(/\s+/g, " ").trim().slice(0, 120)}`,
        );
      }
      return;
    }
    if (type === "commandExecution") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const command =
        typeof item.command === "string"
          ? item.command
          : Array.isArray(item.command)
            ? item.command.join(" ")
            : formatJsonText(item.command ?? "");
      turn.job.addEvent("tool_call", "Tool call: bash", command);
      turn.job.updateActivity(`Running: ${command.slice(0, 120)}`);
      return;
    }
    if (type === "mcpToolCall" || type === "dynamicToolCall") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const name = firstString(
        item.tool,
        item.name,
        item.server,
        type === "mcpToolCall" ? "mcp_tool" : "tool",
      );
      const args = item.arguments ?? item.args ?? item.input ?? {};
      turn.job.addEvent(
        "tool_call",
        `Tool call: ${name}`,
        typeof args === "string" ? args : formatToolArgs(args),
      );
      turn.job.updateActivity(`Calling tool: ${name}`);
      return;
    }
    if (type === "webSearch") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const payload = item.query ?? item.arguments ?? item;
      turn.job.addEvent(
        "tool_call",
        "Tool call: web_search",
        typeof payload === "string" ? payload : safeJsonStringify(payload),
      );
      turn.job.updateActivity("Searching the web");
      return;
    }
    if (type === "fileChange") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      turn.job.updateActivity("Applying file changes...");
    }
  }

  private handleItemCompleted(
    turn: ActiveTurn,
    item: Record<string, unknown>,
  ): void {
    const type = firstString(item.type);
    const itemId = firstString(item.id, "");
    if (type === "agentMessage") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const deltaText = itemId ? turn.itemText.get(itemId) ?? "" : "";
      if (itemId) turn.itemText.delete(itemId);
      let text = "";
      if (typeof item.text === "string" && item.text.trim()) {
        text = item.text.trim();
      } else if (deltaText.trim()) {
        text = deltaText.trim();
      } else {
        text = contentToText(item.content ?? item.message ?? "").trim();
      }
      if (!text && turn.itemText.size > 0) {
        const leftover = [...turn.itemText.values()].join("").trim();
        turn.itemText.clear();
        text = leftover;
      }
      if (text) {
        const key = itemId || `text:${text}`;
        if (!turn.emittedMessages.has(key)) {
          turn.emittedMessages.add(key);
          turn.finalMessage = text;
          turn.job.addEvent("message", "Assistant message", text);
          turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
        }
      }
      return;
    }
    if (type === "reasoning") {
      turn.job.markGenerationEnd?.();
      const key = itemId || "reasoning";
      const buffered = turn.reasoningBuffers.get(key) ?? "";
      turn.reasoningBuffers.delete(key);
      let text = "";
      if (typeof item.text === "string" && item.text.trim()) {
        text = item.text.trim();
      } else if (item.summary !== undefined) {
        text = contentToText(item.summary).trim();
      } else if (typeof item.content === "string") {
        text = item.content.trim();
      } else {
        text = buffered.trim();
      }
      if (text && !turn.reasoningEmitted.has(key)) {
        turn.reasoningEmitted.add(key);
        turn.job.addEvent("thinking", "Thinking", text);
        turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
      }
      return;
    }
    if (type === "commandExecution") {
      const exitCode =
        typeof item.exitCode === "number"
          ? item.exitCode
          : typeof item.exit_code === "number"
            ? item.exit_code
            : 0;
      const title = `${exitCode !== 0 ? "Tool error" : "Tool result"}: bash (exit ${exitCode})`;
      const output =
        firstString(
          item.aggregatedOutput,
          item.aggregated_output,
          item.output,
          typeof item.content === "string" ? item.content : "",
        ) || "(no output)";
      turn.job.addEvent("tool_result", title, output);
      turn.job.updateActivity(
        exitCode !== 0 ? "Tool failed: bash" : "Tool finished: bash",
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (type === "fileChange") {
      this.flushReasoning(turn);
      const changes = Array.isArray(item.changes)
        ? item.changes
        : Array.isArray(item.files)
          ? item.files
          : [];
      const displayLines: string[] = [];
      for (const change of changes) {
        const rec = asRecord(change);
        const changePath = firstString(
          rec.path,
          rec.file_path,
          rec.filePath,
          rec.file,
          typeof change === "string" ? change : "",
        );
        const kind = firstString(rec.kind, rec.type);
        const payload: Record<string, unknown> = { path: changePath };
        if (rec.kind !== undefined) payload.kind = rec.kind;
        else if (kind) payload.kind = kind;
        turn.job.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          JSON.stringify(payload),
        );
        displayLines.push(kind ? `${kind}: ${changePath}` : changePath);
      }
      const failed =
        firstString(item.status).toLowerCase() === "failed" ||
        item.isError === true;
      const resultText =
        displayLines.filter(Boolean).join("\n") ||
        formatJsonText(item.changes ?? item.files ?? []);
      turn.job.addEvent(
        "tool_result",
        failed ? "Tool error: apply_patch" : "File changes",
        resultText,
      );
      turn.job.updateActivity(
        failed ? "File change failed" : "File changes applied",
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (
      type === "mcpToolCall" ||
      type === "dynamicToolCall" ||
      type === "webSearch"
    ) {
      this.flushReasoning(turn);
      const name =
        type === "webSearch"
          ? "web_search"
          : firstString(item.tool, item.name, item.server, "tool");
      const status = firstString(item.status).toLowerCase();
      const isError =
        status === "failed" ||
        status === "error" ||
        item.isError === true ||
        Boolean(item.error);
      const rawResult =
        type === "webSearch"
          ? item.results ?? item.result ?? item.output ?? item
          : item.result ?? item.output ?? item.error ?? "";
      const text =
        contentToText(rawResult).trim() ||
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
      return;
    }
    if (type === "error") {
      const detail =
        contentToText(item.text ?? item.message ?? item) ||
        "Codex item error.";
      turn.lastError = detail;
      if (!turn.emittedErrors.has(detail)) {
        turn.emittedErrors.add(detail);
        turn.job.addEvent("error", "Codex error", detail);
      }
    }
  }

  private flushRemainingAgentText(turn: ActiveTurn): void {
    if (turn.finalMessage) return;
    const chunks: string[] = [];
    for (const [id, text] of [...turn.itemText.entries()]) {
      turn.itemText.delete(id);
      if (text.trim()) {
        const key = id || `text:${text}`;
        if (!turn.emittedMessages.has(key)) {
          turn.emittedMessages.add(key);
          chunks.push(text.trim());
        }
      }
    }
    if (chunks.length === 0) return;
    const combined = chunks.join("\n");
    turn.finalMessage = combined;
    turn.job.addEvent("message", "Assistant message", combined);
    turn.job.updateActivity(`Message: ${combined.slice(0, 120)}`);
  }

  private handleTurnCompleted(
    turn: ActiveTurn,
    params: Record<string, unknown>,
  ): void {
    turn.job.markGenerationEnd?.();
    const turnRec = isPlainObject(params.turn) ? params.turn : params;
    const status = firstString(turnRec.status, params.status).toLowerCase();
    if (status === "completed" || !status) {
      if (!status && turnRec.error) {
        const detail =
          extractErrorDetail(turnRec.error) || turn.lastError || "Codex turn failed.";
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            turnAccepted: turn.accepted,
            exitCode: 1,
          }),
        );
        return;
      }
      this.flushReasoning(turn);
      this.flushRemainingAgentText(turn);
      this.finishTurn(turn, {
        finalOutput: turn.finalMessage || null,
        error: null,
        isError: false,
        exitCode: 0,
        turnAccepted: turn.accepted,
        usage: turn.turnUsage,
      });
      return;
    }
    if (status === "interrupted") {
      const detail = "Codex turn interrupted.";
      turn.job.markGenerationEnd?.();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          turnAccepted: turn.accepted,
          exitCode: 1,
        }),
      );
      return;
    }
    if (status === "failed") {
      const errorRecord = asRecord(turnRec.error);
      const detail =
        firstString(errorRecord.message, turnRec.error, turn.lastError) ||
        "Codex turn failed.";
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          turnAccepted: turn.accepted,
          exitCode: 1,
        }),
      );
      return;
    }
    this.finishTurn(
      turn,
      makeErrorTurnResult(`Codex turn ended with status '${status}'.`, {
        turnAccepted: turn.accepted,
        exitCode: 1,
      }),
    );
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
      `Codex app-server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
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

  private async ensureHandshake(): Promise<void> {
    if (this.handshakeDone) return;
    if (!this.isAlive()) throw new Error(this.deadMessage());
    await this.request("initialize", {
      clientInfo: {
        name: "harnesses-orchestrator",
        title: "Harnesses Orchestrator",
        version: SERVER_INFO.version,
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
      },
    });
    this.notify("initialized");
    this.handshakeDone = true;
  }

  private async ensureThread(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<string> {
    if (
      this.threadIdValue &&
      prep.resumeSessionId &&
      this.threadIdValue === prep.resumeSessionId
    ) {
      job.setSessionId(this.threadIdValue);
      return this.threadIdValue;
    }
    let result: Record<string, unknown>;
    if (prep.resumeSessionId) {
      result = await this.request("thread/resume", {
        threadId: prep.resumeSessionId,
        model:
          prep.model && prep.model.toLowerCase() !== "default"
            ? prep.model
            : null,
        cwd: prep.cwd,
        approvalPolicy: "never",
        sandbox: prep.sandbox,
        excludeTurns: true,
      });
      const threadRec = asRecord(result.thread);
      const threadId =
        firstString(threadRec.id, result.threadId) || prep.resumeSessionId;
      this.threadIdValue = threadId;
      this.resumedWithoutBaseline = this.lastTotalUsage === null;
      job.setSessionId(threadId);
      return threadId;
    }
    result = await this.request("thread/start", {
      model:
        prep.model && prep.model.toLowerCase() !== "default"
          ? prep.model
          : null,
      cwd: prep.cwd,
      approvalPolicy: "never",
      sandbox: prep.sandbox,
      ephemeral: false,
    });
    const threadRec = asRecord(result.thread);
    const threadId = firstString(threadRec.id, result.threadId);
    if (!threadId) {
      throw new Error("Codex thread/start did not return a thread id.");
    }
    this.threadIdValue = threadId;
    job.setSessionId(threadId);
    return threadId;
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
    if (this.model === "") this.model = prep.model;
    this.sandbox = prep.sandbox;
    this.cwd = prep.cwd;

    let threadId: string;
    try {
      await this.ensureHandshake();
      threadId = await this.ensureThread(job, prep);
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
      activeTurnId: null,
      finalMessage: "",
      itemText: new Map(),
      reasoningBuffers: new Map(),
      reasoningEmitted: new Set(),
      emittedMessages: new Set(),
      lastError: "",
      emittedErrors: new Set(),
      baselineUsage: this.lastTotalUsage ? { ...this.lastTotalUsage } : null,
      turnUsage: null,
    };
    this.activeTurn = turn;

    const sandboxPolicy = sandboxPolicyFor(prep.sandbox, prep.cwd);
    void this.request("turn/start", {
      threadId,
      input: [
        {
          type: "text",
          text: prep.prompt,
          text_elements: [],
        },
      ],
      cwd: prep.cwd,
      approvalPolicy: "never",
      sandboxPolicy,
      model:
        prep.model && prep.model.toLowerCase() !== "default"
          ? prep.model
          : null,
      effort: prep.reasoning_effort || null,
    })
      .then((startResponse) => {
        if (turn.settled) return;
        turn.accepted = true;
        const startRec = asRecord(startResponse);
        const turnRec = asRecord(startRec.turn);
        const startedId = firstString(turnRec.id, startRec.turnId);
        if (startedId && !turn.activeTurnId) turn.activeTurnId = startedId;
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
    if (
      !this.isAlive() ||
      !turn ||
      turn.settled ||
      !this.threadIdValue ||
      !turn.activeTurnId
    ) {
      return false;
    }
    try {
      await this.request("turn/steer", {
        threadId: this.threadIdValue,
        expectedTurnId: turn.activeTurnId,
        input: [
          {
            type: "text",
            text: prompt,
            text_elements: [],
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  async interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean> {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (!this.threadIdValue || !turn.activeTurnId) return false;
    void this.request("turn/interrupt", {
      threadId: this.threadIdValue,
      turnId: turn.activeTurnId,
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
      const detail = "Codex app-server session closed.";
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
    }
    await this.stdio.close(timeoutMs);
  }
}

export function createCodexAppServerSession(
  options: CodexAppServerSessionOptions,
): CodexAppServerSession {
  return new CodexAppServerSession(options);
}
