import fs from "node:fs";
import path from "node:path";
import { canonicalCollabToolName } from "../collab.ts";
import { SERVER_INFO } from "../config.ts";
import type { HarnessConfig } from "../user-config.ts";
import type { AcpMcpServerStdio, SandboxMode, StreamSink, TokenUsage } from "../types.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";
import { assertWindowsCommandSafe } from "../process-utils.ts";

const MAX_THOUGHT_BUFFER_BYTES = 64 * 1024;
const MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_TRACKED_TOOLS = 2000;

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

export function findAcpCommand(
  harness: Pick<HarnessConfig, "command" | "displayName" | "id">,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const command = harness.command?.trim();
  if (!command) {
    throw new Error(
      `Harness '${harness.id}' (acp) requires a 'command' override in config.json.`,
    );
  }
  const resolved = resolveExecutableOrThrow(
    command,
    command,
    env,
    harness.displayName || harness.id,
  ).command;
  if (resolved.length === 1) {
    assertWindowsCommandSafe(resolved[0]!, env);
  }
  return resolved;
}

export type AcpPermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

interface AcpPermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}

interface AcpToolCallInfo {
  kind?: string;
  title?: string;
  locations?: Array<{ path?: string } | string>;
  rawInput?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function extractOptions(params: Record<string, unknown>): AcpPermissionOption[] {
  const raw = params.options;
  if (!Array.isArray(raw)) return [];
  const options: AcpPermissionOption[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim()) options.push({ optionId: entry });
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const id =
      (typeof entry.optionId === "string" && entry.optionId.trim()
        ? entry.optionId
        : undefined) ??
      (typeof entry.id === "string" && entry.id.trim() ? entry.id : undefined);
    if (!id) continue;
    options.push({
      optionId: id,
      kind: typeof entry.kind === "string" ? entry.kind : entry.kind === undefined ? undefined : "",
      name: typeof entry.name === "string" ? entry.name : undefined,
    });
  }
  return options;
}

function pickAllow(
  options: readonly AcpPermissionOption[],
  allowPersistent = false,
): AcpPermissionOption | null {
  if (allowPersistent) {
    const exact = options.find((option) => {
      const kind = option.kind?.toLowerCase();
      return kind === "allow_always" || kind === "allow_once";
    });
    if (exact) return exact;
    return options.find((option) => /allow/i.test(option.optionId)) ?? null;
  }
  // Restricted sandboxes (read-only / workspace-write) MUST NEVER grant
  // persistent allow_always permissions that bypass future per-request path checks (Opus H3).
  const once = options.find(
    (option) => option.kind?.toLowerCase() === "allow_once",
  );
  if (once) return once;
  return (
    options.find(
      (option) =>
        option.kind?.toLowerCase() !== "allow_always" &&
        /allow/i.test(option.optionId) &&
        !/always/i.test(option.optionId),
    ) ?? null
  );
}

