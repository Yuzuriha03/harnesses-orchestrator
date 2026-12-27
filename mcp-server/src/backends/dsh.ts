import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { StreamSink, TokenUsage } from "../types.ts";
import { isFile } from "../discovery.ts";
import { extractErrorDetail, formatJsonText, formatToolArgs } from "../util.ts";
import { normalizeUsage } from "../usage.ts";
import { findExecutablePath } from "./command.ts";
import type { ResolvedCommand } from "./command.ts";

const DSH_CLI_RELATIVE = path.join(
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-desktop-host",
  "lib",
  "cli.js",
);

const DSH_ELECTRON_ENV: Record<string, string> = {
  ELECTRON_RUN_AS_NODE: "1",
};

const DSH_APP_BASENAME = /^DeepSeek Harness(?:\.exe)?$/i;

function homeDirFromEnv(env: NodeJS.ProcessEnv): string {
  return (
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    (env.HOMEDRIVE && env.HOMEPATH
      ? path.join(env.HOMEDRIVE, env.HOMEPATH)
      : "") ||
    os.homedir()
  );
}

function asarPathForInstallDir(installDir: string): string {
  if (process.platform === "darwin") {
    if (path.extname(installDir).toLowerCase() === ".app") {
      return path.join(installDir, "Contents", "Resources", "app.asar");
    }
    const macOsDir = path.dirname(installDir);
    if (
      path.basename(macOsDir).toLowerCase() === "macos" &&
      path.basename(path.dirname(macOsDir)).toLowerCase() === "contents"
    ) {
      return path.join(
        path.dirname(macOsDir),
        "Resources",
        "app.asar",
      );
    }
  }
  return path.join(installDir, "resources", "app.asar");
}

function exePathForInstallDir(installDir: string): string {
  if (process.platform === "darwin") {
    if (path.extname(installDir).toLowerCase() === ".app") {
      return path.join(
        installDir,
        "Contents",
        "MacOS",
        "DeepSeek Harness",
      );
    }
    if (
      path.basename(path.dirname(installDir)).toLowerCase() === "macos" &&
      path.basename(path.dirname(path.dirname(installDir))).toLowerCase() ===
        "contents"
    ) {
      return installDir;
    }
  }
  if (process.platform === "win32") {
    return path.join(installDir, "DeepSeek Harness.exe");
  }
  return path.join(installDir, "DeepSeek Harness");
}

function electronCommandForLayout(
  exePath: string,
  asarPath: string,
): ResolvedCommand | null {
  if (!isFile(exePath) || !isFile(asarPath)) return null;
  const cliJs = path.join(asarPath, DSH_CLI_RELATIVE);
  return {
    command: [exePath, "--expose-internals", cliJs],
    resolvedPath: exePath,
    env: { ...DSH_ELECTRON_ENV },
  };
}

function resolveInstallDir(installDir: string): ResolvedCommand | null {
  return electronCommandForLayout(
    exePathForInstallDir(installDir),
    asarPathForInstallDir(installDir),
  );
}

