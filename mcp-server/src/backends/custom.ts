import path from "node:path";
import type { HarnessConfig } from "../user-config.ts";
import type { StreamSink, TokenUsage } from "../types.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";
import { assertWindowsCommandSafe } from "../process-utils.ts";

const TOKEN_REGEX = /\{\{\s*(prompt|model|effort|workdir|session_id|sandbox)\s*\}\}/g;
const PLACEHOLDER_ONLY_REGEX =
  /^\s*(?:\{\{\s*(?:prompt|model|effort|workdir|session_id|sandbox)\s*\}\}\s*)+$/;
const MAX_FALLBACK_TEXT_BYTES = 256 * 1024;

export interface CustomArgsValues {
  prompt?: string;
  model?: string;
  effort?: string | null;
  workdir?: string;
  session_id?: string | null;
  sandbox?: string;
}

export function findCustomCommand(
  harness: Pick<HarnessConfig, "command" | "displayName" | "id">,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const command = harness.command?.trim();
  if (!command) {
    throw new Error(
      `Harness '${harness.id}' (custom) requires a 'command' override in config.json.`,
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

/**
 * Substitute safe template tokens. Never invokes a shell; unused optional
 * tokens (and their immediately preceding flag, when applicable) are dropped.
 */
export function substituteCustomArgs(
  template: readonly string[],
  values: CustomArgsValues,
): string[] {
  const tokenValues: Record<string, string> = {
    prompt: values.prompt ?? "",
    model: values.model ?? "",
    effort: values.effort ?? "",
    workdir: values.workdir ?? "",
    session_id: values.session_id ?? "",
    sandbox: values.sandbox ?? "",
  };

  const result: string[] = [];
  for (const raw of template) {
    const text = String(raw);
    const hasTokens = new RegExp(TOKEN_REGEX.source).test(text);
    if (!hasTokens) {
      result.push(text);
      continue;
    }

    let missing = false;
    const replaced = text.replace(
      new RegExp(TOKEN_REGEX.source, "g"),
      (_match, rawName: string) => {
        const value = tokenValues[rawName] ?? "";
        if (!value) {
          missing = true;
          return "";
        }
        return value;
      },
    );

    if (missing) {
      if (PLACEHOLDER_ONLY_REGEX.test(text)) {
        // Drop the token argument and a preceding standalone flag, if any
        // (for example "--effort {{effort}}" when effort is absent).
        const last = result.length > 0 ? result[result.length - 1] : undefined;
        if (last !== undefined && /^--?[A-Za-z0-9]/.test(last) && !last.includes("=")) {
          result.pop();
        }
        continue;
      }
      if (/^--?[A-Za-z0-9][^=]*=/.test(text) && replaced.trim().endsWith("=")) {
        continue;
      }
      if (!replaced.trim()) continue;
      result.push(replaced);
      continue;
    }
    result.push(replaced);
  }
  return result;
}

export function buildCustomArgs(
  harness: Pick<HarnessConfig, "argsTemplate" | "resumeArgsTemplate" | "extraArgs" | "promptMode">,
  values: CustomArgsValues,
  options: { resume?: boolean } = {},
): string[] {
  const resume = options.resume === true;
  const template =
    (resume ? harness.resumeArgsTemplate : undefined) ??
    harness.argsTemplate ??
    (harness.promptMode === "arg" ? ["{{prompt}}"] : []);

  const hasPromptToken = template.some((entry) =>
    /\{\{\s*prompt\s*\}\}/.test(entry),
  );
  const args = substituteCustomArgs(template, values);
  if (harness.extraArgs && harness.extraArgs.length > 0) {
    args.push(...harness.extraArgs);
  }
  if (harness.promptMode === "arg" && !hasPromptToken && values.prompt) {
    args.push(values.prompt);
  }
  return args;
}

export function buildCustomCommand(options: {
  harness: Pick<HarnessConfig, "command" | "displayName" | "id">;
  env: NodeJS.ProcessEnv;
  values: CustomArgsValues;
  resume?: boolean;
}): string[] {
  const base = findCustomCommand(options.harness, options.env);
  const args = buildCustomArgs(options.harness, options.values, {
    resume: options.resume,
  });
  return [...base, ...args];
}

/**
 * Plain text output parser: accumulates stdout lines into a final message.
 */
export class TextStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly lines: string[] = [];

  constructor(sink: StreamSink) {
    this.sink = sink;
  }

  feedLine(line: string): void {
    this.lines.push(line);
    const preview = line.trim().slice(0, 120);
    if (preview) {
      this.sink.markFirstToken?.();
      this.sink.updateActivity(preview);
    }
  }

  finalize(): void {
    const text = this.lines.join("\n").trim();
    if (!text) return;
    this.finalMessage = text;
    this.sink.addEvent("message", "Output", text);
    this.sink.markGenerationEnd?.();
  }
}

/**
 * Generic JSONL parser for custom harnesses with outputMode: "jsonl".
 * Understands common session/text/tool/result/usage/error event shapes.
 */
export class CustomStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly seenToolCalls = new Set<string>();
  private readonly seenToolResults = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  private readonly fallbackTextLines: string[] = [];
  private fallbackTextBytes = 0;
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
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.appendFallbackLine(line);
        return;
      }
      event = parsed as Record<string, unknown>;
    } catch {
      this.appendFallbackLine(line);
      return;
    }
    this.feedEvent(event);
  }

  feedEvent(rawEvent: Record<string, unknown>): void {
    let event = rawEvent;
    if (
      Boolean(event.data) &&
      typeof event.data === "object" &&
      !Array.isArray(event.data)
    ) {
      event = { ...(event.data as Record<string, unknown>), ...event };
    }
    const kindRaw = event.type ?? event.kind ?? event.event ?? event.event_type;
    const kind = typeof kindRaw === "string" ? kindRaw.toLowerCase() : "";

    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    if (event.usage !== undefined || event.tokens !== undefined || event.stats !== undefined) {
      this.ingestUsage(event.usage ?? event.tokens ?? event.stats ?? event);
    }

    if (kind.includes("error")) {
      const detail =
        extractErrorDetail(event.error ?? event.message ?? event.text ?? event) ||
        "Custom harness error.";
      this.setError(detail);
      return;
    }

    const message = event.message;
    if (
      message &&
      typeof message === "object" &&
      !Array.isArray(message) &&
      Array.isArray((message as Record<string, unknown>).content)
    ) {
      const messageRecord = message as Record<string, unknown>;
      if (messageRecord.usage !== undefined) {
        this.ingestUsage(messageRecord.usage);
      }
      const role =
        typeof messageRecord.role === "string" && messageRecord.role.trim()
          ? messageRecord.role.trim().toLowerCase()
          : this.eventRole(event);
      this.handleMessageContent(
        messageRecord.content as unknown[],
        event.delta === true,
        !this.isIgnoredRole(role),
      );
      return;
    }

    if (
      kind.includes("tool_result") ||
      kind.includes("tool-result") ||
      kind.includes("function_response")
    ) {
      this.handleToolResult(event);
      return;
    }

    if (
      kind.includes("tool") ||
      kind.includes("function_call") ||
      kind.includes("function_call")
    ) {
      this.handleToolCall(event);
      return;
    }

    if (kind.includes("think") || kind.includes("reason")) {
      const text = this.extractText(event);
      if (text.trim()) {
        this.sink.markFirstToken?.();
        this.sink.addEvent("thinking", "Thinking", text.trim());
        this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
      }
      return;
    }

    const hasText =
      typeof event.text === "string" ||
      typeof event.content === "string" ||
      Array.isArray(event.content) ||
      typeof event.message === "string" ||
      typeof event.delta === "string";

    if (
      kind.includes("result") ||
      kind.includes("final") ||
      kind.includes("complete") ||
      kind.includes("done")
    ) {
      this.sink.markGenerationEnd?.();
      const explicitError = event.error;
      const hasExplicitError =
        explicitError !== undefined &&
        explicitError !== null &&
        explicitError !== false &&
        !(typeof explicitError === "string" && !explicitError.trim());
      if (hasExplicitError) {
        this.hasTerminalResult = false;
        const detail =
          extractErrorDetail(explicitError) ||
          extractErrorDetail(event.message ?? event.text ?? event) ||
          "Custom harness error.";
        this.setError(detail);
        return;
      }
      const text = this.extractText(event);
      if (text) {
        const combined = this.streamText
          ? `${this.streamText}${text}`
          : text;
        this.streamText = "";
        this.finalMessage = combined.trim();
        this.emitMessage(this.finalMessage);
      } else if (this.streamText.trim()) {
        this.finalMessage = this.streamText.trim();
        this.streamText = "";
        this.emitMessage(this.finalMessage);
      }
      this.hasTerminalResult = true;
      return;
    }

    if (
      kind.includes("message") ||
      kind.includes("assistant") ||
      kind.includes("text") ||
      kind.includes("delta") ||
      kind.includes("output") ||
      hasText
    ) {
      const text = this.extractText(event);
      if (!text) return;
      if (event.delta === true) {
        this.streamText += text;
        this.sink.updateActivity(`Writing: ${this.streamText.trim().slice(0, 120)}`);
        return;
      }
      const combined = this.streamText ? `${this.streamText}${text}` : text;
      this.streamText = "";
      this.finalMessage = combined.trim();
      this.emitMessage(this.finalMessage);
      return;
    }

    if (event.error !== undefined) {
      this.setError(
        extractErrorDetail(event.error) || "Custom harness error.",
      );
      return;
    }

    this.sink.updateActivity(kind ? `Event: ${kind}` : "Custom harness event");
  }

  finalize(): void {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
    if (!this.finalMessage && !this.error && this.fallbackTextLines.length > 0) {
      const fallback = this.fallbackTextLines.join("\n").trim();
      if (fallback) {
        this.finalMessage = fallback;
        this.emitMessage(fallback);
        this.sink.markGenerationEnd?.();
      }
    }
  }

  private appendFallbackLine(line: string): void {
    if (!line.trim()) return;
    let remaining = MAX_FALLBACK_TEXT_BYTES - this.fallbackTextBytes;
    if (remaining <= 0) return;
    if (this.fallbackTextLines.length > 0) {
      remaining -= 1;
      if (remaining <= 0) return;
      this.fallbackTextBytes += 1;
    }
    let text = line;
    if (Buffer.byteLength(text, "utf8") > remaining) {
      text = text.slice(0, remaining);
      while (text.length > 0 && Buffer.byteLength(text, "utf8") > remaining) {
        text = text.slice(0, -1);
      }
    }
    if (!text) return;
    this.fallbackTextLines.push(text);
    this.fallbackTextBytes += Buffer.byteLength(text, "utf8");
  }

  private handleMessageContent(
    content: unknown[],
    delta: boolean,
    allowAssistant = true,
  ): void {
    let pendingText = "";
    const flushText = (): void => {
      if (!pendingText) return;
      const text = pendingText;
      pendingText = "";
      this.emitAssistantText(text, delta);
    };
    for (const partRaw of content) {
      if (typeof partRaw === "string") {
        if (allowAssistant) pendingText += partRaw;
        continue;
      }
      if (!partRaw || typeof partRaw !== "object" || Array.isArray(partRaw)) {
        continue;
      }
      const part = partRaw as Record<string, unknown>;
      const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
      if (type === "thinking" || type === "reasoning") {
        if (!allowAssistant) continue;
        flushText();
        const text = contentToText(
          part.thinking ?? part.text ?? part.content ?? "",
        );
        if (text.trim()) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
        continue;
      }
      if (type === "tool_use" || type === "tool_call") {
        if (!allowAssistant) continue;
        flushText();
        this.handleToolCall({
          id: part.id,
          name: part.name,
          args: part.input ?? part.arguments ?? part.args,
        });
        continue;
      }
      if (type === "tool_result") {
        flushText();
        this.handleToolResult({
          tool_call_id: part.tool_use_id ?? part.tool_call_id ?? part.id,
          content: part.content ?? part.output ?? part.result,
          is_error: part.is_error ?? part.isError,
          error: part.error,
        });
        continue;
      }
      const text =
        typeof part.text === "string"
          ? part.text
          : typeof part.content === "string"
            ? part.content
            : "";
      if (text && allowAssistant) pendingText += text;
    }
    flushText();
  }

  private emitAssistantText(text: string, delta: boolean): void {
    if (!text) return;
    this.sink.markFirstToken?.();
    if (delta) {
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

  private extractSessionId(
    event: Record<string, unknown>,
    kind: string,
  ): string | null {
    const direct = [
      event.session_id,
      event.sessionId,
      event.sessionID,
      event.thread_id,
    ];
    for (const value of direct) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    if (
      (kind.includes("session") ||
        kind.includes("init") ||
        kind === "system" ||
        kind.includes("thread")) &&
      typeof event.id === "string" &&
      event.id.trim()
    ) {
      return event.id.trim();
    }
    return null;
  }

  private eventRole(event: Record<string, unknown>): string {
    const message = event.message;
    if (
      message &&
      typeof message === "object" &&
      !Array.isArray(message)
    ) {
      const role = (message as Record<string, unknown>).role;
      if (typeof role === "string" && role.trim()) {
        return role.trim().toLowerCase();
      }
    }
    if (typeof event.role === "string" && event.role.trim()) {
      return event.role.trim().toLowerCase();
    }
    return "";
  }

  private isIgnoredRole(role: string): boolean {
    return role === "user" || role === "system";
  }

  private extractText(event: Record<string, unknown>): string {
    if (this.isIgnoredRole(this.eventRole(event))) return "";
    const delta = event.delta;
    if (typeof delta === "string" && delta) return delta;
    const raw =
      event.text ??
      event.content ??
      event.message ??
      event.output ??
      event.result;
    if (typeof raw === "string") return raw;
    if (raw !== undefined) return contentToText(raw);
    return "";
  }

  private handleToolCall(event: Record<string, unknown>): void {
    const name =
      (typeof event.tool === "string" && event.tool) ||
      (typeof event.name === "string" && event.name) ||
      (typeof event.tool_name === "string" && event.tool_name) ||
      "tool";
    const id =
      (typeof event.id === "string" && event.id) ||
      (typeof event.call_id === "string" && event.call_id) ||
      (typeof event.callID === "string" && event.callID) ||
      `${name}:${JSON.stringify(event.args ?? event.input ?? event.arguments ?? {})}`;
    if (this.seenToolCalls.has(id)) return;
    this.seenToolCalls.add(id);
    this.toolNames.set(id, name);
    const args =
      event.args ?? event.input ?? event.arguments ?? event.parameters ?? {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args),
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const explicitName =
      (typeof event.tool === "string" && event.tool) ||
      (typeof event.name === "string" && event.name) ||
      (typeof event.tool_name === "string" && event.tool_name) ||
      "";
    const id =
      (typeof event.tool_call_id === "string" && event.tool_call_id) ||
      (typeof event.call_id === "string" && event.call_id) ||
      (typeof event.id === "string" && event.id) ||
      `${explicitName || "tool"}:${JSON.stringify(event.output ?? event.result ?? event.content ?? "")}`;
    const name = explicitName || this.toolNames.get(id) || "tool";
    if (this.seenToolResults.has(id)) return;
    this.seenToolResults.add(id);
    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.status === "error" ||
      event.status === "failed";
    const raw = event.output ?? event.result ?? event.content ?? event.error;
    const text =
      contentToText(raw ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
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
    this.sink.addEvent("error", "Custom harness error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}

export function resolveCustomTemplateValues(options: {
  prompt: string;
  model: string;
  effort: string | null;
  workdir: string;
  sessionId: string | null;
  sandbox: string;
}): CustomArgsValues {
  return {
    prompt: options.prompt,
    model: options.model,
    effort: options.effort,
    workdir: path.resolve(options.workdir),
    session_id: options.sessionId,
    sandbox: options.sandbox,
  };
}
