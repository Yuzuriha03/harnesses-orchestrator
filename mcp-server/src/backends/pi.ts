import path from "node:path";
import os from "node:os";
import { COLLAB_TOOL_NAMES, type EventKind, type SandboxMode, type StreamSink } from "../types.ts";
import { isFile } from "../discovery.ts";
import { resolveExecutable } from "./command.ts";
import type { TokenUsage } from "../types.ts";
import { normalizeUsage } from "../usage.ts";
import { formatToolArgs } from "../util.ts";

export function findPiCommand(
  env: NodeJS.ProcessEnv = process.env,
  commandOverride?: string,
): string[] {
  const override = commandOverride?.trim();
  if (override) {
    const resolved = resolveExecutable(override, "pi", env);
    if (resolved) return resolved.command;
    throw new Error(
      `Could not locate Pi CLI: configured command '${override}' was not found.`,
    );
  }
  const envCli = env.PI_CLI_JS?.trim();
  const envNode = env.PI_NODE_EXE?.trim();
  const nodeFromEnv = envNode && isFile(envNode) ? envNode : null;
  const processNode =
    process.execPath && isFile(process.execPath) ? process.execPath : null;
  const nodeExe = nodeFromEnv || processNode;

  if (envCli && isFile(envCli) && nodeExe) {
    return [nodeExe, envCli];
  }

  const prefix = env.npm_config_prefix?.trim();
  const globalCandidates: string[] = [];
  if (prefix) {
    if (process.platform === "win32") {
      globalCandidates.push(
        path.join(
          prefix,
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js",
        ),
      );
    } else {
      globalCandidates.push(
        path.join(
          prefix,
          "lib",
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js",
        ),
      );
    }
  }

  if (process.platform === "win32") {
    const appdata = env.APPDATA || "";
    const npmDir = path.join(appdata, "npm");
    const bundled = path.join(
      npmDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    if (isFile(bundled)) {
      const localNode = path.join(npmDir, "node.exe");
      const resolvedNode = isFile(localNode) ? localNode : nodeExe;
      if (resolvedNode) return [resolvedNode, bundled];
    }
  } else {
    globalCandidates.push(
      "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      path.join(
        os.homedir(),
        ".npm-global",
        "lib",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "bundle",
        "cli.js",
      ),
    );
  }

  for (const candidate of globalCandidates) {
    if (isFile(candidate) && nodeExe) {
      return [nodeExe, candidate];
    }
  }

  const candidateNames =
    process.platform === "win32"
      ? ["pi.cmd", "pi.exe", "pi.bat", "pi"]
      : ["pi"];
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const name of candidateNames) {
      const found = path.join(dir, name);
      if (!isFile(found)) continue;
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
        const foundDir = path.dirname(found);
        const bundled = path.join(
          foundDir,
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js",
        );
        const localNode = path.join(foundDir, "node.exe");
        if (isFile(bundled)) {
          const resolvedNode = isFile(localNode) ? localNode : nodeExe;
          if (resolvedNode) return [resolvedNode, bundled];
        }
      }
      return [found];
    }
  }

  throw new Error(
    "Could not locate Pi CLI. Install @earendil-works/pi-coding-agent, add 'pi' to PATH, or set PI_CLI_JS.",
  );
}

export const PI_READ_ONLY_BUILTIN_TOOLS = ["read", "grep", "find", "ls"] as const;

