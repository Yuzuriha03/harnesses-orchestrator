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

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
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

function extractPayloadText(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) return contentToText(raw).trim();
  if (typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const hasExtractableText =
      typeof record.text === "string" ||
      typeof record.content === "string" ||
      typeof record.output === "string" ||
      (record.content !== undefined &&
        contentToText(record.content).trim() !== "") ||
      (record.output !== undefined &&
        contentToText(record.output).trim() !== "");
    if (!hasExtractableText) return "";
    return contentToText(raw).trim();
  }
  return contentToText(raw).trim();
}

export function findGooseCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "goose",
    env,
    "Goose",
  ).command;
}

export function assertGooseSandbox(sandbox?: string): void {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Goose CLI headless mode requires GOOSE_MODE=auto and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`,
  );
}

export function formatGooseShlexToken(token: string): string {
  return "'" + token.replaceAll("'", "'\\''") + "'";
}

export function buildGooseCollabExtensionArg(
  command: string, scriptPath: string, bootstrapPath: string,
): string {
  return [command, scriptPath, bootstrapPath].map(formatGooseShlexToken).join(" ");
}

export interface GooseArgsOptions {
  collabExtension?: string;
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

export function buildGooseArgs(options: GooseArgsOptions): string[] {
  assertGooseSandbox(options.sandbox);
  const args = ["run", "-i", "-", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.resume) {
    args.push("--resume");
    if (options.sessionId) {
      args.push("--name", options.sessionId);
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  if (options.collabExtension) {
    args.push("--with-extension", options.collabExtension);
  }
  return args;
}

export class GooseStreamParser {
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

    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    this.ingestUsage(event.usage);
    this.ingestUsage(asRecord(event.message).usage);

    switch (kind) {
      case "message": {
        this.handleMessage(event);
        break;
      }
      case "complete":
      case "result": {
        this.handleComplete(event);
        break;
      }
      case "notification": {
        this.handleNotification(event);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Goose error.";
        this.setError(detail);
        break;
      }
      case "tool_call":
      case "tool_use": {
        this.handleDirectToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleDirectToolResult(event);
        break;
      }
      case "session":
      case "init":
      case "system": {
        this.sink.updateActivity("Goose session initialized");
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    // Goose stream-json emits complete messages.
  }

  private extractSessionId(
    event: Record<string, unknown>,
    kind: string,
  ): string | null {
    const direct = firstString(
      event.session_id,
      event.sessionId,
      asRecord(event.message).session_id,
      asRecord(event.message).sessionId,
    );
    if (direct) return direct;
    if (kind === "session" || kind === "init") {
      const id = firstString(event.id);
      if (id) return id;
    }
    return null;
  }

  private handleMessage(event: Record<string, unknown>): void {
    const msgRaw = event.message;
    const message =
      msgRaw && typeof msgRaw === "object" && !Array.isArray(msgRaw)
        ? (msgRaw as Record<string, unknown>)
        : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);

    const role =
      typeof message.role === "string"
        ? message.role
        : typeof event.role === "string"
          ? event.role
          : "assistant";
    const allowText =
      role === "assistant" || role === "model" || role === "";
    const content = message.content ?? event.content;
    if (content === undefined) return;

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
    const items: unknown[] = Array.isArray(content)
      ? content
      : [content];
    for (const item of items) {
      if (typeof item === "string") {
        if (allowText && item.trim()) textParts.push(item);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const block = item as Record<string, unknown>;
      const blockType =
        typeof block.type === "string" ? block.type.toLowerCase() : "";
      if (
        blockType === "thinking" ||
        blockType === "think" ||
        blockType === "reasoning" ||
        block.thinking !== undefined
      ) {
        const text = firstString(block.thinking, block.think, block.text);
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
        }
        continue;
      }
      if (
        blockType === "toolrequest" ||
        blockType === "tool_request" ||
        blockType === "tool_call" ||
        blockType === "tool_use"
      ) {
        this.handleToolRequestBlock(block);
        continue;
      }
      if (
        blockType === "toolresponse" ||
        blockType === "tool_response" ||
        blockType === "tool_result"
      ) {
        this.handleToolResponseBlock(block);
        continue;
      }
      if (blockType === "text" || typeof block.text === "string") {
        if (allowText && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text);
        }
      }
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }

  private handleToolRequestBlock(block: Record<string, unknown>): void {
    const toolCall = asRecord(block.toolCall ?? block.tool_call);
    const value = asRecord(toolCall.value);
    const call = value.name !== undefined || value.arguments !== undefined
      ? value
      : toolCall;
    const id = firstString(
      block.id,
      block.toolCallId,
      block.tool_call_id,
      toolCall.id,
      call.id,
    );
    const name = firstString(
      call.name,
      call.toolName,
      block.name,
      block.toolName,
      "tool",
    );
    const args =
      call.arguments ??
      call.args ??
      call.input ??
      call.parameters ??
      block.arguments ??
      block.args ??
      block.input ??
      block.parameters ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleToolResponseBlock(block: Record<string, unknown>): void {
    const toolResult = asRecord(block.toolResult ?? block.tool_result);
    const value = asRecord(toolResult.value);
    const id = firstString(
      block.id,
      block.toolCallId,
      block.tool_call_id,
      toolResult.id,
    );
    const name = firstString(
      block.name,
      block.toolName,
      toolResult.name,
      toolResult.toolName,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const status = firstString(block.status, toolResult.status);
    const isError =
      block.isError === true ||
      block.is_error === true ||
      toolResult.isError === true ||
      toolResult.is_error === true ||
      /error|fail/i.test(status);
    const raw =
      block.result ??
      block.value ??
      block.output ??
      block.content ??
      block.error ??
      toolResult.result ??
      value.output ??
      value.result ??
      toolResult.value ??
      toolResult.output ??
      toolResult.content ??
      toolResult.error ??
      block.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }

  private handleComplete(event: Record<string, unknown>): void {
    this.ingestUsage(
      event.usage ??
        event.stats ??
        event.message ??
        event,
    );
    const raw =
      event.finalText ??
      event.finalMessage ??
      event.result ??
      event.text ??
      event.message ??
      event.content;
    const text = extractPayloadText(raw);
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
        ) || "Goose error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }

  private handleNotification(event: Record<string, unknown>): void {
    const detail =
      extractErrorDetail(
        event.message ?? event.text ?? event.notification ?? event.data ?? event,
      ) || "Notification";
    this.sink.addEvent("status", "Goose notification", detail);
    this.sink.updateActivity(`Notification: ${detail.slice(0, 120)}`);
  }

  private handleDirectToolCall(event: Record<string, unknown>): void {
    const toolCall = asRecord(event.toolCall ?? event.tool_call);
    const value = asRecord(toolCall.value);
    const call = value.name !== undefined ? value : toolCall;
    const id = firstString(
      event.id,
      event.tool_call_id,
      event.toolCallId,
      toolCall.id,
    );
    const name = firstString(
      event.toolName,
      event.name,
      event.tool_name,
      call.name,
      call.toolName,
      "tool",
    );
    const args =
      event.arguments ??
      event.args ??
      event.input ??
      event.parameters ??
      call.arguments ??
      call.args ??
      call.input ??
      call.parameters ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleDirectToolResult(event: Record<string, unknown>): void {
    const id = firstString(
      event.tool_call_id,
      event.toolCallId,
      event.tool_use_id,
      event.call_id,
      event.id,
    );
    const name = firstString(
      event.toolName,
      event.tool_name,
      event.name,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      event.isError === true ||
      event.is_error === true ||
      event.success === false ||
      event.status === "error" ||
      event.status === "failed";
    const raw =
      event.result ?? event.output ?? event.content ?? event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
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
    this.sink.addEvent("error", "Goose error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