function ascendForInstallDir(startDir: string): ResolvedCommand | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const resolved = resolveInstallDir(current);
    if (resolved) return resolved;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function resolveDshCandidate(
  foundPath: string,
  env: NodeJS.ProcessEnv,
): ResolvedCommand {
  void env;
  const normalized = path.resolve(foundPath);

  if (/\.(cmd|bat)$/i.test(normalized)) {
    // Unwrap the bundled shim to the Electron app without ever invoking cmd.exe.
    const resolved = ascendForInstallDir(path.dirname(normalized));
    if (resolved) return resolved;
    throw new Error(
      `Could not unwrap DeepSeek Harness command shim '${foundPath}': expected a bundled 'DeepSeek Harness.exe' with 'resources/app.asar' in a parent directory. Refusing to invoke cmd.exe.`,
    );
  }

  const baseName = path.basename(normalized);
  if (DSH_APP_BASENAME.test(baseName)) {
    let asarPath: string;
    if (
      process.platform === "darwin" &&
      path.basename(path.dirname(normalized)).toLowerCase() === "macos" &&
      path.basename(path.dirname(path.dirname(normalized))).toLowerCase() ===
        "contents"
    ) {
      asarPath = path.join(
        path.dirname(path.dirname(normalized)),
        "Resources",
        "app.asar",
      );
    } else {
      asarPath = path.join(
        path.dirname(normalized),
        "resources",
        "app.asar",
      );
    }
    const resolved = electronCommandForLayout(normalized, asarPath);
    if (resolved) return resolved;
    throw new Error(
      `Could not locate DeepSeek Harness app.asar next to '${foundPath}' (expected '${asarPath}' or macOS Contents/Resources/app.asar).`,
    );
  }

  if (/\.(?:c|m)?js$/i.test(normalized)) {
    // A bare CLI entrypoint: derive the bundled Electron binary when possible.
    const segments = normalized.split(path.sep);
    const asarIndex = segments.findIndex((segment) =>
      segment.toLowerCase().endsWith("app.asar"),
    );
    if (asarIndex > 0) {
      const asarPath = segments.slice(0, asarIndex + 1).join(path.sep);
      const exePath = path.join(
        path.dirname(asarPath),
        "..",
        ...(process.platform === "darwin"
          ? ["MacOS", "DeepSeek Harness"]
          : process.platform === "win32"
            ? ["DeepSeek Harness.exe"]
            : ["DeepSeek Harness"]),
      );
      const resolved = electronCommandForLayout(path.normalize(exePath), asarPath);
      if (resolved) return resolved;
    }
    // Standalone JS entrypoint (not inside app.asar): run it with Node so it
    // works on Windows as well as POSIX.
    return {
      command: [process.execPath, normalized],
      resolvedPath: normalized,
    };
  }

  return { command: [normalized], resolvedPath: normalized };
}

