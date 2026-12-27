import type { StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";

type CommandSource = string | Pick<HarnessConfig, "command"> | undefined;

function commandOverride(source: CommandSource): string | undefined {
  if (typeof source === "string") return source;
  return source?.command;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function findAmpCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "amp",
    env,
    "Amp",
  ).command;
}

export function assertAmpSandbox(sandbox?: string): void {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Amp CLI headless execute mode requires --dangerously-allow-all and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`,
  );
}

export function buildAmpCollabMcpConfigJson(
  command: string, scriptPath: string, bootstrapPath: string,
): string {
  return JSON.stringify({ harnesses_collab: { command, args: [scriptPath, bootstrapPath] } });
}

export interface AmpArgsOptions {
  collabMcpConfigJson?: string;
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

const AMP_MODES = new Set(["smart", "rush", "deep", "free", "large"]);

export function buildAmpArgs(options: AmpArgsOptions): string[] {
  assertAmpSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "Amp CLI does not support reasoning_effort/--effort; select an Amp mode via model (smart, rush, deep, free, large) instead.",
    );
  }
  const args: string[] = [];
  if (options.collabMcpConfigJson) {
    args.push("--mcp-config", options.collabMcpConfigJson);
  }
  if (options.resume) {
    args.push("threads", "continue");
    if (options.sessionId) args.push(options.sessionId);
    args.push("--execute", "--stream-json");
  } else {
    args.push("--execute", "--stream-json");
  }
  const model = options.model?.trim().toLowerCase() ?? "";
  // Amp's --mode only accepts its built-in modes; unknown/custom model IDs are
  // left to Amp's default mode (documented behavior preserved for callers).
  if (model && AMP_MODES.has(model)) {
    args.push("--mode", model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--dangerously-allow-all");
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}

interface AmpContentPart {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

export class AmpStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly toolNames = new Map<string, string>();
  private readonly seenToolCalls = new Set<string>();
  private readonly seenToolResults = new Set<string>();
  private readonly seenAssistant = new Set<string>();
  private lastEmittedMessage = "";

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

    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    this.ingestUsage(event.usage);

    switch (kind) {
      case "system": {
        this.sink.updateActivity("Amp session initialized");
        break;
      }
      case "assistant": {
        this.handleAssistant(event);
        break;
      }
      case "user": {
        this.handleUser(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Amp error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    // Amp stream-json emits complete assistant messages.
  }

  private extractSessionId(event: Record<string, unknown>): string | null {
    const session = firstString(
      event.session_id,
      event.sessionId,
      (event.message as Record<string, unknown> | undefined)?.session_id,
    );
    return session || null;
  }

  private handleAssistant(event: Record<string, unknown>): void {
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts: AmpContentPart[] = Array.isArray(content)
      ? (content as AmpContentPart[])
      : typeof content === "string"
        ? [{ type: "text", text: content }]
        : [];

    const fingerprint = `${safeStringify(message.id ?? "")}|${safeStringify(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value as
        | string
        | undefined;
      if (oldest !== undefined) this.seenAssistant.delete(oldest);
    }

    const textParts: string[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = firstString(part.thinking, part.text);
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString(part.name, "tool");
        this.emitToolCall(id, name, part.input ?? {});
      }
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }

  private handleUser(event: Record<string, unknown>): void {
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part as AmpContentPart;
      if (record.type !== "tool_result") continue;
      const id =
        typeof record.tool_use_id === "string" ? record.tool_use_id : "";
      const name =
        (id ? this.toolNames.get(id) : undefined) ||
        (typeof record.name === "string" && record.name) ||
        "tool";
      const isError = record.is_error === true;
      const text =
        contentToText(record.content) ||
        (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
    }
  }

  private handleResult(event: Record<string, unknown>): void {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.text === "string") text = event.text.trim();
    else if (typeof event.message === "string") text = event.message.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (event.result !== undefined) {
      text = contentToText(event.result).trim();
    }
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }

    const subtype =
      typeof event.subtype === "string" ? event.subtype : "";
    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.success === false ||
      Boolean(event.error) ||
      /error|fail/i.test(subtype) ||
      (typeof event.status === "string" && /error|fail/i.test(event.status));
    if (isError) {
      this.hasTerminalResult = false;
      const detail =
        extractErrorDetail(
          event.error ?? event.message ?? event.result ?? event.text,
        ) || "Amp error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }

  private emitToolCall(id: string, name: string, rawArgs: unknown): void {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted =
      typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private emitToolResult(
    id: string,
    name: string,
    isError: boolean,
    text: string,
  ): void {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text,
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`,
    );
  }

  private emitMessage(text: string): void {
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
    this.sink.addEvent("error", "Amp error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
