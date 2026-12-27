import { mergeCollabSystemSettings } from "./gemini.ts";
import path from "node:path";
import type { StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";

export function defaultQwenSystemSettingsPath(
  env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return path.win32.join(env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData", "qwen-code", "settings.json");
  }
  if (platform === "darwin") return "/Library/Application Support/QwenCode/settings.json";
  return "/etc/qwen-code/settings.json";
}

export function buildMergedQwenSystemSettings(
  env: NodeJS.ProcessEnv, command: string, scriptPath: string, bootstrapPath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  return mergeCollabSystemSettings(
    env.QWEN_CODE_SYSTEM_SETTINGS_PATH, defaultQwenSystemSettingsPath(env, platform),
    command, scriptPath, bootstrapPath,
  );
}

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

const QWEN_FORBIDDEN_SANDBOX_FLAGS = [
  "--yolo",
  "-y",
  "--approval-mode",
] as const;

function assertQwenExtraArgsAllowed(
  extraArgs: string[] | undefined,
  sandbox: string | undefined,
): void {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = QWEN_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`),
    );
    if (match) {
      throw new Error(
        `Qwen CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`,
      );
    }
  }
}

export function findQwenCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "qwen",
    env,
    "Qwen",
  ).command;
}

export interface QwenArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  prompt?: string;
  extraArgs?: string[];
}

export function buildQwenArgs(options: QwenArgsOptions): string[] {
  assertQwenExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = [
    "-p",
    options.prompt !== undefined ? options.prompt : "",
    "--output-format",
    "stream-json",
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
  }
  if (options.sandbox === "read-only") {
    args.push("--approval-mode", "plan");
  } else if (options.sandbox === "workspace-write") {
    args.push("--approval-mode", "auto-edit");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--yolo");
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

interface QwenContentPart {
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

export class QwenStreamParser {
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

    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    this.ingestUsage(event.usage);
    this.ingestUsage(event.stats);

    switch (kind) {
      case "init":
      case "session":
      case "system": {
        this.sink.updateActivity("Qwen session initialized");
        break;
      }
      case "thought":
      case "thinking": {
        this.handleThinking(event);
        break;
      }
      case "message": {
        this.handleGeminiMessage(event);
        break;
      }
      case "assistant": {
        this.handleClaudeAssistant(event);
        break;
      }
      case "user": {
        this.handleClaudeUser(event);
        break;
      }
      case "tool_use":
      case "tool_call":
      case "function_call": {
        this.handleToolUse(event);
        break;
      }
      case "tool_result":
      case "function_response": {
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
          "Qwen error.";
        const severity =
          typeof event.severity === "string"
            ? event.severity.trim().toLowerCase()
            : "";
        if (severity === "warning" || severity === "warn") {
          if (detail.trim()) {
            this.sink.addEvent("status", "Qwen warning", detail);
            this.sink.updateActivity(`Warning: ${detail.slice(0, 120)}`);
          }
          break;
        }
        this.setError(detail);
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

  private extractSessionId(event: Record<string, unknown>): string | null {
    const session = firstString(
      event.session_id,
      event.sessionId,
      event.thread_id,
      asRecord(event.message).session_id,
    );
    return session || null;
  }

  private handleThinking(event: Record<string, unknown>): void {
    const text =
      firstString(event.text, event.thinking, event.thought) ||
      contentToText(event.content ?? event.message ?? "");
    const trimmed = text.trim();
    if (!trimmed) return;
    this.sink.markFirstToken?.();
    this.sink.addEvent("thinking", "Thinking", trimmed);
    this.sink.updateActivity(`Thinking: ${trimmed.slice(0, 120)}`);
  }

  private handleGeminiMessage(event: Record<string, unknown>): void {
    const role = typeof event.role === "string" ? event.role : "assistant";
    if (role !== "assistant" && role !== "model") return;
    const raw = event.content ?? event.text ?? event.message ?? event.delta;
    const text =
      typeof raw === "string" ? raw : raw !== undefined ? contentToText(raw) : "";
    if (!text) return;
    this.sink.markFirstToken?.();

    if (event.delta === true) {
      this.streamText += text;
      this.sink.updateActivity(
        `Writing: ${this.streamText.trim().slice(0, 120)}`,
      );
      return;
    }
    const combined = this.streamText ? `${this.streamText}${text}` : text;
    this.streamText = "";
    this.finalMessage = combined.trim();
    this.emitMessage(this.finalMessage);
  }

  private handleClaudeAssistant(event: Record<string, unknown>): void {
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);

    const content = message.content ?? event.content;
    const parts: QwenContentPart[] = Array.isArray(content)
      ? (content as QwenContentPart[])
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
      } else if (part.type === "tool_use" || part.type === "tool_call") {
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
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part as QwenContentPart;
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

  private handleToolUse(event: Record<string, unknown>): void {
    const nested = asRecord(event.tool);
    const name = firstString(
      event.tool_name,
      event.name,
      nested.name,
      event.tool,
      "tool",
    );
    const id = firstString(
      event.tool_id,
      event.id,
      event.call_id,
      event.tool_call_id,
    );
    const args =
      event.parameters ??
      event.args ??
      event.input ??
      event.arguments ??
      nested.args ??
      {};
    this.emitToolCall(id, name, args);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const id = firstString(
      event.tool_id,
      event.tool_use_id,
      event.tool_call_id,
      event.call_id,
      event.id,
    );
    const name = firstString(
      event.tool_name,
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
      event.output ?? event.result ?? event.content ?? event.response ?? event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }

  private handleResult(event: Record<string, unknown>): void {
    this.sink.markGenerationEnd?.();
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
          event.error ?? event.message ?? event.result ?? event.text,
        ) || "Qwen error.";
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
    this.sink.addEvent("error", "Qwen error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
