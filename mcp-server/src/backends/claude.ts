import type { SandboxMode, StreamSink, TokenUsage } from "../types.ts";
import type { HarnessConfig } from "../user-config.ts";
import { contentToText, extractErrorDetail, formatToolArgs } from "../util.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { resolveExecutableOrThrow } from "./command.ts";

type CommandSource = string | Pick<HarnessConfig, "command"> | undefined;

function commandOverride(source: CommandSource): string | undefined {
  if (typeof source === "string") return source;
  return source?.command;
}

export function findClaudeCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: CommandSource,
): string[] {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "claude",
    env,
    "Claude",
  ).command;
}

export const CLAUDE_READ_ONLY_ALLOWED_TOOLS: readonly string[] = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git status)",
  "Bash(git status *)",
  "Bash(git diff)",
  "Bash(git diff *)",
  "Bash(git log)",
  "Bash(git log *)",
  "Bash(git show)",
  "Bash(git show *)",
  "Bash(git rev-parse *)",
  "Bash(git ls-files)",
  "Bash(git ls-files *)",
  "Bash(git grep *)",
  "Bash(git blame *)",
  "Bash(git describe *)",
  "Bash(git merge-base *)",
  "Bash(git shortlog *)",
  "Bash(git branch)",
  "Bash(git branch --show-current)",
  "Bash(git branch --list*)",
  "Bash(git branch -a*)",
  "Bash(git branch -v*)",
  "Bash(git tag -l*)",
  "Bash(git tag --list*)",
  "Bash(ls)",
  "Bash(ls *)",
  "Bash(pwd)",
  "Bash(wc *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(rg *)",
  "Bash(tree)",
  "Bash(tree *)",
];

export const CLAUDE_FULL_ACCESS_DISABLED_ERROR =
  'Claude full-access mode (--dangerously-skip-permissions) is disabled by default. Enable "Allow full-access mode" under Settings -> CLI Harnesses -> Claude Code only if Claude Code\'s Auto Mode or Bash permission checks block headless execution.';

export function resolveClaudeSandbox(
  sandbox: SandboxMode,
  allowFullAccess: boolean,
): SandboxMode {
  if (sandbox === "read-only") return "read-only";
  if (sandbox === "danger-full-access") {
    if (!allowFullAccess) {
      throw new Error(CLAUDE_FULL_ACCESS_DISABLED_ERROR);
    }
    return "danger-full-access";
  }
  // Respect workspace-write (--permission-mode acceptEdits) even when
  // allowFullAccess is enabled; --dangerously-skip-permissions requires
  // explicit sandbox: "danger-full-access" (Opus L8).
  return "workspace-write";
}

export interface ClaudeArgsOptions {
  model: string;
  effort?: string | null;
  sandbox?: string;
  resume?: boolean;
  sessionId?: string | null;
  collabMcpConfigPath?: string | null;
  collabAllowedTools?: readonly string[];
  extraArgs?: string[];
}

export function appendClaudePermissions(
  args: string[],
  options: Pick<ClaudeArgsOptions, "sandbox" | "collabMcpConfigPath" | "collabAllowedTools">,
): void {
  const { sandbox, collabMcpConfigPath, collabAllowedTools } = options;
  if (collabMcpConfigPath) args.push("--mcp-config", collabMcpConfigPath);
  if (sandbox === "read-only") {
    const allowed = collabAllowedTools?.length
      ? [...CLAUDE_READ_ONLY_ALLOWED_TOOLS, ...collabAllowedTools]
      : CLAUDE_READ_ONLY_ALLOWED_TOOLS;
    args.push("--permission-mode", "plan", "--allowedTools", allowed.join(","));
  } else if (sandbox === "danger-full-access") {
    args.push("--dangerously-skip-permissions");
  } else if (sandbox === "workspace-write") {
    args.push("--permission-mode", "acceptEdits");
    if (collabAllowedTools?.length) args.push("--allowedTools", collabAllowedTools.join(","));
  }
}

export function buildClaudeArgs(options: ClaudeArgsOptions): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    options.model,
  ];
  // Never pass --effort alongside --resume/--continue: Claude Code's
  // per-turn-control injects an empty-content system message when --effort is
  // supplied on resume, which upstream rejects (400/403) and corrupts the session.
  if (options.effort && !options.resume) {
    args.push("--effort", options.effort);
  }
  appendClaudePermissions(args, options);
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