function matchingTool(pattern: string, tools: readonly string[]) {
  const parts = pattern.split(/\*+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const glob = new RegExp("^" + parts.join(".*") + "$");
  return tools.find(name => glob.test(name));
}

export function buildCanonicalPiToolsArgs(
  sandbox: SandboxMode,
  extraArgs: string[] = [],
  collabTools: readonly string[] = [],
): { toolsArgs: string[]; cleanedExtraArgs: string[] } {
  const cleanedExtraArgs: string[] = [];
  const selected: string[] = [];
  let explicit = false;
  let noBuiltins = false;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i]!;
    if (arg === "--") {
      cleanedExtraArgs.push(...extraArgs.slice(i));
      break;
    }
    if (collabTools.length && (arg === "--no-tools" || arg === "-nt")) {
      throw new Error("Pi --no-tools / -nt disables collaboration tools and cannot be used with collab: true.");
    }
    if (arg === "--no-builtin-tools" || arg === "-nbt") noBuiltins = true;
    const flag = arg.split("=", 1)[0];
    const include = flag === "--tools" || flag === "-t";
    if (!include && flag !== "--exclude-tools" && flag !== "-xt") {
      cleanedExtraArgs.push(arg);
      continue;
    }
    const inline = arg.includes("=");
    const value = inline ? arg.slice(arg.indexOf("=") + 1) : extraArgs[i + 1];
    const negativeModifier = include && value && /^-[\w*][\w.*-]*(?:,|$)/.test(value) &&
      !["-nt", "-nbt", "-xt", "-t", "-e"].includes(value);
    if (value === undefined || (!inline && (!value || (value.startsWith("-") && !negativeModifier)))) {
      throw new Error(`Pi ${flag} requires a tool list.`);
    }
    if (!inline) i++;
    const items = value.split(",").map(item => item.trim()).filter(Boolean);
    if (include) {
      explicit = true;
      selected.push(...items);
      continue;
    }
    for (const pattern of items) {
      const blocked = matchingTool(pattern, collabTools);
      if (blocked) throw new Error(`Pi --exclude-tools disables required collaboration tool ${blocked}.`);
    }
    cleanedExtraArgs.push(flag, value);
  }

  const modifiers = selected.filter(name => /^[+-]/.test(name));
  if (modifiers.length && modifiers.length !== selected.length) {
    throw new Error("Pi --tools cannot mix bare names with + or - modifiers.");
  }
  for (const modifier of modifiers) {
    if (!modifier.startsWith("-")) continue;
    const blocked = matchingTool(modifier.slice(1), collabTools);
    if (blocked) throw new Error(`Pi --tools disables required collaboration tool ${blocked}.`);
  }
  let tools = selected;
  let required = collabTools;
  if (sandbox === "read-only") {
    const requested = new Set(selected.map(name => name.replace(/^\+/, "")));
    const defaults = !explicit || (modifiers.length > 0 && modifiers.every(name => name.startsWith("-")));
    tools = noBuiltins ? [] : PI_READ_ONLY_BUILTIN_TOOLS.filter(name =>
      (defaults || requested.has(name)) &&
      !modifiers.some(item => item.startsWith("-") && matchingTool(item.slice(1), [name])));
  } else if (!explicit) {
    return { toolsArgs: [], cleanedExtraArgs };
  } else if (modifiers.length) {
    required = collabTools.map(name => "+" + name);
  }
  const list = [...new Set([...tools, ...required])];
  return { toolsArgs: ["--tools", list.join(",")], cleanedExtraArgs };
}

export interface PiArgsOptions {
  model: string;
  effort: string | null;
  sandbox?: SandboxMode;
  resume?: boolean;
  sessionId?: string | null;
  collabExtensionPath?: string | null;
  collabTools?: readonly string[];
  rpc?: boolean;
  extraArgs?: string[];
}

export const PI_WORKSPACE_WRITE_ERROR =
  "Pi CLI does not support sandbox 'workspace-write' by default. Use 'read-only' (tools limited to read,grep,find,ls) or 'danger-full-access', or on Windows enable mapWorkspaceWriteToFullAccess on the Pi harness in Settings.";

export function resolvePiSandbox(
  sandbox: SandboxMode,
  options: {
    platform?: NodeJS.Platform;
    mapWorkspaceWriteToFullAccess?: boolean;
  } = {},
): SandboxMode {
  if (sandbox !== "workspace-write") return sandbox;
  const platform = options.platform ?? process.platform;
  if (platform === "win32" && options.mapWorkspaceWriteToFullAccess === true) {
    return "danger-full-access";
  }
  throw new Error(PI_WORKSPACE_WRITE_ERROR);
}

