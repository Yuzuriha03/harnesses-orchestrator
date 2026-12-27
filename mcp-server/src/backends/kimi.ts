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

export function findKimiCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "kimi",
    env,
    "Kimi",
  ).command;
}

export function assertKimiSandbox(sandbox?: string): void {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Kimi CLI print mode only supports --yolo and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`,
  );
}

export function buildKimiCollabMcpConfig(
  command: string, scriptPath: string, bootstrapPath: string,
) {
  return { mcpServers: { harnesses_collab: { command, args: [scriptPath, bootstrapPath] } } };
}

export interface KimiArgsOptions {
  collabMcpConfigPath?: string;
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  prompt?: string;
  extraArgs?: string[];
}

export function buildKimiArgs(options: KimiArgsOptions): string[] {
  assertKimiSandbox(options.sandbox);
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    "--prompt",
    options.prompt ?? "",
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--yolo");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--session", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  if (options.collabMcpConfigPath) {
    args.push("--mcp-config-file", options.collabMcpConfigPath);
  }
  return args;
}

export class KimiStreamParser {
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
    const role = typeof event.role === "string" ? event.role : "";

    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    this.ingestUsage(event.usage);
    this.ingestUsage(asRecord(event.message).usage);

    if (kind === "error") {
      const detail =
        extractErrorDetail(event.error ?? event.message ?? event) ||
        "Kimi error.";
      this.setError(detail);
      return;
    }
    if (kind === "session" || kind === "init") {
      this.sink.updateActivity("Kimi session initialized");
      return;
    }
    if (role === "assistant") {
      this.handleAssistant(event);
      return;
    }
    if (role === "tool") {
      this.handleToolRole(event);
      return;
    }

    switch (kind) {
      case "tool_call": {
        this.handleToolCallEvent(event);
        break;
      }
      case "tool_result": {
        this.handleToolResultEvent(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    // Kimi stream-json emits complete messages.
  }

  private extractSessionId(
    event: Record<string, unknown>,
    kind: string,
  ): string | null {
    const direct = firstString(
      event.session_id,
      event.sessionId,
      event.thread_id,
      asRecord(event.message).session_id,
    );
    if (direct) return direct;
    if (kind === "session" || kind === "init") {
      const id = firstString(event.id);
      if (id) return id;
    }
    return null;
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
    const toolCallsRaw =
      message.tool_calls ??
      message.toolCalls ??
      event.tool_calls ??
      event.toolCalls;
    const toolCalls = Array.isArray(toolCallsRaw) ? toolCallsRaw : [];

    const fingerprint = `${safeStringify(message.id ?? "")}|${safeStringify(content)}|${safeStringify(toolCallsRaw)}`;
    if (content !== undefined || toolCalls.length > 0) {
      if (this.seenAssistant.has(fingerprint)) return;
      this.seenAssistant.add(fingerprint);
      if (this.seenAssistant.size > 200) {
        const oldest = this.seenAssistant.values().next().value as
          | string
          | undefined;
        if (oldest !== undefined) this.seenAssistant.delete(oldest);
      }
    }

    const textParts: string[] = [];
    if (typeof content === "string") {
      if (content.trim()) textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawPart of content) {
        if (typeof rawPart === "string") {
          if (rawPart.trim()) textParts.push(rawPart);
          continue;
        }
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as Record<string, unknown>;
        const partType =
          typeof part.type === "string" ? part.type.toLowerCase() : "";
        if (
          partType === "think" ||
          partType === "thinking" ||
          partType === "reasoning" ||
          part.think !== undefined ||
          part.thinking !== undefined
        ) {
          const thinkText = firstString(
            part.think,
            part.thinking,
            part.text,
            part.content,
          );
          if (thinkText) {
            this.sink.addEvent("thinking", "Thinking", thinkText);
            this.sink.updateActivity(`Thinking: ${thinkText.slice(0, 120)}`);
          }
          continue;
        }
        if (
          partType === "tool_use" ||
          partType === "tool_call" ||
          partType === "tool_use_block"
        ) {
          const id = firstString(part.id, part.tool_call_id);
          const name = firstString(part.name, part.toolName, "tool");
          const args =
            part.input ?? part.arguments ?? part.args ?? part.parameters ?? {};
          this.emitToolCall(id, name, args);
          continue;
        }
        const text = firstString(part.text, part.content);
        if (text) textParts.push(text);
      }
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }

    for (const rawCall of toolCalls) {
      const call = asRecord(rawCall);
      const fn = asRecord(call.function);
      const name = firstString(
        fn.name,
        call.name,
        call.toolName,
        call.tool_name,
        "tool",
      );
      const id = firstString(call.id, call.tool_call_id, call.toolCallId);
      const args =
        fn.arguments ??
        call.arguments ??
        call.args ??
        call.input ??
        call.parameters ??
        {};
      this.emitToolCall(id, name, args);
    }
  }

  private handleToolRole(event: Record<string, unknown>): void {
    const id = firstString(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id,
    );
    const name = firstString(
      event.name,
      event.tool_name,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.status === "error" ||
      event.status === "failed";
    const raw =
      event.content ?? event.result ?? event.output ?? event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }

  private handleToolCallEvent(event: Record<string, unknown>): void {
    const name = firstString(
      event.tool_name,
      event.toolName,
      event.name,
      event.tool,
      "tool",
    );
    const id = firstString(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id,
    );
    const args =
      event.arguments ??
      event.args ??
      event.input ??
      event.parameters ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleToolResultEvent(event: Record<string, unknown>): void {
    const id = firstString(
      event.tool_call_id,
      event.toolCallId,
      event.tool_use_id,
      event.call_id,
      event.id,
    );
    const name = firstString(
      event.tool_name,
      event.toolName,
      event.name,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      event.is_error === true ||
      event.isError === true ||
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

  private handleResult(event: Record<string, unknown>): void {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.response === "string") text = event.response.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (typeof event.message === "string") text = event.message.trim();
    else if (typeof event.text === "string") text = event.text.trim();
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
        ) || "Kimi error.";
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
    this.sink.addEvent("error", "Kimi error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
