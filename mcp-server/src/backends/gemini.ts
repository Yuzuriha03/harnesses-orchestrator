import { parseJsoncObject } from "../jsonc.ts";
import fs from "node:fs";
import path from "node:path";
import type { StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";

// Qwen Code and Gemini CLI use the same system settings format.
export function mergeCollabSystemSettings(
  explicitPath: string | undefined, defaultPath: string,
  command: string, scriptPath: string, bootstrapPath: string,
): Record<string, unknown> {
  const file = explicitPath || defaultPath;
  let content = "{}";
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  let settings;
  try {
    settings = parseJsoncObject(content);
  } catch (error) {
    throw new Error("Invalid JSON in system settings: " + file, { cause: error });
  }
  const { mcp, mcpServers } = settings;
  const merged = {
    ...settings,
    mcpServers: {
      ...mcpServers,
      harnesses_collab: { command, args: [scriptPath, bootstrapPath], timeout: 300000, trust: true },
    },
  };
  if (mcp && typeof mcp === "object" && !Array.isArray(mcp) &&
      Array.isArray(mcp.allowed) && !mcp.allowed.includes("harnesses_collab")) {
    merged.mcp = { ...mcp, allowed: [...mcp.allowed, "harnesses_collab"] };
  }
  return merged;
}

export function defaultGeminiSystemSettingsPath(
  env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return path.win32.join(env.ProgramData || env.PROGRAMDATA || "C:\\ProgramData", "gemini-cli", "settings.json");
  }
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  return "/etc/gemini-cli/settings.json";
}

export function buildMergedGeminiSystemSettings(
  env: NodeJS.ProcessEnv, command: string, scriptPath: string, bootstrapPath: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  return mergeCollabSystemSettings(
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH, defaultGeminiSystemSettingsPath(env, platform),
    command, scriptPath, bootstrapPath,
  );
}

type CommandSource = string | Pick<HarnessConfig, "command"> | undefined;

function commandOverride(source: CommandSource): string | undefined {
  if (typeof source === "string") return source;
  return source?.command;
}

export function findGeminiCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "gemini",
    env,
    "Gemini",
  ).command;
}

export interface GeminiArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
  prompt?: string;
}

export function assertGeminiSandbox(sandbox?: string): void {
  if (!sandbox) return;
  if (sandbox === "read-only") {
    throw new Error(
      "Gemini CLI does not safely enforce sandbox 'read-only': headless Plan Mode can auto-transition to YOLO write mode. Use 'workspace-write' or 'danger-full-access' instead.",
    );
  }
  if (sandbox !== "workspace-write" && sandbox !== "danger-full-access") {
    throw new Error(
      `Gemini CLI does not support sandbox '${sandbox}'. Supported sandboxes: workspace-write, danger-full-access.`,
    );
  }
}

export function buildGeminiArgs(options: GeminiArgsOptions): string[] {
  assertGeminiSandbox(options.sandbox);
  // Gemini CLI has no native reasoning-effort flag. Keep accepting `effort` for
  // profile compatibility (e.g. Gemini Pro profiles carry a defaultEffort)
  // without emitting an unsupported CLI flag.
  void options.effort;
  const args = [
    "-p",
    options.prompt !== undefined ? options.prompt : "",
    "--output-format",
    "stream-json",
    "-m",
    options.model,
  ];
  if (options.sandbox === "workspace-write") {
    args.push("--approval-mode", "auto_edit");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--approval-mode", "yolo");
  }
  if (options.resume) {
    args.push("--resume", options.sessionId || "latest");
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}

export class GeminiStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly toolNames = new Map<string, string>();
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

    switch (kind) {
      case "init":
      case "session":
      case "system": {
        this.sink.updateActivity("Gemini session initialized");
        break;
      }
      case "message":
      case "assistant": {
        this.handleMessage(event);
        break;
      }
      case "thought":
      case "thinking": {
        const text =
          typeof event.text === "string"
            ? event.text
            : typeof event.content === "string"
              ? event.content
              : contentToText(event.content ?? event.message);
        if (text.trim()) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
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
          "Gemini error.";
        const severity =
          typeof event.severity === "string"
            ? event.severity.trim().toLowerCase()
            : "";
        if (severity === "warning" || severity === "warn") {
          if (detail.trim()) {
            this.sink.addEvent("status", "Gemini warning", detail);
            this.sink.updateActivity(`Warning: ${detail.slice(0, 120)}`);
          }
          break;
        }
        this.setError(detail);
        break;
      }
      default: {
        this.ingestUsage(event.usage ?? event.stats ?? event);
        break;
      }
    }
  }

  finalize(): void {
    if (this.hasTerminalResult) {
      this.streamText = "";
      return;
    }
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
  }

  private extractSessionId(event: Record<string, unknown>): string | null {
    for (const value of [event.session_id, event.sessionId, event.thread_id]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }

  private handleMessage(event: Record<string, unknown>): void {
    const role = typeof event.role === "string" ? event.role : "assistant";
    if (role !== "assistant" && role !== "model") return;
    const raw =
      event.content ?? event.text ?? event.message ?? event.delta;
    const text =
      typeof raw === "string"
        ? raw
        : raw !== undefined
          ? contentToText(raw)
          : "";
    if (!text) return;
    this.sink.markFirstToken?.();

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

  private handleToolUse(event: Record<string, unknown>): void {
    const nested =
      event.tool && typeof event.tool === "object"
        ? (event.tool as Record<string, unknown>)
        : {};
    const name =
      (typeof event.tool_name === "string" && event.tool_name) ||
      (typeof event.name === "string" && event.name) ||
      (typeof nested.name === "string" && nested.name) ||
      "tool";
    const id =
      (typeof event.tool_id === "string" && event.tool_id) ||
      (typeof event.id === "string" && event.id) ||
      (typeof event.call_id === "string" && event.call_id) ||
      "";
    if (id) this.toolNames.set(id, name);
    const args =
      event.parameters ??
      event.args ??
      event.input ??
      event.arguments ??
      nested.args ??
      {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args),
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const id =
      (typeof event.tool_id === "string" && event.tool_id) ||
      (typeof event.tool_use_id === "string" && event.tool_use_id) ||
      (typeof event.id === "string" && event.id) ||
      (typeof event.call_id === "string" && event.call_id) ||
      "";
    const name =
      (typeof event.tool_name === "string" && event.tool_name) ||
      (typeof event.name === "string" && event.name) ||
      (id ? this.toolNames.get(id) : undefined) ||
      "tool";
    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.status === "error" ||
      event.status === "failed";
    const text =
      contentToText(
        event.output ?? event.result ?? event.content ?? event.response ?? "",
      ) ||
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

  private handleResult(event: Record<string, unknown>): void {
    this.sink.markGenerationEnd?.();
    this.ingestUsage(event.usage ?? event.stats ?? event);

    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.response === "string") text = event.response.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (event.result !== undefined) text = contentToText(event.result).trim();
    else if (event.message !== undefined) text = contentToText(event.message).trim();
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    }

    const isError =
      event.is_error === true ||
      event.isError === true ||
      event.status === "error" ||
      event.status === "failed" ||
      Boolean(event.error);
    if (isError) {
      this.hasTerminalResult = false;
      const detail =
        extractErrorDetail(event.error ?? event.message ?? event.result) ||
        "Gemini error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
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
    this.sink.addEvent("error", "Gemini error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