function findDshOnPath(env: NodeJS.ProcessEnv): string | null {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const candidateNames =
    process.platform === "win32"
      ? ["dsh.cmd", "dsh.exe", "dsh.bat", "dsh"]
      : ["dsh"];
  for (const dir of dirs) {
    for (const name of candidateNames) {
      const candidate = path.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

function defaultInstallDirs(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === "win32") {
    const dirs: string[] = [];
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      dirs.push(path.join(localAppData, "Programs", "DeepSeek Harness"));
    }
    const programFiles =
      env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || "";
    if (programFiles) {
      dirs.push(path.join(programFiles, "DeepSeek Harness"));
    }
    return dirs;
  }
  if (process.platform === "darwin") {
    const dirs = ["/Applications/DeepSeek Harness.app"];
    const home = homeDirFromEnv(env);
    if (home) {
      dirs.push(path.join(home, "Applications", "DeepSeek Harness.app"));
    }
    return dirs;
  }
  const dirs = ["/opt/DeepSeek Harness"];
  const home = homeDirFromEnv(env);
  if (home) {
    dirs.push(path.join(home, ".local", "share", "DeepSeek Harness"));
  }
  return dirs;
}

type DshCommandSource = string | { command?: string } | undefined;

export function findDshCommand(
  env: NodeJS.ProcessEnv = process.env,
  source?: DshCommandSource,
): ResolvedCommand {
  const commandOverride =
    typeof source === "string" ? source : source?.command;
  const override = commandOverride?.trim();
  if (override) {
    const found = findExecutablePath(override, env);
    if (!found) {
      throw new Error(
        `Could not locate DeepSeek Harness CLI: configured command '${override}' was not found.`,
      );
    }
    return resolveDshCandidate(found, env);
  }

  const envCliPath = env.DSH_CLI_PATH?.trim();
  if (envCliPath) {
    const found = findExecutablePath(envCliPath, env);
    if (!found) {
      throw new Error(
        `Could not locate DeepSeek Harness CLI: DSH_CLI_PATH '${envCliPath}' was not found.`,
      );
    }
    return resolveDshCandidate(found, env);
  }

  const onPath = findDshOnPath(env);
  if (onPath) return resolveDshCandidate(onPath, env);

  for (const installDir of defaultInstallDirs(env)) {
    const resolved = resolveInstallDir(installDir);
    if (resolved) return resolved;
  }

  throw new Error(
    "Could not locate DeepSeek Harness CLI (dsh). Install DeepSeek Harness, add 'dsh' to PATH, set DSH_CLI_PATH, or configure a command override for the harness.",
  );
}

export interface DshModelSpec {
  provider: string;
  model: string;
}

export function parseDshModelSpec(
  rawModel: string | null | undefined,
): DshModelSpec | null {
  const raw = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!raw || raw.toLowerCase() === "default") return null;
  const slash = raw.indexOf("/");
  if (slash > 0) {
    const provider = raw.slice(0, slash).trim();
    const model = raw.slice(slash + 1).trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return { provider: "deepseek-official", model: raw };
}

function leadingIndent(line: string): number {
  let count = 0;
  while (count < line.length && (line[count] === " " || line[count] === "\t")) {
    count += 1;
  }
  return count;
}

const EXECUTABLE_YAML_TAG_RE =
  /(?:(?:!!|!<tag:yaml\.org,2002:|tag:yaml\.org,2002:)\s*(?:js|python|ruby|perl|php|exec)(?:\/|>|\b))/i;

function extractLlmPiAiBlock(text: string): string | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (
      /^- id:\s*(?:llm-pi-ai|"llm-pi-ai"|'llm-pi-ai')\s*(?:#.*)?$/.test(
        lines[i] ?? "",
      )
    ) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;

  const block: string[] = [];
  let skipIndent: number | null = null;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (i > start && /^- /.test(line)) break;
    if (skipIndent !== null) {
      if (line.trim() === "" || leadingIndent(line) > skipIndent) {
        continue;
      }
      skipIndent = null;
    }
    // Never copy shorthand (!!js/..., !!python/..., !!exec) or expanded
    // (!<tag:yaml.org,2002:js/...>) executable YAML tags from the desktop profile.
    if (EXECUTABLE_YAML_TAG_RE.test(line)) {
      skipIndent = leadingIndent(line);
      continue;
    }
    block.push(line);
  }
  while (block.length > 0 && !(block[block.length - 1] ?? "").trim()) {
    block.pop();
  }
  return block.length > 0 ? block.join("\n") : null;
}

export interface DshOverlayOptions {
  collabMcp?: { command: string; args: string[] } | null;
  model?: string;
  effort?: string | null;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  dshHome?: string;
  inheritLocalCredentials?: boolean;
  inheritDesktopProviders?: boolean;
}

export function buildDshOverlayYaml(
  options: DshOverlayOptions = {},
): string {
  const env = options.env ?? process.env;
  const entries: string[] = [];

  if (
    options.inheritLocalCredentials === true ||
    env.DSH_HEADLESS_LOCAL_CREDENTIALS === "1"
  ) {
    entries.push("- id: credentials\n  disabled: false");
  }

  if (
    options.inheritDesktopProviders === true ||
    env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS === "1" ||
    env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS?.toLowerCase() === "true"
  ) {
    const home = options.homeDir?.trim() || homeDirFromEnv(env);
    const rawDshHome =
      options.dshHome?.trim() ||
      env.DSH_HOME?.trim() ||
      path.join(home, ".dsh");
    const dshHome =
      rawDshHome === "~"
        ? home
        : rawDshHome.startsWith("~/") || rawDshHome.startsWith("~\\")
          ? path.join(home, rawDshHome.slice(2))
          : rawDshHome;
    const desktopPatch = path.join(
      dshHome,
      "profiles",
      "desktop",
      "cordis.patch.yml",
    );
    if (isFile(desktopPatch)) {
      try {
        const text = fs.readFileSync(desktopPatch, "utf8");
        const block = extractLlmPiAiBlock(text);
        if (block) entries.push(block);
      } catch {
        // Ignore unreadable desktop profiles; never log provider config.
      }
    }
  }

  const spec = parseDshModelSpec(options.model);
  if (spec) {
    const lines = [
      "- id: agent-default-model",
      "  config:",
      `    provider: ${JSON.stringify(spec.provider)}`,
      `    model: ${JSON.stringify(spec.model)}`,
    ];
    const effort =
      typeof options.effort === "string" ? options.effort.trim() : "";
    if (effort) {
      lines.push(`    reasoningEffort: ${JSON.stringify(effort)}`);
    }
    entries.push(lines.join("\n"));
  }

  if (options.collabMcp) {
    const { command, args } = options.collabMcp;
    entries.push([
      "- insert:",
      "    - id: harnesses-collab-mcp",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        serverName: harnesses_collab",
      "        transport: stdio",
      "        command: " + JSON.stringify(command),
      args.length ? "        args:" : "        args: []",
      ...args.map(arg => "          - " + JSON.stringify(arg)),
      "        failOnStartupError: true",
      "        toolLoading: eager",
      "        toolCallTimeoutMs: 300000",
    ].join("\n"));
  }

  if (entries.length === 0) return "[]\n";
  return `${entries.join("\n")}\n`;
}