interface ClaudeContentPart {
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

export class ClaudeStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly seenAssistant = new Set<string>();
  private readonly toolNames = new Map<string, string>();
  private readonly messageUsages = new Map<string, TokenUsage>();
  private anonymousUsageSeq = 0;
  private hasFinalResultUsage = false;
  private lastEmittedMessage = "";
  private permissionHintEmitted = false;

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
        const subtype =
          typeof event.subtype === "string" ? event.subtype.toLowerCase() : "";
        if (!subtype || subtype === "init") {
          this.sink.updateActivity("Claude session initialized");
        }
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
          "Claude error.";
        this.setError(detail);
        break;
      }
      default: {
        if (event.content_block && typeof event.content_block === "object") {
          this.handleContentBlock(event.content_block as ClaudeContentPart);
        }
        break;
      }
    }
  }

  finalize(): void {
    // Claude stream-json emits complete assistant messages; nothing to flush.
  }

  private extractSessionId(event: Record<string, unknown>): string | null {
    const candidates = [
      event.session_id,
      event.sessionId,
      (event.message as Record<string, unknown> | undefined)?.session_id,
    ];
    for (const value of candidates) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }

  private handleAssistant(event: Record<string, unknown>): void {
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    const msgId =
      typeof message.id === "string" && message.id.trim()
        ? message.id.trim()
        : null;
    this.ingestMessageUsage(msgId, message.usage ?? event.usage);

    const content = message.content ?? event.content;
    const parts: ClaudeContentPart[] = Array.isArray(content)
      ? (content as ClaudeContentPart[])
      : typeof content === "string"
        ? [{ type: "text", text: content }]
        : [];

    if (parts.length > 0) {
      this.sink.markFirstToken?.();
    }

    const fingerprint = this.fingerprint(message, parts);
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
        const text =
          typeof part.thinking === "string"
            ? part.thinking.trim()
            : typeof part.text === "string"
              ? part.text.trim()
              : "";
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use") {
        this.emitToolUse(part);
      }
    }

    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }

  private handleContentBlock(part: ClaudeContentPart): void {
    if (part.type === "tool_use") {
      this.emitToolUse(part);
    } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      this.finalMessage = part.text.trim();
      this.emitMessage(this.finalMessage);
    } else if (part.type === "tool_result") {
      this.emitToolResult(part);
    }
  }

  private emitToolUse(part: ClaudeContentPart): void {
    this.hasTerminalResult = false;
    this.sink.markGenerationEnd?.();
    const id = typeof part.id === "string" ? part.id : "";
    const name = typeof part.name === "string" && part.name ? part.name : "tool";
    if (id) this.toolNames.set(id, name);
    const input = part.input === undefined ? {} : part.input;
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof input === "string" ? input : formatToolArgs(input),
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleUser(event: Record<string, unknown>): void {
    const messageRaw = event.message;
    const message =
      messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw)
        ? (messageRaw as Record<string, unknown>)
        : event;
    const content = message.content ?? event.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const record = part as ClaudeContentPart;
        if (record.type === "tool_result") {
          this.emitToolResult(record);
        }
      }
    }
  }

  private emitToolResult(part: ClaudeContentPart): void {
    const id = typeof part.tool_use_id === "string" ? part.tool_use_id : "";
    const name =
      (id ? this.toolNames.get(id) : undefined) ||
      (typeof part.name === "string" && part.name) ||
      "tool";
    const isError = part.is_error === true;
    const text =
      contentToText(part.content) ||
      (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text,
    );
    if (isError) {
      this.maybeEmitPermissionHint(text);
    }
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`,
    );
    this.sink.markGenerationStart?.();
  }

  private handleResult(event: Record<string, unknown>): void {
    this.sink.markGenerationEnd?.();
    this.ingestFinalResultUsage(event.usage);
    this.ingestFinalResultUsage(event);

    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (event.result !== undefined) text = contentToText(event.result).trim();
    if (!text && typeof event.text === "string") text = event.text.trim();

    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }

    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError =
      event.is_error === true ||
      /error|fail/i.test(subtype) ||
      (typeof event.status === "string" && /error|fail/i.test(event.status));
    if (isError) {
      this.hasTerminalResult = false;
      const detail =
        extractErrorDetail(event.error ?? event.message ?? event.result) ||
        (text ? `Claude error: ${text}` : "Claude error.");
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }

  private emitMessage(text: string): void {
    if (text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }

  private ingestMessageUsage(messageId: string | null, raw: unknown): void {
    if (this.hasFinalResultUsage) return;
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const key = messageId || `anon-${++this.anonymousUsageSeq}`;
    const prev = this.messageUsages.get(key);
    const merged: TokenUsage = { ...(prev ?? {}) };
    for (const field of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_creation_tokens",
      "reasoning_tokens",
      "total_tokens",
    ] as const) {
      const nextVal = normalized[field];
      if (nextVal !== undefined) {
        const prevVal = merged[field];
        merged[field] =
          prevVal !== undefined ? Math.max(prevVal, nextVal) : nextVal;
      }
    }
    this.messageUsages.set(key, merged);
    const total: TokenUsage = {};
    for (const entry of this.messageUsages.values()) {
      for (const field of [
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_creation_tokens",
        "reasoning_tokens",
        "total_tokens",
      ] as const) {
        const val = entry[field];
        if (val !== undefined) {
          total[field] = (total[field] ?? 0) + val;
        }
      }
    }
    this.usage = total;
    this.sink.setUsage?.(this.usage);
  }

  private ingestFinalResultUsage(raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.hasFinalResultUsage = true;
    this.usage = mergeUsage(null, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }

  private ingestUsage(raw: unknown): void {
    if (this.hasFinalResultUsage) return;
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }

  private maybeEmitPermissionHint(text: string): void {
    if (this.permissionHintEmitted) return;
    if (
      /auto mode is unavailable|safety check does not run for this session|permission(?:\s+mode)?\s+(?:denied|blocked|required)|requested permissions?.*haven't granted|was not run.*permission/i.test(
        text,
      )
    ) {
      this.permissionHintEmitted = true;
      this.sink.addEvent(
        "status",
        "Claude permission tip",
        'Claude Code blocked a tool call in headless mode. If you trust this workspace and want Claude to run Bash/tools automatically, enable "Allow full-access mode (--dangerously-skip-permissions)" under Settings -> CLI Harnesses -> Claude Code.',
      );
    }
  }

  private setError(detail: string): void {
    const normalized = detail.trim();
    if (!normalized) return;
    if (normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Claude error", normalized);
    this.maybeEmitPermissionHint(normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }

  private fingerprint(
    message: Record<string, unknown>,
    parts: ClaudeContentPart[],
  ): string {
    let content = "";
    try {
      content = JSON.stringify(message.content ?? parts);
    } catch {
      content = String(message.content ?? "");
    }
    return `${message.id ?? ""}|${message.stop_reason ?? ""}|${content}`;
  }
}