function pickReject(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | null {
  const exact = options.find((option) => {
    const kind = option.kind?.toLowerCase();
    return kind === "reject_once" || kind === "reject_always";
  });
  if (exact) return exact;
  return (
    options.find(option => !option.kind?.toLowerCase().startsWith("allow") && /reject|deny/i.test(option.optionId)) ?? null
  );
}

function allowDecision(
  options: readonly AcpPermissionOption[],
  allowPersistent = false,
): AcpPermissionDecision {
  const option = pickAllow(options, allowPersistent);
  return option
    ? { outcome: "selected", optionId: option.optionId }
    : { outcome: "cancelled" };
}

function rejectDecision(
  options: readonly AcpPermissionOption[],
): AcpPermissionDecision {
  const option = pickReject(options);
  return option
    ? { outcome: "selected", optionId: option.optionId }
    : { outcome: "cancelled" };
}

export function rejectAcpPermissionRequest(params: Record<string, unknown>): AcpPermissionDecision {
  return rejectDecision(extractOptions(params));
}

function realpathOrResolve(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function resolveRealTarget(candidate: string, cwd: string): string | null {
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

function isPathInsideRealCwd(realCwd: string, resolvedTarget: string): boolean {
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

const KNOWN_ACP_PATH_KEYS = new Set([
  "path",
  "file_path",
  "filePath",
  "Path",
  "file",
  "files",
  "paths",
  "destination",
  "dest",
  "dst",
  "target",
  "target_path",
  "targetPath",
  "new_path",
  "newPath",
  "old_path",
  "oldPath",
  "source",
  "src",
  "source_path",
  "sourcePath",
  "from",
  "to",
]);

const PATH_LIKE_KEY_RE = /(?:path|dest|dst|target|dir|file|src|source|from|to)/i;

function extractLocationPaths(
  toolCall: AcpToolCallInfo,
): { paths: string[]; hasUnvalidatedPathKey: boolean } {
  const paths: string[] = [];
  let hasUnvalidatedPathKey = false;
  if (Array.isArray(toolCall.locations)) {
    for (const location of toolCall.locations) {
      if (typeof location === "string") {
        if (location.trim()) paths.push(location);
        continue;
      }
      if (isPlainObject(location)) {
        if (typeof location.path === "string" && location.path.trim()) {
          paths.push(location.path);
        }
      }
    }
  }
  if (isPlainObject(toolCall.rawInput)) {
    for (const [key, value] of Object.entries(toolCall.rawInput)) {
      if (KNOWN_ACP_PATH_KEYS.has(key)) {
        if (typeof value === "string" && value.trim()) {
          paths.push(value);
        } else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === "string" && item.trim()) {
              paths.push(item);
            } else if (item !== undefined && item !== null) {
              hasUnvalidatedPathKey = true;
            }
          }
        } else if (value !== undefined && value !== null) {
          hasUnvalidatedPathKey = true;
        }
      } else if (
        PATH_LIKE_KEY_RE.test(key) &&
        value !== undefined &&
        value !== null &&
        value !== ""
      ) {
        hasUnvalidatedPathKey = true;
      }
    }
  }
  return { paths, hasUnvalidatedPathKey };
}

type AcpCall = Record<string, unknown>;

function identifiers(call: AcpCall): string[] {
  const meta = isPlainObject(call._meta) ? call._meta : {};
  const claude = isPlainObject(meta.claudeCode) ? meta.claudeCode : {};
  return [call.toolName, call.name, claude.toolName, meta.toolName]
    .filter((name): name is string => typeof name === "string" && !!name.trim())
    .map(name => name.trim());
}

function toolIdentities(call: AcpCall): string[] {
  const names = identifiers(call);
  if (typeof call.title === "string" && call.title.trim()) names.push(call.title.trim());
  return names;
}

function claimsCollabIdentity(call: AcpCall, tools: ReadonlySet<string>): boolean {
  return toolIdentities(call).some(name => tools.has(name) || name.includes("harnesses_collab"));
}

function sameCollabTool(names: string[], tools: ReadonlySet<string>): boolean {
  const canonical = canonicalCollabToolName(names[0] ?? "", tools);
  return canonical !== null && names.every(name => canonicalCollabToolName(name, tools) === canonical);
}

function unsafeInput(input: unknown): boolean {
  if (input == null) return false;
  return !isPlainObject(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
    ["command", "cmd", "script", "file_path", "filepath", "patch", "diff", "content"].some(key => key in input);
}

function unsafeKind(kind: unknown): boolean {
  return kind !== undefined && (typeof kind !== "string" || !["", "other", "read", "mcp"].includes(kind.toLowerCase()));
}

function hasLocations(value: unknown): boolean {
  return value != null && (!Array.isArray(value) || value.length > 0);
}

function isAllowedCollabAcpToolCall(call: AcpCall, tools: ReadonlySet<string>): boolean {
  if (unsafeKind(call.kind) || hasLocations(call.locations) || unsafeInput(call.rawInput)) return false;
  return sameCollabTool(toolIdentities(call), tools);
}

export function isMismatchedAcpSession(id: unknown, expected?: string | null): boolean {
  if (id === undefined) return false;
  if (typeof id !== "string" || !id.trim()) return true;
  return !!expected && id.trim() !== expected;
}

// Keep restrictive evidence even when a later delta replaces the same field.
function mergeMetadata(previous: AcpCall, delta: AcpCall): AcpCall {
  const merged = { ...previous };
  for (const key of ["title", "name", "toolName", "kind", "rawInput", "locations", "_meta"]) {
    const value = delta[key];
    if (value == null || (typeof value === "string" && !value.trim())) continue;
    if (Array.isArray(value) && !value.length && delta.sessionUpdate === "tool_call_update") continue;
    if (isPlainObject(value) && !Object.keys(value).length) continue;
    if (key === "kind" && (unsafeKind(previous.kind) ||
        (String(previous.kind).toLowerCase() === "read" && !unsafeKind(value)))) continue;
    if (key === "locations" && hasLocations(previous.locations)) continue;
    if (key === "rawInput" && unsafeInput(previous.rawInput)) continue;
    merged[key] = value;
  }
  return merged;
}

export class AcpToolCallMetadata {
  private readonly calls = new Map<string, { fields: AcpCall; names: Set<string>; titles: Set<string> }>();

  remember(update: AcpCall, expectedSessionId?: string | null): void {
    if (isMismatchedAcpSession(update.sessionId, expectedSessionId)) return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id.trim()) return;
    const previous = update.sessionUpdate === "tool_call_update" ? this.calls.get(id) : undefined;
    const entry = previous ?? { fields: {}, names: new Set<string>(), titles: new Set<string>() };
    entry.fields = mergeMetadata(entry.fields, update);
    for (const name of identifiers(update)) entry.names.add(name);
    if (typeof update.title === "string" && update.title.trim()) entry.titles.add(update.title.trim());
    this.calls.delete(id);
    this.calls.set(id, entry);
    if (this.calls.size > 512) this.calls.delete(this.calls.keys().next().value!);
  }

  resolveForCollab(params: AcpCall, tools?: ReadonlySet<string>, expectedSessionId?: string | null): AcpCall {
    const call = params.toolCall;
    if (!tools || isMismatchedAcpSession(params.sessionId, expectedSessionId) ||
        !isPlainObject(call) || typeof call.toolCallId !== "string") return params;
    const cached = this.calls.get(call.toolCallId);
    if (!cached) return params;
    const observed = [...cached.names, ...cached.titles, ...toolIdentities(call)];
    const claim = observed.find(name => tools.has(name) || name.includes("harnesses_collab"));
    if (!claim) return params;
    const merged = mergeMetadata(cached.fields, call);
    if (!sameCollabTool(observed, tools)) {
      // Preserve the claim even when the latest delta replaced its only identifier.
      merged.title = claim;
      merged.kind = "invalid";
    }
    if (unsafeKind(call.kind)) merged.kind = call.kind;
    if (unsafeInput(call.rawInput)) merged.rawInput = call.rawInput;
    if (hasLocations(call.locations)) merged.locations = call.locations;
    return { ...params, toolCall: { toolCallId: call.toolCallId, ...merged } };
  }

  clear(): void {
    this.calls.clear();
  }
}

export function chooseAcpPermissionOption(
  params: Record<string, unknown>,
  sandbox: SandboxMode,
  cwdOrTools: string | ReadonlySet<string> = process.cwd(),
  allowedCollabTools?: ReadonlySet<string>,
): AcpPermissionDecision {
  const cwd = typeof cwdOrTools === "string" ? cwdOrTools : process.cwd();
  if (typeof cwdOrTools !== "string") allowedCollabTools = cwdOrTools;
  const options = extractOptions(params);
  const rawToolCall = isPlainObject(params.toolCall) ? params.toolCall : {};
  if (allowedCollabTools && claimsCollabIdentity(rawToolCall, allowedCollabTools)) {
    if (!isAllowedCollabAcpToolCall(rawToolCall, allowedCollabTools)) return rejectDecision(options);
    const once = options.find(option => (option.kind ?? option.optionId).toLowerCase() === "allow_once");
    return once ? { outcome: "selected", optionId: once.optionId } : rejectDecision(options);
  }
  const toolCall: AcpToolCallInfo = {
    kind:
      typeof rawToolCall.kind === "string" ? rawToolCall.kind : undefined,
    title:
      typeof rawToolCall.title === "string" ? rawToolCall.title : undefined,
    locations: Array.isArray(rawToolCall.locations)
      ? (rawToolCall.locations as Array<{ path?: string } | string>)
      : undefined,
    rawInput: rawToolCall.rawInput,
  };
  const kind = toolCall.kind?.toLowerCase() ?? "";

  if (sandbox === "danger-full-access") {
    return allowDecision(options, true);
  }

  const readKinds = new Set(["read", "search", "think"]);
  if (sandbox === "read-only") {
    if (readKinds.has(kind)) {
      const allow = pickAllow(options, false);
      if (allow) return { outcome: "selected", optionId: allow.optionId };
      return rejectDecision(options);
    }
    return rejectDecision(options);
  }

  // workspace-write
  if (readKinds.has(kind)) {
    const allow = pickAllow(options, false);
    if (allow) return { outcome: "selected", optionId: allow.optionId };
    return rejectDecision(options);
  }

  if (kind === "execute") {
    // Arbitrary shell commands cannot be safely confined by ACP permission
    // prompts alone; only danger-full-access may auto-approve execute.
    return rejectDecision(options);
  }

  const writeKinds = new Set(["edit", "delete", "move"]);
  if (writeKinds.has(kind)) {
    const { paths: locationPaths, hasUnvalidatedPathKey } =
      extractLocationPaths(toolCall);
    if (locationPaths.length === 0) {
      return rejectDecision(options);
    }
    if ((kind === "move" || kind === "delete") && hasUnvalidatedPathKey) {
      return rejectDecision(options);
    }
    const realCwd = realpathOrResolve(cwd);
    for (const locationPath of locationPaths) {
      const resolvedTarget = resolveRealTarget(locationPath, cwd);
      if (
        !resolvedTarget ||
        !isPathInsideRealCwd(realCwd, resolvedTarget)
      ) {
        return rejectDecision(options);
      }
    }
    const allow = pickAllow(options, false);
    if (allow) return { outcome: "selected", optionId: allow.optionId };
    return rejectDecision(options);
  }

  // fetch, missing kind, or unknown kinds fail closed.
  return rejectDecision(options);
}

export interface AcpDriverResult {
  finalMessage: string;
  error: string;
  usage: TokenUsage | null;
  stopReason?: string;
}

export function acpSetupTimeoutMs(value: unknown = process.env.HARNESSES_ACP_SETUP_TIMEOUT_MS): number {
  const ms = Number(value);
  return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : 30_000;
}

export interface AcpSessionDriverOptions {
  setupTimeoutMs?: number;
  mcpServers?: AcpMcpServerStdio[];
  allowedCollabTools?: ReadonlySet<string>;
  sink: StreamSink;
  prompt: string;
  cwd: string;
  sandbox: SandboxMode;
  model?: string;
  resumeSessionId?: string | null;
  sendMessage: (msg: Record<string, unknown>) => void;
  onDone: (result: AcpDriverResult) => void;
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

export class AcpSessionDriver {
  sessionId: string | null = null;
  finalMessage = "";
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly prompt: string;
  private readonly cwd: string;
  private readonly sandbox: SandboxMode;
  private readonly model: string;
  private readonly resumeSessionId: string | null;
  private readonly sendMessage: (msg: Record<string, unknown>) => void;
  private readonly onDone: (result: AcpDriverResult) => void;

  private readonly initId = 1;
  private readonly sessionIdReqId = 2;
  private readonly setModelId = 3;
  private readonly promptId = 4;

  private done = false;
  private replayingHistory = false;
  private promptSent = false;
  private thoughtBuffer = "";
  private streamText = "";
  private fullText = "";
  private bufferTruncationNotified = false;
  private lastEmittedMessage = "";
  private toolCallSeq = 0;
  private readonly toolNames = new Map<string, string>();
  private readonly seenToolResults = new Set<string>();

  private readonly mcpServers: AcpMcpServerStdio[];
  private readonly allowedCollabTools?: ReadonlySet<string>;
  private readonly toolCallMetadata?: AcpToolCallMetadata;

  private setupTimer?: NodeJS.Timeout;
  private readonly setupTimeoutMs: number;

  constructor(options: AcpSessionDriverOptions) {
    this.setupTimeoutMs = acpSetupTimeoutMs(options.setupTimeoutMs);
    this.mcpServers = options.mcpServers ?? [];
    this.allowedCollabTools = options.allowedCollabTools;
    if (this.allowedCollabTools) this.toolCallMetadata = new AcpToolCallMetadata();
    this.sink = options.sink;
    this.prompt = options.prompt;
    this.cwd = options.cwd;
    this.sandbox = options.sandbox;
    this.model = typeof options.model === "string" ? options.model : "";
    this.resumeSessionId =
      typeof options.resumeSessionId === "string" &&
      options.resumeSessionId.trim()
        ? options.resumeSessionId
        : null;
    this.sendMessage = options.sendMessage;
    this.onDone = options.onDone;
  }

  clearSetupTimer(): void {
    clearTimeout(this.setupTimer);
  }

  start(): void {
    this.toolCallMetadata?.clear();
    this.setupTimer = setTimeout(() => this.fail("ACP setup timed out."), this.setupTimeoutMs);
    this.setupTimer.unref();
    this.sendMessage({
      jsonrpc: "2.0",
      id: this.initId,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: {
          name: "harnesses-orchestrator",
          version: SERVER_INFO.version,
        },
        clientCapabilities: {},
      },
    });
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    this.feedMessage(parsed);
  }

  feedMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : "";

    if (method && hasId) {
      this.handleReverseRequest(msg, method);
      return;
    }

    if (hasId && this.matchesRequestId(msg.id, this.initId)) {
      this.handleInitializeResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.sessionIdReqId)) {
      this.handleSessionResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.setModelId)) {
      this.handleSetModelResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.promptId)) {
      this.handlePromptResponse(msg);
      return;
    }

    if (method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  cancel(): void {
    if (!this.sessionId || this.done) return;
    this.sendMessage({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId },
    });
  }

  finalize(): void {
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text && !this.finalMessage) this.finalMessage = text;
  }

  private matchesRequestId(id: unknown, expected: number): boolean {
    return id === expected || String(id) === String(expected);
  }

  private handleInitializeResponse(msg: Record<string, unknown>): void {
    if (msg.error !== undefined && msg.error !== null) {
      this.fail(
        extractErrorDetail(msg.error) || "ACP initialize failed.",
      );
      return;
    }
    const result = isPlainObject(msg.result) ? msg.result : {};
    const agentCapabilities = isPlainObject(result.agentCapabilities)
      ? result.agentCapabilities
      : {};
    const loadSession = agentCapabilities.loadSession;

    if (this.resumeSessionId) {
      if (loadSession === false) {
        this.fail("ACP agent does not advertise session/load capability.");
        return;
      }
      this.replayingHistory = true;
      this.sendMessage({
        jsonrpc: "2.0",
        id: this.sessionIdReqId,
        method: "session/load",
        params: {
          sessionId: this.resumeSessionId,
          cwd: this.cwd,
          mcpServers: this.mcpServers,
        },
      });
      return;
    }

    this.sendMessage({
      jsonrpc: "2.0",
      id: this.sessionIdReqId,
      method: "session/new",
      params: {
        cwd: this.cwd,
        mcpServers: this.mcpServers,
      },
    });
  }

  private handleSessionResponse(msg: Record<string, unknown>): void {
    if (msg.error !== undefined && msg.error !== null) {
      this.fail(
        extractErrorDetail(msg.error) || "ACP session setup failed.",
      );
      return;
    }
    const result = isPlainObject(msg.result) ? msg.result : {};
    const candidate =
      typeof result.sessionId === "string" && result.sessionId.trim()
        ? result.sessionId
        : this.resumeSessionId;
    if (!candidate) {
      this.fail("ACP session did not return a sessionId.");
      return;
    }
    this.replayingHistory = false;
    this.sessionId = candidate;
    this.sink.setSessionId(candidate);
    this.sink.updateActivity(`Session ${candidate}`);

    const model = this.model.trim();
    if (model && model.toLowerCase() !== "default") {
      this.sendMessage({
        jsonrpc: "2.0",
        id: this.setModelId,
        method: "session/set_model",
        params: {
          sessionId: candidate,
          modelId: model,
        },
      });
      return;
    }
    this.sendPrompt();
  }

  private handleSetModelResponse(msg: Record<string, unknown>): void {
    if (msg.error !== undefined && msg.error !== null) {
      const errorRecord = isPlainObject(msg.error) ? msg.error : {};
      if (
        errorRecord.code === -32601 ||
        errorRecord.code === "-32601"
      ) {
        const detail =
          "ACP agent does not support session/set_model (-32601); using the agent default model.";
        this.sink.addEvent("status", "ACP model selection", detail);
        this.sink.updateActivity(detail);
        this.sendPrompt();
        return;
      }
      this.fail(
        extractErrorDetail(msg.error) || "ACP session/set_model failed.",
      );
      return;
    }
    this.sendPrompt();
  }

  private sendPrompt(): void {
    if (!this.sessionId || this.done) return;
    this.clearSetupTimer();
    this.promptSent = true;
    this.sendMessage({
      jsonrpc: "2.0",
      id: this.promptId,
      method: "session/prompt",
      params: {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: this.prompt }],
      },
    });
  }

  private handlePromptResponse(msg: Record<string, unknown>): void {
    this.sink.markGenerationEnd?.();
    const result = isPlainObject(msg.result) ? msg.result : {};
    if (result.usage !== undefined) {
      this.ingestUsage(result.usage);
    }
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text) this.finalMessage = text;

    if (msg.error !== undefined && msg.error !== null) {
      const detail =
        extractErrorDetail(msg.error) || "ACP prompt failed.";
      this.setError(detail);
      this.finish();
      return;
    }

    const stopReason =
      typeof result.stopReason === "string" ? result.stopReason : undefined;
    const normalizedStop = stopReason?.trim().toLowerCase() ?? "";
    if (normalizedStop === "refusal") {
      this.setError("ACP agent refused the request.");
    } else if (normalizedStop === "cancelled" || normalizedStop === "canceled") {
      this.setError("ACP prompt cancelled.");
    } else if (
      normalizedStop &&
      normalizedStop !== "end_turn" &&
      normalizedStop !== "stop_sequence" &&
      normalizedStop !== "completed" &&
      normalizedStop !== "stop"
    ) {
      this.setError(
        `ACP prompt ended with non-success stopReason '${stopReason}'.`,
      );
    }
    this.finish(stopReason);
  }

  private handleReverseRequest(
    msg: Record<string, unknown>,
    method: string,
  ): void {
    if (method === "session/request_permission") {
      const params = isPlainObject(msg.params) ? msg.params : {};
      const decision = isMismatchedAcpSession(params.sessionId, this.sessionId)
        ? rejectAcpPermissionRequest(params)
        : chooseAcpPermissionOption(
            this.toolCallMetadata?.resolveForCollab(params, this.allowedCollabTools, this.sessionId) ?? params,
            this.sandbox, this.cwd, this.allowedCollabTools,
          );
      this.sendMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: decision },
      });
      return;
    }
    this.sendMessage({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: "Method not supported by client",
      },
    });
  }

  private handleSessionUpdate(rawParams: unknown): void {
    // Ignore replayed history chunks/tool calls during session/load before session/prompt (Opus M1).
    if (this.replayingHistory || !this.promptSent) return;
    const params = isPlainObject(rawParams) ? rawParams : {};
    const update = isPlainObject(params.update) ? params.update : params;
    const kindRaw = update.sessionUpdate ?? update.type ?? "";
    const kind = typeof kindRaw === "string" ? kindRaw : "";
    if (!isMismatchedAcpSession(params.sessionId, this.sessionId)) this.toolCallMetadata?.remember(update, this.sessionId);

    if (isPlainObject(update.usage)) {
      this.ingestUsage(update.usage);
    }

    if (kind === "agent_thought_chunk" || kind === "thought") {
      const text = chunkText(update.content ?? update.text);
      if (text) {
        this.sink.markFirstToken?.();
        const appended = appendBoundedText(
          this.thoughtBuffer,
          text,
          MAX_THOUGHT_BUFFER_BYTES,
        );
        this.thoughtBuffer = appended.value;
        if (appended.truncated) this.notifyBufferTruncation();
        this.sink.updateActivity("Thinking...");
      }
      return;
    }

    if (kind === "agent_message_chunk" || kind === "textDelta") {
      const text = chunkText(update.content ?? update.text);
      if (!text) return;
      this.sink.markFirstToken?.();
      this.flushThought();
      const streamAppended = appendBoundedText(
        this.streamText,
        text,
        MAX_STREAM_BUFFER_BYTES,
      );
      this.streamText = streamAppended.value;
      const fullAppended = appendBoundedText(
        this.fullText,
        text,
        MAX_STREAM_BUFFER_BYTES,
      );
      this.fullText = fullAppended.value;
      if (streamAppended.truncated || fullAppended.truncated) {
        this.notifyBufferTruncation();
      }
      this.sink.updateActivity(
        `Writing: ${this.streamText.trim().slice(0, 120)}`,
      );
      return;
    }

    if (kind === "tool_call") {
      this.handleToolCallUpdate(update);
      return;
    }

    if (kind === "tool_call_update") {
      this.handleToolCallStatusUpdate(update);
      return;
    }

    if (kind === "usage_update") {
      this.ingestUsage(update.usage ?? update.tokens ?? update);
      return;
    }
  }

  private handleToolCallUpdate(update: Record<string, unknown>): void {
    this.flushThought();
    this.flushMessage();

    const rawName =
      update.kind ?? update.name ?? update.title ?? "tool";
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

    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      formatToolArgs(payload),
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolCallStatusUpdate(update: Record<string, unknown>): void {
    const statusRaw = update.status;
    const status = typeof statusRaw === "string" ? statusRaw.toLowerCase() : "";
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
    if (!this.markToolResultSeen(dedupeKey)) return;

    const isError = status === "failed" || status === "error";
    const explicitError =
      update.error !== undefined ? contentToText(update.error) : "";
    const text =
      toolOutputText(rawOutput) ||
      explicitError ||
      (isError ? "Tool returned an error." : "Tool completed.");

    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${resolvedName}`,
      text,
    );
    this.sink.updateActivity(
      isError
        ? `Tool failed: ${resolvedName}`
        : `Tool finished: ${resolvedName}`,
    );
    this.sink.markGenerationStart?.();
  }

  private notifyBufferTruncation(): void {
    if (this.bufferTruncationNotified) return;
    this.bufferTruncationNotified = true;
    const detail =
      "ACP output exceeded buffer limits; further text was truncated.";
    this.sink.addEvent("status", "ACP output truncated", detail);
    this.sink.updateActivity(detail);
  }

  private setToolName(id: string, name: string): void {
    if (
      !this.toolNames.has(id) &&
      this.toolNames.size >= MAX_TRACKED_TOOLS
    ) {
      const oldest = this.toolNames.keys().next().value as
        | string
        | undefined;
      if (oldest !== undefined) this.toolNames.delete(oldest);
    }
    this.toolNames.set(id, name);
  }

  private markToolResultSeen(key: string): boolean {
    if (this.seenToolResults.has(key)) return false;
    if (this.seenToolResults.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.seenToolResults.values().next().value as
        | string
        | undefined;
      if (oldest !== undefined) this.seenToolResults.delete(oldest);
    }
    this.seenToolResults.add(key);
    return true;
  }

  private flushThought(): void {
    const text = this.thoughtBuffer.trim();
    this.thoughtBuffer = "";
    if (!text) return;
    this.sink.addEvent("thinking", "Thinking", text);
    this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }

  private flushMessage(): void {
    const text = this.streamText.trim();
    this.streamText = "";
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }

  private ingestUsage(raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }

  private setError(detail: string): void {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "ACP error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }

  private fail(detail: string): void {
    const normalized = detail.trim() || "ACP agent error.";
    this.setError(normalized);
    this.finish();
  }

  private finish(stopReason?: string): void {
    if (this.done) return;
    this.clearSetupTimer();
    this.done = true;
    this.toolCallMetadata?.clear();
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text) this.finalMessage = text;
    const result: AcpDriverResult = {
      finalMessage: this.finalMessage,
      error: this.error,
      usage: this.usage,
    };
    if (typeof stopReason === "string") result.stopReason = stopReason;
    this.onDone(result);
  }
}
