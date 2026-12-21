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

const DROID_FORBIDDEN_SANDBOX_FLAGS = ["--auto"] as const;

function assertDroidExtraArgsAllowed(
  extraArgs: string[] | undefined,
  sandbox: string | undefined,
): void {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = DROID_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`),
    );
    if (match) {
      throw new Error(
        `Droid CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`,
      );
    }
  }
}

export const DROID_RESUME_SESSION_REQUIRED_ERROR =
  "Droid CLI resume requires an explicit sessionId (--session-id).";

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

export function findDroidCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "droid",
    env,
    "Droid",
  ).command;
}

export interface DroidArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

export function buildDroidArgs(options: DroidArgsOptions): string[] {
  if (options.resume && !options.sessionId) {
    throw new Error(DROID_RESUME_SESSION_REQUIRED_ERROR);
  }
  assertDroidExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = ["exec", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
  }
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    args.push("-r", effort);
  }
  if (options.sandbox === "workspace-write") {
    args.push("--auto", "medium");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--auto", "high");
  }
  // read-only and undefined omit --auto, preserving Droid's native read-only default.
  if (options.resume && options.sessionId) {
    args.push("--session-id", options.sessionId);
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}

export class DroidStreamParser {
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
        this.sink.updateActivity("Droid session initialized");
        break;
      }
      case "message": {
        this.handleMessage(event);
        break;
      }
      case "thinking": {
        const text =
          firstString(event.text, event.thinking, event.content) ||
          contentToText(event.message ?? "");
        if (text.trim()) {
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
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
      case "completion": {
        this.handleCompletion(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Droid error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }

  finalize(): void {
    // Droid stream-json emits complete messages.
  }

  private extractSessionId(event: Record<string, unknown>): string | null {
    const session = firstString(
      event.session_id,
      event.sessionId,
      asRecord(event.message).session_id,
    );
    return session || null;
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
    if (role !== "assistant" && role !== "model") return;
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
          partType === "thinking" ||
          partType === "think" ||
          partType === "reasoning" ||
          part.thinking !== undefined
        ) {
          const thinkText = firstString(part.thinking, part.think, part.text);
          if (thinkText) {
            this.sink.addEvent("thinking", "Thinking", thinkText);
            this.sink.updateActivity("Thinking...");
          }
        } else if (partType === "tool_use" || partType === "tool_call") {
          const id = firstString(part.id, part.tool_call_id);
          const name = firstString(part.name, part.toolName, "tool");
          const args =
            part.input ?? part.arguments ?? part.args ?? part.parameters ?? {};
          this.emitToolCall(id, name, args);
        } else {
          const text = firstString(part.text);
          if (text) textParts.push(text);
        }
      }
    } else {
      const text = contentToText(content).trim();
      if (text) textParts.push(text);
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }

  private handleToolCall(event: Record<string, unknown>): void {
    const name = firstString(
      event.toolName,
      event.tool_name,
      event.name,
      event.tool,
      "tool",
    );
    const id = firstString(
      event.toolCallId,
      event.tool_call_id,
      event.call_id,
      event.id,
    );
    const args =
      event.parameters ??
      event.arguments ??
      event.args ??
      event.input ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const id = firstString(
      event.toolCallId,
      event.tool_call_id,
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
      event.value ?? event.result ?? event.output ?? event.content ?? event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }

  private handleCompletion(event: Record<string, unknown>): void {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw =
      event.finalText ?? event.summary ?? event.result ?? event.text ?? event.message;
    let text = "";
    if (typeof raw === "string") text = raw.trim();
    else if (raw !== undefined) text = contentToText(raw).trim();
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
  }

  private handleResult(event: Record<string, unknown>): void {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw =
      event.finalText ?? event.result ?? event.text ?? event.message ?? event.content;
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
        ) || "Droid error.";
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
    this.sink.addEvent("error", "Droid error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
