import { parseJsoncObject } from "../jsonc.ts";
import type { StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";

export function buildMergedOpencodeConfigContent(
  existingContent: string | undefined, command: string, scriptPath: string, bootstrapPath: string,
): string {
  let config;
  try {
    config = parseJsoncObject(existingContent?.trim() || "{}", { allowTrailingCommas: true });
  } catch (error) {
    throw new Error("Invalid JSON in OPENCODE_CONFIG_CONTENT", { cause: error });
  }
  return JSON.stringify({
    ...config,
    mcp: {
      ...config.mcp,
      harnesses_collab: {
        type: "local", command: [command, scriptPath, bootstrapPath], enabled: true, timeout: 300000,
      },
    },
  });
}

type CommandSource = string | Pick<HarnessConfig, "command"> | undefined;

function commandOverride(source: CommandSource): string | undefined {
  if (typeof source === "string") return source;
  return source?.command;
}

export function findOpencodeCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "opencode",
    env,
    "OpenCode",
  ).command;
}

export const findOpenCodeCommand = findOpencodeCommand;

export interface OpencodeArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

export function assertOpencodeSandbox(sandbox?: string): void {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `OpenCode CLI does not support or enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported because OpenCode cannot enforce read-only or workspace-write sandboxes.`,
  );
}

export function buildOpencodeArgs(options: OpencodeArgsOptions): string[] {
  assertOpencodeSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "OpenCode CLI does not support reasoning_effort/--effort; omit reasoning_effort or configure a model that handles effort internally.",
    );
  }
  const args = ["run", "--format", "json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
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
  return args;
}

export const buildOpenCodeArgs = buildOpencodeArgs;

