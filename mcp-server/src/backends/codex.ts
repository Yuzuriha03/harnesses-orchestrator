import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import type { StreamSink } from "../types.ts";
import { isFile } from "../discovery.ts";
import { resolveWindowsShim } from "../process-utils.ts";
import { resolveExecutable } from "./command.ts";
import type { TokenUsage } from "../types.ts";
import { mergeUsage, normalizeUsage } from "../usage.ts";
import { contentToText, extractErrorDetail, formatJsonText } from "../util.ts";

export function findCodexExeInInstallLocations(
  installLocations: readonly string[],
): string | null {
  for (const raw of installLocations) {
    const dir = raw.trim();
    if (!dir) continue;
    for (const candidate of [
      path.join(dir, "app", "resources", "codex.exe"),
      path.join(dir, "codex.exe"),
    ]) {
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

const APPX_CODEX_DISCOVERY_PS = [
  "$pkgs = Get-AppxPackage | Where-Object Name -like 'OpenAI.Codex*';",
  "$pkgs | Sort-Object @{Expression={$_.Name -eq 'OpenAI.Codex'}; Descending=$true},",
  "@{Expression={$_.Version}; Descending=$true} |",
  "ForEach-Object { $_.InstallLocation }",
].join(" ");

export function findCodexExe(
  env: NodeJS.ProcessEnv = process.env,
  commandOverride?: string,
): string {
  const override = commandOverride?.trim();
  if (override) {
    const resolved = resolveExecutable(override, "codex", env);
    if (resolved) return resolved.resolvedPath;
    throw new Error(
      `Could not locate Codex CLI: configured command '${override}' was not found.`,
    );
  }
  const envPath = env.CODEX_CLI_PATH?.trim();
  if (envPath && isFile(envPath)) return envPath;

  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const candidateNames =
    process.platform === "win32"
      ? ["codex.exe", "codex.cmd", "codex.bat", "codex"]
      : ["codex"];
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const name of candidateNames) {
      const found = path.join(dir, name);
      if (isFile(found)) return found;
    }
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  const configToml = path.join(home, ".codex", "config.toml");
  if (isFile(configToml)) {
    try {
      const text = fs.readFileSync(configToml, "utf8");
      const pattern = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/g;
      for (const match of text.matchAll(pattern)) {
        const candidate = match[1];
        if (candidate && isFile(candidate)) return candidate;
      }
    } catch {
      // ignore unreadable config
    }
  }

  if (process.platform === "win32") {
    try {
      const ps = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-Command", APPX_CODEX_DISCOVERY_PS],
        {
          encoding: "utf8",
          timeout: 10000,
          windowsHide: true,
        },
      );
      const installLocations = (ps.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const candidate = findCodexExeInInstallLocations(installLocations);
      if (candidate) return candidate;
    } catch {
      // ignore powershell discovery failure
    }
  }

  throw new Error(
    "Could not locate Codex CLI. Set CODEX_CLI_PATH or add codex to PATH.",
  );
}

/**
 * Resolve the Codex CLI into a spawnable argv, preferring `node <entry.js>`
 * over npm's Windows .cmd/.bat shims whenever possible.
 */
export function findCodexCommand(
  env: NodeJS.ProcessEnv = process.env,
  commandOverride?: string,
): string[] {
  const exe = findCodexExe(env, commandOverride);
  const resolved = resolveWindowsShim(exe, [], env);
  return resolved ?? [exe];
}

export function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function buildCodexCollabArgs(nodeExe: string, collabMcpScript: string, bootstrapPath: string): string[] {
  return [
    "-c", `mcp_servers.harnesses_collab.command=${tomlString(nodeExe)}`,
    "-c", `mcp_servers.harnesses_collab.args=[${tomlString(collabMcpScript)}, ${tomlString(bootstrapPath)}]`,
    "-c", "mcp_servers.harnesses_collab.tool_timeout_sec=300",
  ];
}

export interface CodexExecArgsOptions {
  model: string;
  sandbox: string;
  effort: string | null;
  workdir?: string | null;
  worktree?: boolean;
  skipGitRepoCheck?: boolean;
  outFile: string;
  collabArgs?: string[];
  extraArgs?: string[];
}

export function buildCodexExecArgs(options: CodexExecArgsOptions): string[] {
  const args = [
    "exec",
    "-m",
    options.model,
    "-s",
    options.sandbox,
    "--color",
    "never",
  ];
  if (options.effort) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  if (options.workdir) {
    args.push("-C", options.workdir);
  }
  if (options.worktree) {
    args.push("--worktree");
  }
  if (options.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  args.push("--json", "-o", options.outFile, "-");
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.splice(args.length - 1, 0, ...options.extraArgs);
  }
  if (options.collabArgs) args.splice(-1, 0, ...options.collabArgs);
  return args;
}

export interface CodexResumeArgsOptions {
  model: string;
  effort: string | null;
  sandbox?: string;
  sessionId?: string | null;
  skipGitRepoCheck?: boolean;
  outFile: string;
  collabArgs?: string[];
  extraArgs?: string[];
}

export function buildCodexResumeArgs(
  options: CodexResumeArgsOptions,
): string[] {
  const args = ["exec", "resume", "-m", options.model];
  if (options.sandbox) {
    args.push("-c", `sandbox_mode="${options.sandbox}"`);
  }
  if (options.effort) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  if (options.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  if (options.sessionId) {
    args.push(options.sessionId);
  } else {
    args.push("--last");
  }
  args.push("--json", "-o", options.outFile, "-");
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.splice(args.length - 1, 0, ...options.extraArgs);
  }
  if (options.collabArgs) args.splice(-1, 0, ...options.collabArgs);
  return args;
}

function extractItemText(item: Record<string, unknown>): string {
  for (const key of ["text", "summary", "content", "message", "output"]) {
    if (item[key] === undefined) continue;
    const text = contentToText(item[key]);
    if (text.trim()) return text.trim();
  }
  return "";
}

function formatChanges(changes: unknown): string {
  if (Array.isArray(changes)) {
    const lines = changes.map((change) => {
      if (typeof change === "string") return change;
      if (change && typeof change === "object") {
        const record = change as Record<string, unknown>;
        const kind = typeof record.kind === "string" ? record.kind : "change";
        const filePath =
          typeof record.path === "string"
            ? record.path
            : typeof record.file === "string"
              ? record.file
              : "";
        return filePath ? `${kind}: ${filePath}` : formatJsonText(record);
      }
      return String(change);
    });
    return lines.join("\n");
  }
  return formatJsonText(changes);
}

/**
 * Incremental parser for Codex CLI `exec --json` JSONL output.
 */
export class CodexStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly seenToolCallKeys = new Set<string>();
  private errorRecoverable = false;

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
    switch (kind) {
      case "thread.started": {
        const threadId =
          typeof event.thread_id === "string"
            ? event.thread_id.trim()
            : typeof event.threadId === "string"
              ? event.threadId.trim()
              : "";
        if (threadId) {
          this.sessionId = threadId;
          this.sink.setSessionId(threadId);
          this.sink.updateActivity(`Thread ${threadId}`);
        }
        break;
      }
      case "turn.started": {
        this.hasTerminalResult = false;
        this.sink.updateActivity("Codex turn started");
        break;
      }
      case "turn.completed": {
        this.sink.markGenerationEnd?.();
        // A cleanly completed turn supersedes transient retry errors from earlier attempts.
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
        this.ingestUsage(event.usage ?? event);
        this.sink.updateActivity("Codex turn completed");
        break;
      }
      case "item.started": {
        this.hasTerminalResult = false;
        const item = this.asItem(event.item);
        const itemType = typeof item?.type === "string" ? item.type : "";
        if (itemType === "reasoning" || itemType === "agent_message" || !itemType) {
          this.sink.markFirstToken?.();
        } else {
          this.sink.markGenerationEnd?.();
        }
        if (item) this.handleItemStarted(item);
        break;
      }
      case "item.updated": {
        const item = this.asItem(event.item);
        if (item) this.handleItemUpdated(item);
        break;
      }
      case "item.completed": {
        const item = this.asItem(event.item);
        const itemType = typeof item?.type === "string" ? item.type : "";
        if (itemType === "reasoning" || itemType === "agent_message") {
          this.sink.markGenerationEnd?.();
        }
        if (item) this.handleItemCompleted(item);
        break;
      }
      case "turn.failed": {
        this.hasTerminalResult = false;
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Codex turn failed.";
        this.setError(detail, true, false);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.error ?? event.message ?? event) ||
          "Codex error.";
        // Codex emits these for transient retry warnings; a later successful
        // turn.completed / clean exit supersedes them.
        this.setError(detail, true, true);
        break;
      }
      default:
        break;
    }
  }

  finalize(): void {
    // Codex emits final agent messages through item.completed events.
  }

  private ingestUsage(raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }

  private asItem(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  }

  private itemKey(item: Record<string, unknown>): string {
    const id = typeof item.id === "string" ? item.id : "";
    const type = typeof item.type === "string" ? item.type : "";
    return id ? `${type}:${id}` : "";
  }

  private handleItemStarted(item: Record<string, unknown>): void {
    const type = typeof item.type === "string" ? item.type : "";

    if (type === "command_execution") {
      const command =
        typeof item.command === "string"
          ? item.command
          : formatJsonText(item.command ?? "");
      const key = this.itemKey(item);
      if (!key || !this.seenToolCallKeys.has(key)) {
        if (key) this.seenToolCallKeys.add(key);
        this.sink.addEvent(
          "tool_call",
          "Command",
          command || formatJsonText(item),
        );
      }
      this.sink.updateActivity(`Running: ${command.slice(0, 120)}`);
      return;
    }

    if (type === "mcp_tool_call") {
      const server = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const label = server ? `MCP ${server}.${tool}` : `MCP ${tool}`;
      const key = this.itemKey(item);
      if (!key || !this.seenToolCallKeys.has(key)) {
        if (key) this.seenToolCallKeys.add(key);
        this.sink.addEvent(
          "tool_call",
          label,
          formatJsonText(item.arguments ?? item.args ?? {}),
        );
      }
      this.sink.updateActivity(`Calling ${label}`);
      return;
    }

    if (type === "reasoning") {
      this.sink.updateActivity("Reasoning...");
      return;
    }

    if (type === "file_change") {
      this.sink.updateActivity("Applying file changes...");
      return;
    }

    if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) this.sink.updateActivity(`Writing: ${text.slice(0, 120)}`);
    }
  }

  private handleItemUpdated(item: Record<string, unknown>): void {
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "command_execution") {
      const command = typeof item.command === "string" ? item.command : "";
      if (command) this.sink.updateActivity(`Running: ${command.slice(0, 120)}`);
    } else if (type === "reasoning") {
      this.sink.updateActivity("Reasoning...");
    } else if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) this.sink.updateActivity(`Writing: ${text.slice(0, 120)}`);
    }
  }

  private handleItemCompleted(item: Record<string, unknown>): void {
    const type = typeof item.type === "string" ? item.type : "";

    if (type === "reasoning") {
      const text = extractItemText(item);
      if (text) {
        this.sink.addEvent("thinking", "Reasoning", text);
        this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
      }
      return;
    }

    if (type === "command_execution") {
      const command = typeof item.command === "string" ? item.command : "";
      const output = contentToText(
        item.aggregated_output ?? item.output ?? item.content ?? "",
      );
      const exitCode = item.exit_code ?? item.exitCode;
      const exitSuffix =
        typeof exitCode === "number" ? ` (exit ${exitCode})` : "";
      const sections: string[] = [];
      if (command) sections.push(`$ ${command}`);
      if (output.trim()) sections.push(output.trim());
      const text = sections.join("\n") || command || formatJsonText(item);
      this.sink.addEvent(
        "tool_result",
        `Command result${exitSuffix}`,
        text,
      );
      this.sink.updateActivity(`Command finished${exitSuffix}`);
      return;
    }

    if (type === "file_change") {
      const changes = item.changes ?? item.files ?? item;
      const text = formatChanges(changes);
      const entries = Array.isArray(changes) ? changes : [changes];
      let emittedStructuredCall = false;
      for (const entry of entries) {
        let filePath = "";
        let kind = "";
        if (typeof entry === "string") {
          filePath = entry;
        } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const record = entry as Record<string, unknown>;
          filePath =
            (typeof record.path === "string" && record.path) ||
            (typeof record.file === "string" && record.file) ||
            (typeof record.file_path === "string" && record.file_path) ||
            "";
          kind = typeof record.kind === "string" ? record.kind : "";
        }
        if (!filePath) continue;
        const payload: Record<string, unknown> = {
          path: filePath,
          file_path: filePath,
        };
        if (kind) payload.kind = kind;
        this.sink.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          formatJsonText(payload),
        );
        emittedStructuredCall = true;
      }
      if (!emittedStructuredCall) {
        this.sink.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          formatJsonText({ changes }),
        );
      }
      this.sink.addEvent("tool_result", "File changes", text);
      this.sink.updateActivity("File changes applied");
      return;
    }

    if (type === "mcp_tool_call") {
      const server = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const label = server ? `MCP ${server}.${tool}` : `MCP ${tool}`;
      const result = item.result ?? item.error ?? item.output ?? item;
      const text = formatJsonText(result);
      this.sink.addEvent("tool_result", `${label} result`, text);
      this.sink.updateActivity(`${label} finished`);
      return;
    }

    if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) {
        this.finalMessage = text;
        this.sink.addEvent("message", "Agent message", text);
        this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
      }
      return;
    }

    if (type === "error") {
      const detail =
        extractItemText(item) || formatJsonText(item) || "Codex item error.";
      this.setError(detail, true, false);
    }
  }

  clearError(): void {
    this.error = "";
    this.errorRecoverable = false;
  }

  hasRecoverableError(): boolean {
    return Boolean(this.error) && this.errorRecoverable;
  }

  private setError(detail: string, emit: boolean, recoverable: boolean): void {
    const normalized = detail.trim();
    if (!normalized) return;
    const changed = normalized !== this.error;
    this.error = normalized;
    this.errorRecoverable = recoverable;
    if (emit && changed) {
      this.sink.addEvent("error", "Codex error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }
}