export interface DshArgsOptions {
  patchFile: string;
  sandbox?: string;
  addDirs?: string[];
  resume?: boolean;
  sessionId?: string | null;
  extraArgs?: string[];
}

const DSH_SANDBOX_MODES = [
  "read-only",
  "workspace-write",
  "danger-full-access",
] as const;

export const DSH_RESUME_SESSION_REQUIRED_ERROR =
  "DeepSeek Harness (dsh) resume requires an explicit non-empty session_id; 'dsh --profile headless' does not support --continue/--last.";

export function assertDshSandbox(sandbox: string): void {
  if (
    !(DSH_SANDBOX_MODES as readonly string[]).includes(sandbox)
  ) {
    throw new Error(
      `DeepSeek Harness (dsh) does not support sandbox '${sandbox}'. Supported sandboxes: ${DSH_SANDBOX_MODES.join(", ")}.`,
    );
  }
}

export function buildDshArgs(options: DshArgsOptions): string[] {
  const sandbox = options.sandbox ?? "danger-full-access";
  assertDshSandbox(sandbox);

  const sessionId =
    typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  if (options.resume && !sessionId) {
    throw new Error(DSH_RESUME_SESSION_REQUIRED_ERROR);
  }

  const args = [
    "--profile",
    "headless",
    "--patch",
    options.patchFile,
    "--json",
    "--permission-mode",
    sandbox,
    "--approval-policy",
    "never",
  ];

  for (const addDir of options.addDirs ?? []) {
    if (typeof addDir === "string" && addDir.trim()) {
      args.push("--add-dir", addDir);
    }
  }

  if (options.resume) {
    args.push("--session-id", sessionId);
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  args.push("-");
  return args;
}

export function resolveDshWorktreeAddDir(
  worktreeCwd: string,
): string | null {
  try {
    const result = spawnSync(
      "git",
      ["-C", worktreeCwd, "rev-parse", "--git-common-dir"],
      {
        encoding: "utf8",
        timeout: 10000,
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) return null;
    const raw = (result.stdout || "").trim();
    if (!raw) return null;
    const resolved = path.resolve(worktreeCwd, raw);
    return resolved || null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function dshReasonErrorDetail(reason: unknown, fallback: string): string {
  const record = asRecord(reason);
  if (record) {
    if (
      record.error !== undefined &&
      record.error !== null &&
      record.error !== false
    ) {
      const detail = extractErrorDetail(record.error).trim();
      if (detail) return detail;
    }
    const code =
      typeof record.code === "string"
        ? record.code.trim()
        : typeof record.code === "number"
          ? String(record.code)
          : "";
    const message =
      typeof record.message === "string" ? record.message.trim() : "";
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    if (code) return code;
    const detail = extractErrorDetail(record).trim();
    if (detail && detail !== "{}" && detail !== "null") return detail;
    if (typeof record.kind === "string" && record.kind && record.kind !== "completed") {
      return `${fallback} (${record.kind})`;
    }
    return fallback;
  }
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return fallback;
}

export class DshStreamParser {
  sessionId: string | null = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage: TokenUsage | null = null;

  private readonly sink: StreamSink;
  private readonly toolNames = new Map<string, string>();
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
    switch (kind) {
      case "session": {
        const sessionId =
          (typeof event.sessionId === "string" && event.sessionId.trim()) ||
          (typeof event.session_id === "string" && event.session_id.trim()) ||
          "";
        if (sessionId) {
          this.setSessionId(sessionId);
          this.sink.updateActivity(`Session ${sessionId}`);
        }
        break;
      }
      case "status": {
        this.handleStatus(event);
        break;
      }
      case "thinking": {
        const text = typeof event.text === "string" ? event.text.trim() : "";
        if (text) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
        break;
      }
      case "text": {
        const text = typeof event.text === "string" ? event.text : "";
        if (text.trim()) {
          this.sink.markFirstToken?.();
          this.finalMessage = text;
          this.emitMessage(text);
          this.sink.updateActivity(`Message: ${text.trim().slice(0, 120)}`);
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
      case "final": {
        this.handleFinal(event);
        break;
      }
      case "error": {
        const detail =
          extractErrorDetail(event.message ?? event.error ?? event) ||
          "DeepSeek Harness error.";
        this.setError(detail, true);
        break;
      }
      default:
        break;
    }
  }

  finalize(): void {
    if (this.finalMessage && this.finalMessage !== this.lastEmittedMessage) {
      this.emitMessage(this.finalMessage);
    }
    if (this.error && this.error !== this.emittedError) {
      this.setError(this.error, true);
    }
  }

  private setSessionId(sessionId: string): void {
    if (!sessionId || sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.sink.setSessionId(sessionId);
  }

  private handleStatus(event: Record<string, unknown>): void {
    const phase = typeof event.phase === "string" ? event.phase : "";
    const turn =
      typeof event.turn === "number" || typeof event.turn === "string"
        ? event.turn
        : "";
    const step =
      typeof event.step === "number" || typeof event.step === "string"
        ? event.step
        : "";

    if (phase === "turn_start") {
      this.sink.updateActivity(
        turn !== "" ? `Turn ${turn} started` : "Turn started",
      );
      return;
    }
    if (phase === "step_start") {
      this.sink.updateActivity(
        step !== ""
          ? `Turn ${turn} step ${step}`
          : "Step started",
      );
      return;
    }
    if (phase === "step_end") {
      this.accumulateUsage(event.usage);
      this.sink.updateActivity(
        step !== ""
          ? `Turn ${turn} step ${step} finished`
          : "Step finished",
      );
      return;
    }
    if (phase === "turn_end") {
      const reason = event.reason;
      const reasonRecord = asRecord(reason);
      const reasonKind =
        reasonRecord && typeof reasonRecord.kind === "string"
          ? reasonRecord.kind
          : "";
      if (reasonKind === "error") {
        this.setError(
          dshReasonErrorDetail(reason, "DeepSeek Harness turn failed."),
          false,
        );
      } else if (reasonKind === "completed") {
        if (this.error) this.clearError();
      }
      if (reasonRecord || typeof reason === "string") {
        if (reasonKind !== "error") {
          this.sink.updateActivity(
            reasonKind === "completed"
              ? `Turn ${turn} completed`
              : "Turn ended",
          );
        }
      }
      return;
    }
  }

  private accumulateUsage(raw: unknown): void {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const summed: TokenUsage = { ...(this.usage ?? {}) };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens",
      "total_tokens",
    ] as const) {
      const value = normalized[key];
      if (value !== undefined) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }
    this.usage = summed;
    this.sink.setUsage?.(this.usage);
  }

  private handleToolCall(event: Record<string, unknown>): void {
    const callId =
      (typeof event.callId === "string" && event.callId.trim()) ||
      (typeof event.call_id === "string" && event.call_id.trim()) ||
      "";
    const name =
      (typeof event.tool === "string" && event.tool.trim()) ||
      (typeof event.name === "string" && event.name.trim()) ||
      (typeof event.tool_name === "string" && event.tool_name.trim()) ||
      "tool";
    if (callId) this.toolNames.set(callId, name);
    const input = event.input ?? event.args ?? {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof input === "string" ? input : formatToolArgs(input),
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }

  private handleToolResult(event: Record<string, unknown>): void {
    const callId =
      (typeof event.callId === "string" && event.callId.trim()) ||
      (typeof event.call_id === "string" && event.call_id.trim()) ||
      "";
    const name =
      (callId ? this.toolNames.get(callId) : undefined) ||
      (typeof event.tool === "string" && event.tool.trim()) ||
      (typeof event.name === "string" && event.name.trim()) ||
      "tool";
    const isError =
      event.status === "error" ||
      event.status === "failed" ||
      event.isError === true ||
      event.is_error === true;
    let text = "";
    if (isError) {
      if (event.error !== undefined && event.error !== null) {
        text =
          typeof event.error === "string"
            ? event.error.trim()
            : extractErrorDetail(event.error).trim();
      }
      if (!text && event.result !== undefined) text = formatJsonText(event.result);
    } else {
      const raw = event.result ?? event.output ?? event.error;
      text = formatResultText(raw);
    }
    if (!text) {
      text = isError ? "Tool returned an error." : "Tool completed.";
    }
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

  private handleFinal(event: Record<string, unknown>): void {
    this.sink.markGenerationEnd?.();
    const sessionId =
      (typeof event.sessionId === "string" && event.sessionId.trim()) ||
      (typeof event.session_id === "string" && event.session_id.trim()) ||
      "";
    if (sessionId) this.setSessionId(sessionId);

    if (typeof event.text === "string" && event.text.trim()) {
      this.finalMessage = event.text;
      this.emitMessage(event.text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }

    const reason = event.reason;
    const reasonRecord = asRecord(reason);
    if (reasonRecord) {
      const kind = typeof reasonRecord.kind === "string" ? reasonRecord.kind : "";
      if (kind === "completed") {
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
      } else {
        this.hasTerminalResult = false;
        const fallback =
          kind === "error"
            ? "DeepSeek Harness error."
            : kind
              ? `DeepSeek Harness ended: ${kind}`
              : "DeepSeek Harness run did not complete.";
        this.setError(dshReasonErrorDetail(reasonRecord, fallback), true);
      }
    } else if (typeof reason === "string" && reason.trim()) {
      if (reason.trim() === "completed") {
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
      } else {
        this.hasTerminalResult = false;
        this.setError(reason.trim(), true);
      }
    } else if (!this.error) {
      this.hasTerminalResult = true;
    }
  }

  private emitMessage(text: string): void {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
  }

  private emittedError = "";

  private setError(detail: string, emit: boolean): void {
    const normalized = detail.trim();
    if (!normalized) return;
    this.error = normalized;
    if (emit && normalized !== this.emittedError) {
      this.emittedError = normalized;
      this.sink.addEvent("error", "DeepSeek Harness error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }

  private clearError(): void {
    this.error = "";
    this.emittedError = "";
  }
}

function formatResultText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "";
  if (Array.isArray(raw)) {
    const parts = raw
      .map((part) => {
        if (typeof part === "string") return part;
        const record = asRecord(part);
        if (!record) return "";
        if (typeof record.text === "string") return record.text;
        if (typeof record.content === "string") return record.content;
        return "";
      })
      .filter((part) => part.trim().length > 0);
    if (parts.length > 0) return parts.join("\n");
  }
  const record = asRecord(raw);
  if (record) {
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (record.content !== undefined) {
      const nested = formatResultText(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (record.output !== undefined) {
      const nested = formatResultText(record.output);
      if (nested.trim()) return nested;
    }
  }
  return formatJsonText(raw);
}