export class OpenCodeStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly toolNames = new Map<string, string>();
  private readonly seenToolCalls = new Set<string>();
  private readonly seenToolResults = new Set<string>();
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
    const partRaw = event.part;
    const part =
      partRaw && typeof partRaw === "object" && !Array.isArray(partRaw)
        ? (partRaw as Record<string, unknown>)
        : {};
    const kind =
      (typeof event.type === "string" && event.type) ||
      (typeof part.type === "string" && part.type) ||
      "";

    const session = this.extractSessionId(event, part);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }

    const isStepFinish = kind === "step_finish" || kind === "step-finish";
    if (!isStepFinish) {
      this.ingestUsage(event.usage ?? event.tokens);
      this.ingestUsage(part.usage ?? part.tokens);
    }

    if (kind === "text" || kind === "output") {
      this.handleText(event, part);
      return;
    }
    if (kind === "reasoning" || kind === "thinking") {
      const text =
        (typeof part.text === "string" && part.text) ||
        (typeof event.text === "string" && event.text) ||
        "";
      if (text.trim()) {
        this.sink.addEvent("thinking", "Thinking", text.trim());
        this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
      }
      return;
    }
    if (kind === "tool" || kind === "tool_call" || kind === "tool_use") {
      this.hasTerminalResult = false;
      this.handleTool(event, part);
      return;
    }
    if (kind === "tool_result" || kind === "tool-result") {
      this.handleToolResultEvent(event, part);
      return;
    }
    if (kind === "step_finish" || kind === "step-finish") {
      this.ingestStepUsage(
        part.tokens ?? part.usage ?? event.tokens ?? event.usage ?? event,
      );
      this.sink.updateActivity("OpenCode step finished");
      return;
    }
    if (kind === "finish" || kind === "usage") {
      this.ingestUsage(part.tokens ?? part.usage ?? event);
      this.sink.updateActivity("OpenCode step finished");
      return;
    }
    if (kind === "result" || kind === "final") {
      const text = this.extractText(event, part);
      if (text) {
        if (this.streamText) {
          this.finalMessage = `${this.streamText}${text}`.trim();
          this.streamText = "";
        } else {
          this.finalMessage = text;
        }
        this.emitMessage(this.finalMessage);
      } else if (this.streamText.trim()) {
        this.finalMessage = this.streamText.trim();
        this.streamText = "";
        this.emitMessage(this.finalMessage);
      }
      this.ingestUsage(part.tokens ?? event.tokens ?? event);
      if (!this.error) this.hasTerminalResult = true;
      return;
    }
    if (kind === "error" || event.error !== undefined) {
      const detail =
        extractErrorDetail(event.error ?? event.message ?? part.text ?? event) ||
        "OpenCode error.";
      this.setError(detail);
      return;
    }

    // Some OpenCode builds emit a bare text part without a type wrapper.
    if (typeof part.text === "string" && part.text.trim()) {
      this.handleText(event, part);
      return;
    }
    if (event.error) {
      this.setError(
        extractErrorDetail(event.error) || "OpenCode error.",
      );
    }
  }

  finalize(): void {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
    }
  }

  private extractSessionId(
    event: Record<string, unknown>,
    part: Record<string, unknown>,
  ): string | null {
    for (const value of [
      event.sessionID,
      event.sessionId,
      event.session_id,
      part.sessionID,
      part.sessionId,
    ]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }

  private extractText(
    event: Record<string, unknown>,
    part: Record<string, unknown>,
  ): string {
    const raw =
      part.text ??
      event.text ??
      event.content ??
      event.message ??
      event.delta;
    if (typeof raw === "string") return raw;
    if (raw !== undefined) return contentToText(raw);
    return "";
  }

  private handleText(
    event: Record<string, unknown>,
    part: Record<string, unknown>,
  ): void {
    const text = this.extractText(event, part);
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
  }

  private handleTool(
    event: Record<string, unknown>,
    part: Record<string, unknown>,
  ): void {
    const stateRaw = part.state ?? event.state;
    const state =
      stateRaw && typeof stateRaw === "object" && !Array.isArray(stateRaw)
        ? (stateRaw as Record<string, unknown>)
        : {};
    const name =
      (typeof part.tool === "string" && part.tool) ||
      (typeof part.name === "string" && part.name) ||
      (typeof event.tool === "string" && event.tool) ||
      (typeof event.name === "string" && event.name) ||
      "tool";
    const id =
      (typeof part.callID === "string" && part.callID) ||
      (typeof part.callId === "string" && part.callId) ||
      (typeof part.id === "string" && part.id) ||
      (typeof event.callID === "string" && event.callID) ||
      (typeof event.id === "string" && event.id) ||
      "";
    if (id) this.toolNames.set(id, name);
    const status =
      typeof state.status === "string"
        ? state.status
        : typeof event.status === "string"
          ? event.status
          : "running";
    const key = id || `${name}:${JSON.stringify(state.input ?? part.input ?? {})}`;
    if (status === "completed" || status === "error" || status === "failed") {
      this.emitToolResult(
        key,
        name,
        status !== "completed",
        state.output ?? state.error ?? part.output ?? part.result ?? event.output,
      );
      return;
    }
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const input = state.input ?? part.input ?? event.args ?? event.input ?? {};
    const stateTitle = typeof state.title === "string" ? state.title.trim() : "";
    let formattedInput: string;
    if (typeof input === "string") {
      formattedInput = input;
    } else if (
      stateTitle &&
      input &&
      typeof input === "object" &&
      !Array.isArray(input)
    ) {
      const rec = input as Record<string, unknown>;
      const hasSummary =
        (typeof rec.toolSummary === "string" && rec.toolSummary.trim()) ||
        (typeof rec.description === "string" && rec.description.trim()) ||
        (typeof rec.summary === "string" && rec.summary.trim()) ||
        (typeof rec.title === "string" && rec.title.trim());
      formattedInput = hasSummary
        ? formatToolArgs(rec)
        : formatToolArgs({ title: stateTitle, ...rec });
    } else {
      formattedInput = formatToolArgs(input);
    }
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      formattedInput,
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolResultEvent(
    event: Record<string, unknown>,
    part: Record<string, unknown>,
  ): void {
    const name =
      (typeof part.tool === "string" && part.tool) ||
      (typeof part.name === "string" && part.name) ||
      (typeof event.tool === "string" && event.tool) ||
      (typeof event.name === "string" && event.name) ||
      "tool";
    const id =
      (typeof part.callID === "string" && part.callID) ||
      (typeof event.callID === "string" && event.callID) ||
      (typeof event.id === "string" && event.id) ||
      `${name}:${part.output ?? event.output ?? ""}`;
    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.status === "error" ||
      event.status === "failed";
    this.emitToolResult(
      id,
      name,
      isError,
      part.output ?? event.output ?? event.result ?? event.content,
    );
  }

  private emitToolResult(
    key: string,
    name: string,
    isError: boolean,
    rawOutput: unknown,
  ): void {
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    const text =
      contentToText(rawOutput ?? "") ||
      (isError ? "Tool returned an error." : "Tool completed.");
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

  private ingestStepUsage(raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const summed: TokenUsage = { ...(this.usage ?? {}) };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_creation_tokens",
      "reasoning_tokens",
      "total_tokens",
    ] as const) {
      const value = normalized[key];
      if (value !== undefined) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }
    this.usage = summed;
    if (this.usage) this.sink.setUsage?.(this.usage);
  }

  private setError(detail: string): void {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "OpenCode error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}

export const OpencodeStreamParser = OpenCodeStreamParser;
