import type { StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutable, resolveExecutableOrThrow } from "./command.ts";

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

const CURSOR_FORBIDDEN_SANDBOX_FLAGS = [
  "--yolo",
  "--force",
  "-f",
  "--sandbox",
  "--mode",
] as const;

function assertCursorExtraArgsAllowed(
  extraArgs: string[] | undefined,
  sandbox: string | undefined,
): void {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = CURSOR_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`),
    );
    if (match) {
      throw new Error(
        `Cursor CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`,
      );
    }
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

export function findCursorCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  const override = commandOverride(source)?.trim();
  if (override) {
    return resolveExecutableOrThrow(override, "cursor-agent", env, "Cursor")
      .command;
  }
  const cursorAgent = resolveExecutable(undefined, "cursor-agent", env);
  if (cursorAgent) return cursorAgent.command;
  const agent = resolveExecutable(undefined, "agent", env);
  if (agent) return agent.command;
  throw new Error(
    "Could not locate Cursor CLI (add 'cursor-agent' or 'agent' to PATH, or set a command override for the harness).",
  );
}

export interface CursorArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

export function buildCursorArgs(options: CursorArgsOptions): string[] {
  assertCursorExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = ["-p", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  const lowered = model.toLowerCase();
  if (model && lowered !== "default" && lowered !== "auto") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "read-only") {
    args.push("--mode", "ask");
  } else if (options.sandbox === "workspace-write") {
    args.push("--force", "--sandbox", "enabled");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--force", "--sandbox", "disabled");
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
  return args;
}

interface CursorContentPart {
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

export class CursorStreamParser {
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
    this.ingestUsage(asRecord(event.data).usage);

    switch (kind) {
      case "system":
      case "init": {
        this.sink.updateActivity("Cursor session initialized");
        break;
      }
      case "thinking": {
        const text =
          firstString(event.text, event.thinking) ||
          contentToText(event.content ?? event.message ?? event.delta);
        if (text.trim()) {
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
        break;
      }
      case "assistant": {
        this.handleAssistant(event);
        break;
      }
      case "tool_call": {
        this.handleToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleToolResult(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Cursor error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    // Cursor stream-json emits complete assistant messages.
  }

  private extractSessionId(event: Record<string, unknown>): string | null {
    const session = firstString(
      event.session_id,
      event.sessionId,
      asRecord(event.message).session_id,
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
    const parts: CursorContentPart[] = Array.isArray(content)
      ? (content as CursorContentPart[])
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
      } else if (part.type === "tool_use" || part.type === "tool_call") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString(part.name, "tool");
        const args =
          part.input ??
          (part as unknown as Record<string, unknown>).arguments ??
          (part as unknown as Record<string, unknown>).args ??
          {};
        this.emitToolCall(id, name, args);
      }
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }

  private handleToolCall(event: Record<string, unknown>): void {
    const subtype =
      typeof event.subtype === "string" ? event.subtype.toLowerCase() : "";
    const toolCallRaw = event.tool_call;
    let nestedName = "";
    let nested: Record<string, unknown> = {};
    if (toolCallRaw && typeof toolCallRaw === "object" && !Array.isArray(toolCallRaw)) {
      const direct = toolCallRaw as Record<string, unknown>;
      if (
        typeof direct.name === "string" ||
        typeof direct.toolName === "string" ||
        typeof direct.args === "object"
      ) {
        nested = direct;
      } else {
        for (const [key, value] of Object.entries(direct)) {
          if (value && typeof value === "object" && !Array.isArray(value)) {
            nestedName = key;
            nested = value as Record<string, unknown>;
            break;
          }
        }
      }
    }
    const name = firstString(
      event.toolName,
      event.tool_name,
      event.name,
      event.tool,
      nestedName,
      nested.name,
      nested.toolName,
      "tool",
    );
    const id = firstString(
      event.call_id,
      event.tool_call_id,
      event.toolCallId,
      event.id,
      event.callId,
      nested.id,
    );
    if (id) this.toolNames.set(id, name);
    const args =
      nested.args ??
      nested.arguments ??
      nested.parameters ??
      nested.input ??
      event.args ??
      event.arguments ??
      event.input ??
      event.parameters ??
      {};
    const result =
      nested.result ??
      event.result ??
      event.output ??
      event.content;
    const isError =
      event.isError === true ||
      event.is_error === true ||
      nested.isError === true ||
      nested.is_error === true ||
      (typeof nested.status === "string" &&
        /error|fail/i.test(nested.status)) ||
      (result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (result as Record<string, unknown>).success === false);

    if (subtype === "completed" || subtype === "complete") {
      const raw = isError ? nested.error ?? event.error ?? result : result;
      const text =
        contentToText(raw ?? "") ||
        (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
      return;
    }
    this.emitToolCall(id, name, args);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const data = asRecord(event.data);
    const id = firstString(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id,
      data.tool_call_id,
      data.toolCallId,
    );
    const name = firstString(
      event.toolName,
      event.tool_name,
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
      data.is_error === true;
    const raw =
      event.result ??
      event.output ??
      event.content ??
      event.value ??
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

  private handleResult(event: Record<string, unknown>): void {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw =
      event.result ?? event.text ?? event.content ?? event.message;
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
        extractErrorDetail(event.error ?? event.message ?? event.result) ||
        (text ? `Cursor error: ${text}` : "Cursor error.");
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
    this.sink.addEvent("error", "Cursor error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
