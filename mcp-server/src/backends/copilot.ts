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

export function findCopilotCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "copilot",
    env,
    "Copilot",
  ).command;
}

export function assertCopilotSandbox(sandbox?: string): void {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Copilot CLI headless mode requires --allow-all and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`,
  );
}

export function buildCopilotCollabMcpConfig(
  command: string, scriptPath: string, bootstrapPath: string,
) {
  return {
    mcpServers: {
      harnesses_collab: { type: "local", command, args: [scriptPath, bootstrapPath], tools: ["*"] },
    },
  };
}

export interface CopilotArgsOptions {
  collabMcpConfigPath?: string;
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  prompt?: string;
  extraArgs?: string[];
}

export function buildCopilotArgs(options: CopilotArgsOptions): string[] {
  assertCopilotSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "Copilot CLI does not support reasoning_effort/--effort; omit reasoning_effort or configure a model that handles effort internally.",
    );
  }
  const args = [
    "-p",
    options.prompt ?? "",
    "--output-format",
    "json",
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--allow-all");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  if (options.collabMcpConfigPath) {
    args.push("--additional-mcp-config", "@" + options.collabMcpConfigPath);
  }
  return args;
}

interface CopilotContentPart {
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

export class CopilotStreamParser {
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
  private streamText = "";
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
    const data = asRecord(event.data);

    const session = this.extractSessionId(event, data);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    this.ingestUsage(event.usage);
    this.ingestUsage(data.usage);

    switch (kind) {
      case "session.start":
      case "session.resume": {
        this.sink.updateActivity("Copilot session initialized");
        break;
      }
      case "assistant.message_delta": {
        this.handleDelta(event, data);
        break;
      }
      case "assistant.message": {
        this.handleAssistantMessage(event, data);
        break;
      }
      case "tool.execution_start": {
        this.handleToolStart(event, data);
        break;
      }
      case "tool.execution_complete": {
        this.handleToolComplete(event, data);
        break;
      }
      case "result":
      case "session.shutdown": {
        this.handleResult(event, data);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(
            event.error ?? event.message ?? data.error ?? data.message ?? event,
          ) || "Copilot error.";
        this.setError(detail);
        break;
      }
      // Claude-compatible shapes emitted by some Copilot builds.
      case "assistant": {
        this.handleClaudeAssistant(event);
        break;
      }
      case "user": {
        this.handleClaudeUser(event);
        break;
      }
      case "tool_call": {
        this.handleGenericToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleGenericToolResult(event);
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
  }

  private extractSessionId(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): string | null {
    const session = firstString(
      data.sessionId,
      data.session_id,
      event.sessionId,
      event.session_id,
    );
    return session || null;
  }

  private handleDelta(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    const raw =
      data.deltaContent ??
      data.delta ??
      data.text ??
      event.deltaContent ??
      event.delta ??
      event.text;
    const text =
      typeof raw === "string"
        ? raw
        : raw !== undefined
          ? contentToText(raw)
          : "";
    if (!text) return;
    this.sink.markFirstToken?.();
    this.streamText += text;
    this.sink.updateActivity(
      `Writing: ${this.streamText.trim().slice(0, 120)}`,
    );
  }

  private handleAssistantMessage(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    this.ingestUsage(data.usage ?? event.usage);
    const reasoning = firstString(
      data.reasoningText,
      data.reasoning,
      event.reasoningText,
      event.reasoning,
    );
    const contentRaw = data.content ?? event.content;
    const contentText =
      typeof contentRaw === "string"
        ? contentRaw.trim()
        : contentRaw !== undefined
          ? contentToText(contentRaw).trim()
          : "";
    const toolRequestsRaw = data.toolRequests ?? event.toolRequests;
    const toolRequests = Array.isArray(toolRequestsRaw) ? toolRequestsRaw : [];

    const fingerprint = `${firstString(data.messageId, event.messageId, event.id)}|${safeStringify(contentRaw)}|${safeStringify(toolRequestsRaw)}|${reasoning}`;
    if (contentRaw !== undefined || reasoning || toolRequests.length > 0) {
      if (this.seenAssistant.has(fingerprint)) return;
      this.seenAssistant.add(fingerprint);
      if (this.seenAssistant.size > 200) {
        const oldest = this.seenAssistant.values().next().value as
          | string
          | undefined;
        if (oldest !== undefined) this.seenAssistant.delete(oldest);
      }
    }

    if (reasoning) {
      this.sink.markFirstToken?.();
      this.sink.addEvent("thinking", "Thinking", reasoning);
      this.sink.updateActivity("Thinking...");
    }

    let text = contentText;
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.sink.markFirstToken?.();
      this.finalMessage = text;
      this.emitMessage(text);
    }

    for (const rawRequest of toolRequests) {
      const request = asRecord(rawRequest);
      const name = firstString(
        request.name,
        request.toolName,
        request.tool,
        "tool",
      );
      const id = firstString(
        request.id,
        request.toolCallId,
        request.callId,
      );
      const args =
        request.arguments ??
        request.args ??
        request.input ??
        request.parameters ??
        {};
      this.emitToolCall(id, name, args);
    }
  }

  private handleToolStart(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    const name = firstString(
      data.toolName,
      data.name,
      event.toolName,
      event.name,
      "tool",
    );
    const id = firstString(
      data.toolCallId,
      data.toolCallID,
      data.id,
      event.toolCallId,
      event.id,
    );
    const args =
      data.arguments ??
      data.args ??
      data.input ??
      event.arguments ??
      event.args ??
      event.input ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleToolComplete(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    const id = firstString(
      data.toolCallId,
      data.toolCallID,
      data.callId,
      event.toolCallId,
      event.id,
    );
    const name = firstString(
      data.toolName,
      data.name,
      event.toolName,
      event.name,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      data.success === false ||
      data.isError === true ||
      data.is_error === true ||
      event.success === false ||
      event.isError === true ||
      event.is_error === true;
    const raw = isError
      ? data.error ??
        data.result ??
        data.output ??
        event.error ??
        event.result ??
        event.output
      : data.result ??
        data.output ??
        data.error ??
        event.result ??
        event.output ??
        event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }

  private handleResult(
    event: Record<string, unknown>,
    data: Record<string, unknown>,
  ): void {
    this.sink.markGenerationEnd?.();
    this.ingestUsage(
      event.usage ??
        data.usage ??
        event.stats ??
        data.stats ??
        event,
    );
    const raw = event.result ?? data.result ?? event.content ?? data.content;
    let text = "";
    if (typeof raw === "string") text = raw.trim();
    else if (raw !== undefined) text = contentToText(raw).trim();
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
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
          event.error ?? data.error ?? event.message ?? event.result,
        ) || (text ? `Copilot error: ${text}` : "Copilot error.");
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }

  private handleClaudeAssistant(event: Record<string, unknown>): void {
    const message = event.message && typeof event.message === "object"
      ? (event.message as Record<string, unknown>)
      : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts: CopilotContentPart[] = Array.isArray(content)
      ? (content as CopilotContentPart[])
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
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          this.sink.markFirstToken?.();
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

  private handleClaudeUser(event: Record<string, unknown>): void {
    const message = event.message && typeof event.message === "object"
      ? (event.message as Record<string, unknown>)
      : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part as CopilotContentPart;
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

  private handleGenericToolCall(event: Record<string, unknown>): void {
    const data = asRecord(event.data);
    const name = firstString(
      event.toolName,
      event.name,
      event.tool,
      data.toolName,
      data.name,
      "tool",
    );
    const id = firstString(
      event.toolCallId,
      event.tool_call_id,
      event.call_id,
      event.id,
      data.toolCallId,
      data.id,
    );
    const args =
      event.arguments ??
      event.args ??
      event.input ??
      event.parameters ??
      data.arguments ??
      data.args ??
      data.input ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleGenericToolResult(event: Record<string, unknown>): void {
    const data = asRecord(event.data);
    const id = firstString(
      event.toolCallId,
      event.tool_use_id,
      event.toolCallID,
      event.call_id,
      event.id,
      data.toolCallId,
      data.id,
    );
    const name = firstString(
      event.toolName,
      event.name,
      event.tool,
      data.toolName,
      data.name,
      id ? this.toolNames.get(id) : undefined,
      "tool",
    );
    const isError =
      event.isError === true ||
      event.is_error === true ||
      event.success === false ||
      data.isError === true ||
      data.is_error === true ||
      data.success === false;
    const raw =
      event.result ??
      event.output ??
      event.content ??
      event.error ??
      data.result ??
      data.output ??
      data.content ??
      data.error;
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
    this.sink.markGenerationEnd?.();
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
    this.sink.markGenerationStart?.();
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
    this.sink.addEvent("error", "Copilot error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