export function buildPiArgs(
  options: PiArgsOptions,
  runtime: {
    platform?: NodeJS.Platform;
    mapWorkspaceWriteToFullAccess?: boolean;
  } = {},
): string[] {
  const sandbox = resolvePiSandbox(
    options.sandbox ?? "danger-full-access",
    runtime,
  );
  const args = options.rpc ? ["--mode", "rpc"] : ["--print", "--mode", "json"];
  if (!options.rpc || (options.model && options.model.toLowerCase() !== "default")) {
    args.push("--model", options.model);
  }
  if (options.effort) {
    args.push("--thinking", options.effort);
  }
  let extraArgs = options.extraArgs;
  if (options.collabExtensionPath || options.collabTools?.length) {
    const { toolsArgs, cleanedExtraArgs } = buildCanonicalPiToolsArgs(
      sandbox, extraArgs, options.collabTools ?? COLLAB_TOOL_NAMES,
    );
    args.push(...toolsArgs);
    extraArgs = cleanedExtraArgs;
    if (options.collabExtensionPath) {
      const separator = extraArgs.indexOf("--");
      extraArgs.splice(separator < 0 ? extraArgs.length : separator, 0, "-e", options.collabExtensionPath);
    }
  } else if (sandbox === "read-only") {
    args.push("--tools", "read,grep,find,ls");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--session", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (extraArgs?.length) args.push(...extraArgs);
  return args;
}

function formatToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as Record<string, unknown>;
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
        }
        return "";
      })
      .filter((part) => part.trim().length > 0);
    if (texts.length > 0) return texts.join("\n");
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (record.content !== undefined) {
      const nested = formatToolResult(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (typeof record.text === "string") return record.text;
  }
  if (value === undefined || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

interface PiContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
}

interface PiMessage {
  role?: string;
  content?: PiContentPart[] | string;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number | string;
}

/**
 * Incremental parser for Pi CLI `--mode json` JSONL output.
 */
export class PiStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly seenToolCallIds = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  private readonly seenMessageFingerprints = new Set<string>();
  private readonly seenUsageKeys = new Set<string>();
  private pendingMessageUsage: { fingerprint: string; recorded: boolean } | null =
    null;
  private streamText = "";
  private streamThinking = "";

  constructor(sink: StreamSink) {
    this.sink = sink;
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    this.feedEvent(event);
  }

  feedEvent(event: Record<string, unknown>): void {
    const kind = typeof event.type === "string" ? event.type : "";

    switch (kind) {
      case "session": {
        const id = typeof event.id === "string" ? event.id.trim() : "";
        if (id) {
          this.sessionId = id;
          this.sink.setSessionId(id);
          this.sink.updateActivity(`Session ${id}`);
        }
        break;
      }
      case "message_update": {
        this.handleMessageUpdate(event);
        break;
      }
      case "message_end":
      case "turn_end": {
        this.sink.markGenerationEnd?.();
        const message = event.message;
        if (message && typeof message === "object") {
          this.handleMessage(
            message as PiMessage,
            event.usage,
            kind === "turn_end",
          );
        } else {
          this.accumulateUsage(event.usage);
        }
        break;
      }
      case "tool_execution_start": {
        this.hasTerminalResult = false;
        this.sink.markGenerationEnd?.();
        this.handleToolExecutionStart(event);
        break;
      }
      case "tool_execution_end": {
        this.handleToolExecutionEnd(event);
        break;
      }
      case "error": {
        const detail = this.extractEventError(event);
        if (detail) this.setError(detail, true);
        break;
      }
      case "agent_end":
      case "agent_settled": {
        if (event.aborted === true && !this.error) {
          this.hasTerminalResult = false;
          this.setError("Pi session aborted.", true);
        } else if (!this.error && this.finalMessage.trim()) {
          this.hasTerminalResult = true;
        }
        this.sink.updateActivity("Pi agent settled");
        break;
      }
      default:
        break;
    }
  }

  finalize(): void {
    if (this.streamThinking.trim()) {
      const text = this.streamThinking.trim();
      this.streamThinking = "";
      this.sink.addEvent("thinking", "Thinking", text);
    }
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.sink.addEvent("message", "Assistant message", text);
    }
  }

  private accumulateUsage(raw: unknown): boolean {
    const normalized = normalizeUsage(raw);
    if (!normalized) return false;
    const clamp = (value: number | undefined): number | undefined => {
      if (value === undefined || !Number.isFinite(value)) return undefined;
      return Math.max(0, value);
    };
    const turn: TokenUsage = {};
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens",
      "total_tokens",
    ] as const) {
      const value = clamp(normalized[key]);
      if (value !== undefined) turn[key] = value;
    }

    const summed: TokenUsage = { ...(this.usage ?? {}) };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens",
    ] as const) {
      const value = turn[key];
      if (value !== undefined) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }

    const hasComponents =
      turn.input_tokens !== undefined ||
      turn.output_tokens !== undefined ||
      turn.cache_read_tokens !== undefined;
    const turnComponents =
      (turn.input_tokens ?? 0) +
      (turn.cache_read_tokens ?? 0) +
      (turn.output_tokens ?? 0);
    let turnTotal: number | undefined;
    if (hasComponents) {
      const explicit = turn.total_tokens;
      // Ignore cumulative/over-counted totals that dwarf this turn's components.
      turnTotal =
        explicit !== undefined &&
        explicit > 0 &&
        explicit <= turnComponents * 2
          ? explicit
          : turnComponents;
    } else if (turn.total_tokens !== undefined) {
      turnTotal = turn.total_tokens;
    }
    if (turnTotal !== undefined) {
      summed.total_tokens = (summed.total_tokens ?? 0) + turnTotal;
    }
    const summedComponents =
      (summed.input_tokens ?? 0) +
      (summed.cache_read_tokens ?? 0) +
      (summed.output_tokens ?? 0);
    if (summed.total_tokens !== undefined) {
      summed.total_tokens = Math.max(summed.total_tokens, summedComponents);
    } else if (hasComponents) {
      summed.total_tokens = summedComponents;
    }

    this.usage = summed;
    this.sink.setUsage?.(this.usage);
    return true;
  }

  private rememberUsageKey(key: string): void {
    this.seenUsageKeys.add(key);
    if (this.seenUsageKeys.size > 200) {
      const oldest = this.seenUsageKeys.values().next().value as
        | string
        | undefined;
      if (oldest !== undefined) this.seenUsageKeys.delete(oldest);
    }
  }

  private handleMessageUsage(
    message: PiMessage,
    fingerprint: string,
    hasTimestamp: boolean,
    fallbackUsage: unknown,
    isTurnEnd: boolean,
  ): void {
    const msgUsage = (message as Record<string, unknown>).usage;
    const rawUsage = msgUsage !== undefined ? msgUsage : fallbackUsage;
    const usagePresent = rawUsage !== undefined && rawUsage !== null;

    if (!isTurnEnd) {
      if (hasTimestamp) {
        const key = `ts:${fingerprint}`;
        if (this.seenUsageKeys.has(key)) {
          this.pendingMessageUsage = { fingerprint, recorded: true };
          return;
        }
        const recorded = usagePresent && this.accumulateUsage(rawUsage);
        if (recorded) this.rememberUsageKey(key);
        this.pendingMessageUsage = { fingerprint, recorded };
        return;
      }
      // Without a timestamp each message_end is a distinct turn, even when
      // the message text is identical to a previous turn.
      const recorded = usagePresent && this.accumulateUsage(rawUsage);
      this.pendingMessageUsage = { fingerprint, recorded };
      return;
    }

    if (hasTimestamp) {
      const key = `ts:${fingerprint}`;
      if (this.seenUsageKeys.has(key)) return;
      if (!usagePresent) return;
      if (
        this.pendingMessageUsage &&
        this.pendingMessageUsage.fingerprint === fingerprint &&
        this.pendingMessageUsage.recorded
      ) {
        this.rememberUsageKey(key);
        return;
      }
      if (this.accumulateUsage(rawUsage)) {
        this.rememberUsageKey(key);
      }
      this.pendingMessageUsage = { fingerprint, recorded: true };
      return;
    }

    if (
      this.pendingMessageUsage &&
      this.pendingMessageUsage.fingerprint === fingerprint
    ) {
      if (this.pendingMessageUsage.recorded || !usagePresent) return;
      if (this.accumulateUsage(rawUsage)) {
        this.pendingMessageUsage.recorded = true;
      }
      return;
    }
    if (!usagePresent) return;
    const recorded = this.accumulateUsage(rawUsage);
    this.pendingMessageUsage = { fingerprint, recorded };
  }

  private handleMessageUpdate(event: Record<string, unknown>): void {
    const update = event.assistantMessageEvent;
    if (!update || typeof update !== "object") return;
    const record = update as Record<string, unknown>;
    const updateType = typeof record.type === "string" ? record.type : "";

    if (updateType === "text_delta" && typeof record.delta === "string") {
      this.sink.markFirstToken?.();
      this.streamText += record.delta;
      const preview = this.streamText.replace(/\s+/g, " ").trim().slice(0, 120);
      this.sink.updateActivity(`Writing: ${preview}`);
      return;
    }
    if (updateType === "thinking_delta" && typeof record.delta === "string") {
      this.sink.markFirstToken?.();
      this.streamThinking += record.delta;
      const preview = this.streamThinking.replace(/\s+/g, " ").trim().slice(0, 120);
      this.sink.updateActivity(`Thinking: ${preview}`);
      return;
    }
    if (updateType === "toolcall_start") {
      this.sink.markFirstToken?.();
      const name =
        typeof record.toolName === "string"
          ? record.toolName
          : typeof record.name === "string"
            ? record.name
            : "tool";
      this.sink.updateActivity(`Calling tool: ${name}`);
      return;
    }
    if (updateType === "toolcall_end") {
      const toolCall = record.toolCall;
      if (toolCall && typeof toolCall === "object") {
        const tc = toolCall as PiContentPart;
        this.emitToolCall(tc);
      }
      return;
    }
    if (updateType === "error") {
      const detail = this.extractEventError(record);
      if (detail) this.setError(detail, true);
    }
  }

  private handleMessage(
    message: PiMessage,
    fallbackUsage?: unknown,
    isTurnEnd = false,
  ): void {
    if (!message || message.role !== "assistant") return;

    const fingerprint = this.fingerprintMessage(message);
    const hasTimestamp =
      message.timestamp !== undefined &&
      message.timestamp !== null &&
      String(message.timestamp).trim() !== "";
    this.handleMessageUsage(
      message,
      fingerprint,
      hasTimestamp,
      fallbackUsage,
      isTurnEnd,
    );

    if (this.seenMessageFingerprints.has(fingerprint)) return;
    this.seenMessageFingerprints.add(fingerprint);
    if (this.seenMessageFingerprints.size > 200) {
      const oldest = this.seenMessageFingerprints.values().next().value as
        | string
        | undefined;
      if (oldest !== undefined) this.seenMessageFingerprints.delete(oldest);
    }

    const parts: PiContentPart[] = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : [];

    const thinkingParts: string[] = [];
    const textParts: string[] = [];
    const toolCallParts: PiContentPart[] = [];

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" && typeof part.thinking === "string") {
        const text = part.thinking.trim();
        if (text) thinkingParts.push(text);
      } else if (part.type === "text" && typeof part.text === "string") {
        if (part.text.trim()) textParts.push(part.text);
      } else if (part.type === "toolCall") {
        toolCallParts.push(part);
      }
    }

    for (const thinking of thinkingParts) {
      this.sink.addEvent("thinking", "Thinking", thinking);
    }
    if (thinkingParts.length === 0 && this.streamThinking.trim()) {
      const buffered = this.streamThinking.trim();
      this.sink.addEvent("thinking", "Thinking", buffered);
    }

    const joinedText = textParts.join("\n").trim();
    if (joinedText) {
      this.finalMessage = joinedText;
      this.sink.addEvent("message", "Assistant message", joinedText);
    } else if (textParts.length === 0 && this.streamText.trim()) {
      const buffered = this.streamText.trim();
      this.finalMessage = buffered;
      this.sink.addEvent("message", "Assistant message", buffered);
    }

    for (const tc of toolCallParts) {
      this.emitToolCall(tc);
    }

    this.streamText = "";
    this.streamThinking = "";

    if (message.stopReason === "error" || message.errorMessage) {
      this.hasTerminalResult = false;
      const detail =
        (typeof message.errorMessage === "string" && message.errorMessage.trim()) ||
        "Pi model error";
      this.setError(detail, true);
    } else if (message.stopReason === "aborted") {
      this.hasTerminalResult = false;
      this.setError("Pi session aborted.", true);
    } else if (message.stopReason === "length") {
      this.hasTerminalResult = false;
      this.setError(
        "Response was truncated: the model reached its output token limit.",
        true,
      );
    } else if (message.stopReason === "toolUse" || toolCallParts.length > 0) {
      this.hasTerminalResult = false;
      if (!message.errorMessage) {
        this.error = "";
      }
    } else if (message.stopReason === "stop") {
      if (!message.errorMessage) {
        this.error = "";
        this.hasTerminalResult = true;
      }
    }
  }

  private emitToolCall(tc: PiContentPart): void {
    const id = typeof tc.id === "string" ? tc.id : "";
    const name = typeof tc.name === "string" && tc.name ? tc.name : "tool";
    if (id && this.seenToolCallIds.has(id)) {
      this.toolNames.set(id, name);
      return;
    }
    if (id) this.seenToolCallIds.add(id);
    if (id) this.toolNames.set(id, name);
    const args = tc.arguments === undefined ? {} : tc.arguments;
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatToolArgs(args));
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolExecutionStart(event: Record<string, unknown>): void {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const name =
      typeof event.toolName === "string" && event.toolName
        ? event.toolName
        : "tool";
    if (id) this.toolNames.set(id, name);
    if (id && this.seenToolCallIds.has(id)) return;
    if (id) this.seenToolCallIds.add(id);
    const args = event.args === undefined ? {} : event.args;
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatToolArgs(args));
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolExecutionEnd(event: Record<string, unknown>): void {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const name =
      (typeof event.toolName === "string" && event.toolName) ||
      (id ? this.toolNames.get(id) : undefined) ||
      "tool";
    const isError = event.isError === true;
    const resultText = formatToolResult(event.result);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      resultText,
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`,
    );
  }

  private setError(detail: string, emit: boolean): void {
    const normalized = detail.trim();
    if (!normalized) return;
    const changed = normalized !== this.error;
    this.error = normalized;
    if (emit && (changed || !this.error)) {
      this.sink.addEvent("error", "Pi error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }

  private extractEventError(event: Record<string, unknown>): string {
    const source = event.error ?? event.message ?? event;
    if (typeof source === "string") return source.trim();
    if (source && typeof source === "object") {
      const record = source as Record<string, unknown>;
      if (typeof record.message === "string" && record.message.trim()) {
        return record.message.trim();
      }
      if (typeof record.errorMessage === "string" && record.errorMessage.trim()) {
        return record.errorMessage.trim();
      }
      if (record.error !== undefined) {
        return this.extractEventError(record);
      }
    }
    if (typeof event.message === "string" && event.message.trim()) {
      return event.message.trim();
    }
    return "";
  }

  private fingerprintMessage(message: PiMessage): string {
    let content = "";
    try {
      content = JSON.stringify(message.content ?? "");
    } catch {
      content = String(message.content ?? "");
    }
    return `${message.timestamp ?? ""}|${message.stopReason ?? ""}|${content}`;
  }
}

export type { EventKind };
