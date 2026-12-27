import os from "node:os";
import path from "node:path";
import { COLLAB_TOOL_NAMES, type PreparedRun, type SandboxMode } from "../types.ts";
import type { BidirectionalProtocol } from "../types.ts";
import type { BidirectionalJobTarget } from "./contracts.ts";
import { ClaudeStreamParser } from "../backends/claude.ts";
import { QwenStreamParser } from "../backends/qwen.ts";
import { AmpStreamParser } from "../backends/amp.ts";
import {
  StdioChild,
  asRecord,
  firstString,
  isPathInsideCwd,
  isPlainObject,
  makeErrorTurnResult,
  trackTurnActivity,
  type LiveBidirectionalSession,
  type LiveTurnResult,
  type TrackedJob,
} from "./line-channel.ts";

const INTERRUPT_WAIT_MS = 1200;

type StreamJsonParser = ClaudeStreamParser | QwenStreamParser | AmpStreamParser;

interface ActiveTurn {
  parser: StreamJsonParser;
  job: BidirectionalJobTarget;
  prep: PreparedRun;
  tracker: TrackedJob;
  settled: boolean;
  accepted: boolean;
  resolve: (result: LiveTurnResult) => void;
  settleWaiters: Set<() => void>;
}

const READ_TOOL_NAMES = new Set([
  "read",
  "readfile",
  "readmanyfiles",
  "grep",
  "grepsearch",
  "glob",
  "globsearch",
  "ls",
  "list",
  "listdirectory",
  "find",
  "notebookread",
  "todoread",
  "view",
  "getfile",
]);

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isReadTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  return READ_TOOL_NAMES.has(normalized);
}

function isFileWriteTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) return false;
  return (
    normalized === "write" ||
    normalized === "edit" ||
    normalized === "multiedit" ||
    normalized === "notebookedit" ||
    normalized === "applypatch" ||
    normalized === "strreplace" ||
    normalized === "str_replace" ||
    /(?:edit|write|patch|create|delete|remove|rename|move|replace|insert)$/.test(
      normalized,
    ) ||
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("patch")
  );
}

function isShellTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (!normalized) return false;
  return (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized === "sh" ||
    normalized === "terminal" ||
    normalized === "command" ||
    normalized === "runcommand" ||
    normalized === "execute" ||
    normalized === "exec" ||
    normalized === "bashcommand" ||
    normalized.includes("shell") ||
    normalized.includes("terminal") ||
    normalized.includes("runcommand")
  );
}

function extractInputPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const directKeys = [
    "file_path",
    "filePath",
    "path",
    "notebook_path",
    "notebookPath",
    "target_file",
    "targetPath",
    "new_path",
    "old_path",
  ];
  for (const key of directKeys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) paths.push(value.trim());
  }
  for (const key of ["files", "paths"]) {
    const value = input[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim()) {
        paths.push(entry.trim());
      } else if (isPlainObject(entry)) {
        const nested = firstString(
          entry.file_path,
          entry.filePath,
          entry.path,
          entry.file,
        );
        if (nested) paths.push(nested);
      }
    }
  }
  return [...new Set(paths)];
}

const DISALLOWED_GIT_READONLY_FLAGS =
  /^(?:-c|--config-env(?:=|$)|-O|--open-files-in-pager(?:=|$)|--output(?:=|$)|--ext-diff|--textconv|--exec(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|--git-dir(?:=|$)|--work-tree(?:=|$))/i;

const DISALLOWED_RG_READONLY_FLAGS =
  /^(?:--pre(?:=|$)|--pre-glob(?:=|$)|--hostname-bin(?:=|$)|-z|--search-zip|--dfa-size-limit(?:=|$)|--regex-size-limit(?:=|$))/i;

function hasDisallowedReadOnlyShellSyntax(command: string): boolean {
  if (/[&|;><`$\r\n%]/.test(command)) return true;
  if (command.includes("$(")) return true;
  if (/[()]/.test(command)) return true;
  return false;
}

function hasShellEnvVarExpansion(text: string): boolean {
  if (/%[^%\s]+%/.test(text)) return true;
  if (/\$env:/i.test(text)) return true;
  if (/\$\{/.test(text)) return true;
  if (/\$[A-Za-z_][A-Za-z0-9_]*[\\/]/.test(text)) return true;
  return false;
}

function isSafeReadOnlyShellCommand(command: string, cwd: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (hasDisallowedReadOnlyShellSyntax(trimmed)) return false;
  if (!shellCommandWithinWorkspace(trimmed, cwd)) return false;
  const tokens = trimmed.split(/\s+/);
  const executable = tokens[0]?.toLowerCase() ?? "";
  if (executable === "git") {
    const sub = tokens[1]?.toLowerCase() ?? "";
    const rest = tokens.slice(2);
    if (rest.some((arg) => DISALLOWED_GIT_READONLY_FLAGS.test(arg))) {
      return false;
    }
    if (
      new Set([
        "status",
        "diff",
        "log",
        "show",
        "rev-parse",
        "ls-files",
        "grep",
        "blame",
        "describe",
        "merge-base",
      ]).has(sub)
    ) {
      return true;
    }
    if (sub === "branch") {
      return rest.every(
        (arg) =>
          arg === "--show-current" ||
          arg === "--list" ||
          arg === "-a" ||
          arg === "--all" ||
          arg === "-r" ||
          arg === "-v" ||
          arg === "-vv",
      ) && rest.length > 0;
    }
    return false;
  }
  if (executable === "rg") {
    const rest = tokens.slice(1);
    if (rest.some((arg) => DISALLOWED_RG_READONLY_FLAGS.test(arg))) {
      return false;
    }
    return true;
  }
  if (
    executable === "ls" ||
    executable === "pwd" ||
    executable === "head" ||
    executable === "tail" ||
    executable === "wc"
  ) {
    return true;
  }
  return false;
}

function candidatePathFromToken(token: string): string | null {
  let candidate = token;
  while (/^[<>]+/.test(candidate)) candidate = candidate.replace(/^[<>]+/, "");
  candidate = candidate.replace(/,$/, "");
  if (!candidate) return null;
  const eq = candidate.indexOf("=");
  if (candidate.startsWith("-") && eq !== -1) {
    candidate = candidate.slice(eq + 1);
  }
  if (!candidate) return null;
  if (hasShellEnvVarExpansion(candidate)) return candidate;
  if (candidate.includes("$") || candidate.includes("%")) {
    if (
      candidate.startsWith("$") ||
      candidate.includes("/") ||
      candidate.includes("\\")
    ) {
      return candidate;
    }
  }
  if (candidate.startsWith("~")) return candidate;
  if (
    path.isAbsolute(candidate) ||
    candidate === ".." ||
    candidate.startsWith("../") ||
    candidate.startsWith("..\\") ||
    candidate.includes("/../") ||
    candidate.includes("\\..\\") ||
    candidate.includes("/") ||
    candidate.includes("\\")
  ) {
    return candidate;
  }
  return null;
}

function isPathLikeEscape(candidate: string, cwd: string): boolean {
  if (
    hasShellEnvVarExpansion(candidate) ||
    candidate.startsWith("$") ||
    ((candidate.includes("$") || candidate.includes("%")) &&
      (candidate.includes("/") || candidate.includes("\\")))
  ) {
    return true;
  }
  if (candidate.startsWith("~")) {
    if (candidate.length > 1 && candidate[1] !== "/" && candidate[1] !== "\\") {
      return true;
    }
    const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
    const expanded = candidate.replace(/^~/, home);
    return !isPathInsideCwd(cwd, expanded);
  }
  return !isPathInsideCwd(cwd, candidate);
}

function shellCommandWithinWorkspace(command: string, cwd: string): boolean {
  if (!command.trim()) return true;
  if (hasShellEnvVarExpansion(command)) return false;
  // Reject path traversal segments anywhere in the raw command.
  if (/(?:^|[\s"'=:;,|&(])(?:\.\.(?:[\\/]|$))/.test(command)) return false;
  if (/[\\/]\.\.(?:[\\/]|$)/.test(command)) return false;

  const tokens: string[] = [];
  const wordRegex = /"[^"]*"|'[^']*'|[^\s;|&<>()]+/g;
  for (const match of command.matchAll(wordRegex)) {
    let token = match[0];
    if (
      (token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'"))
    ) {
      token = token.slice(1, -1);
    }
    if (token) tokens.push(token);
  }
  for (const token of tokens) {
    const candidate = candidatePathFromToken(token);
    if (candidate && isPathLikeEscape(candidate, cwd)) return false;
  }
  // Catch quoted/embedded absolute paths anywhere in the command string.
  const absRegex =
    /(?:^|[\s"'=:;,|&(<])((?:\/(?!\/)[^\s"'`;|&<>()]*)|(?:[A-Za-z]:[\\/][^\s"'`;|&<>()]*))/g;
  for (const match of command.matchAll(absRegex)) {
    const candidate = match[1];
    if (!candidate) continue;
    if (!isPathInsideCwd(cwd, candidate)) return false;
  }
  return true;
}

export type ToolDecisionPayload =
  | { behavior: "allow"; updatedInput: unknown }
  | { behavior: "deny"; message: string };

export function evaluateCanUseToolDecision(
  sandbox: SandboxMode,
  cwd: string,
  toolName: string,
  rawInput: unknown,
  allowedCollabTools?: ReadonlySet<string>,
): ToolDecisionPayload {
  if (allowedCollabTools?.has(toolName)) {
    if (COLLAB_TOOL_NAMES.some(name => name === toolName) && isPlainObject(rawInput) &&
        ["command", "cmd", "script"].some(key => key in rawInput)) {
      return { behavior: "deny", message: "Shell input is invalid for a collaboration tool." };
    }
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  const input = isPlainObject(rawInput) ? rawInput : {};
  if (sandbox === "danger-full-access") {
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  if (isReadTool(toolName)) {
    const readTargets = extractInputPaths(input);
    for (const target of readTargets) {
      if (!isPathInsideCwd(cwd, target)) {
        return {
          behavior: "deny",
          message: "Tool blocked: read path escapes the workspace sandbox.",
        };
      }
    }
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  if (sandbox === "read-only") {
    if (isShellTool(toolName)) {
      const command =
        typeof input.command === "string"
          ? input.command
          : typeof input.cmd === "string"
            ? input.cmd
            : typeof input.script === "string"
              ? input.script
              : "";
      if (isSafeReadOnlyShellCommand(command, cwd)) {
        return { behavior: "allow", updatedInput: rawInput ?? {} };
      }
    }
    return {
      behavior: "deny",
      message: "Tool blocked by read-only sandbox policy.",
    };
  }

  // workspace-write
  if (isShellTool(toolName)) {
    const command =
      typeof input.command === "string"
        ? input.command
        : typeof input.cmd === "string"
          ? input.cmd
          : typeof input.script === "string"
            ? input.script
            : "";
    if (shellCommandWithinWorkspace(command, cwd)) {
      return { behavior: "allow", updatedInput: rawInput ?? {} };
    }
    return {
      behavior: "deny",
      message: "Tool blocked: shell command escapes the workspace sandbox.",
    };
  }
  if (isFileWriteTool(toolName)) {
    const targets = extractInputPaths(input);
    if (targets.length === 0) {
      return {
        behavior: "deny",
        message: "Tool blocked: file target path is missing or invalid.",
      };
    }
    for (const target of targets) {
      if (!isPathInsideCwd(cwd, target)) {
        return {
          behavior: "deny",
          message: "Tool blocked: path escapes the workspace sandbox.",
        };
      }
    }
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  return {
    behavior: "deny",
    message: "Tool blocked by workspace-write sandbox policy.",
  };
}

function userEventHasToolResult(event: Record<string, unknown>): boolean {
  const message = asRecord(event.message);
  const content = message.content ?? event.content;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (isPlainObject(part) && part.type === "tool_result") return true;
  }
  return false;
}

export interface StreamJsonSessionOptions {
  allowedCollabTools?: ReadonlySet<string>;
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  protocol: "claude-stream-json" | "qwen-stream-json" | "amp-stream-json";
}

export class StreamJsonSession implements LiveBidirectionalSession {
  readonly protocol: BidirectionalProtocol;
  readonly supportsLiveSteer = true;

  private readonly stdio: StdioChild;
  private readonly protocolKind: StreamJsonSessionOptions["protocol"];
  private readonly allowedCollabTools?: ReadonlySet<string>;
  private cwd: string;
  private model = "";
  private sandbox: SandboxMode | null = null;
  private effort: string | null = null;
  private sessionIdValue: string | null = null;
  private initialized = false;
  private closed = false;
  private controlReqSeq = 0;
  private activeTurn: ActiveTurn | null = null;

  constructor(options: StreamJsonSessionOptions) {
    this.allowedCollabTools = options.allowedCollabTools;
    this.protocolKind = options.protocol;
    this.protocol = options.protocol;
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: options.protocol,
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }

  get child() {
    return this.stdio.child;
  }

  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  isAlive(): boolean {
    return !this.closed && this.stdio.isAlive();
  }

  canReuseFor(prep: PreparedRun): boolean {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (prep.model !== this.model) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if ((prep.reasoning_effort ?? null) !== this.effort) return false;
    if (
      prep.resumeSessionId &&
      this.sessionIdValue &&
      prep.resumeSessionId !== this.sessionIdValue
    ) {
      return false;
    }
    return true;
  }

  private deadMessage(): string {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr;
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `${this.protocol} process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return `${this.protocol} process is not available.`;
  }

  private buildUserFrame(prompt: string): Record<string, unknown> {
    return {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: prompt }],
      },
      ...(this.sessionIdValue ? { session_id: this.sessionIdValue } : {}),
    };
  }

  private instantiateParser(sink: BidirectionalJobTarget): StreamJsonParser {
    if (this.protocolKind === "claude-stream-json") {
      return new ClaudeStreamParser(sink);
    }
    if (this.protocolKind === "qwen-stream-json") {
      return new QwenStreamParser(sink);
    }
    return new AmpStreamParser(sink);
  }

  private handleControlRequest(msg: Record<string, unknown>): void {
    const requestId = msg.request_id ?? msg.id ?? null;
    const request = asRecord(msg.request);
    const subtype = firstString(request.subtype);
    if (subtype === "can_use_tool") {
      const turn = this.activeTurn;
      const prep = turn?.prep;
      const sandbox: SandboxMode =
        prep?.sandbox ?? this.sandbox ?? "workspace-write";
      const cwd = prep?.cwd ?? this.cwd;
      const toolName = String(
        request.tool_name ?? request.toolName ?? "",
      );
      const input = request.input ?? {};
      const decision = evaluateCanUseToolDecision(
        sandbox,
        cwd,
        toolName,
        input,
        this.allowedCollabTools,
      );
      this.stdio.writeJson({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: decision,
        },
      });
      return;
    }
    this.stdio.writeJson({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: {},
      },
    });
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    const event = parsed;
    const kind = typeof event.type === "string" ? event.type : "";

    if (kind === "control_request") {
      if (this.activeTurn && !this.activeTurn.settled) {
        this.activeTurn.accepted = true;
      }
      this.handleControlRequest(event);
      return;
    }

    if (kind === "user" && !userEventHasToolResult(event)) {
      // Echoed user replay frame (e.g. --replay-user-messages); ignore.
      return;
    }

    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    if (kind && kind !== "user") turn.accepted = true;
    try {
      turn.parser.feedLine(line);
    } catch {
      // Parser errors must not disrupt the session.
    }
    if (turn.parser.sessionId && turn.parser.sessionId !== this.sessionIdValue) {
      this.sessionIdValue = turn.parser.sessionId;
    }
    if (kind === "result" || turn.parser.hasTerminalResult) {
      this.finishTurnFromResult(turn);
    }
  }

  private finishTurnFromResult(turn: ActiveTurn): void {
    if (turn.settled) return;
    try {
      turn.parser.finalize();
    } catch {
      // ignore
    }
    const text = turn.parser.finalMessage.trim();
    const error = turn.parser.error.trim();
    this.finishTurn(turn, {
      finalOutput: text || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.parser.usage,
    });
  }

  private finishTurn(turn: ActiveTurn, result: LiveTurnResult): void {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    if (turn.parser.sessionId) this.sessionIdValue = turn.parser.sessionId;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
        // ignore
      }
    }
    turn.settleWaiters.clear();
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    const detail =
      this.stdio.spawnError?.message ||
      this.stdio.stderrText.trim() ||
      `${this.protocol} process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1,
        }),
      );
    }
  }

  async runTurn(
    job: BidirectionalJobTarget,
    prep: PreparedRun,
  ): Promise<LiveTurnResult> {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false,
      };
    }
    if (!this.initialized) {
      this.initialized = true;
      this.cwd = prep.cwd;
      this.model = prep.model;
      this.sandbox = prep.sandbox;
      this.effort = prep.reasoning_effort ?? null;
    }
    if (this.sessionIdValue) {
      job.setSessionId(this.sessionIdValue);
    }

    const tracker = trackTurnActivity(job);
    const parser = this.instantiateParser(tracker.sink);
    let resolveTurn!: (result: LiveTurnResult) => void;
    const promise = new Promise<LiveTurnResult>((resolve) => {
      resolveTurn = resolve;
    });
    const turn: ActiveTurn = {
      parser,
      job,
      prep,
      tracker,
      settled: false,
      accepted: false,
      resolve: resolveTurn,
      settleWaiters: new Set(),
    };
    this.activeTurn = turn;

    const wrote = this.stdio.writeLine(JSON.stringify(this.buildUserFrame(prep.prompt)));
    if (!wrote) {
      const detail = this.deadMessage();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure: true,
          exitCode: 1,
        }),
      );
    }
    return promise;
  }

  async steerLive(prompt: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled) return false;
    return this.stdio.writeLine(JSON.stringify(this.buildUserFrame(prompt)));
  }

  async interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean> {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (this.protocolKind === "amp-stream-json") return false;
    const wrote = this.stdio.writeJson({
      type: "control_request",
      request_id: `int_${++this.controlReqSeq}`,
      request: { subtype: "interrupt" },
    });
    if (!wrote) return false;
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS;
    return await new Promise<boolean>((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (value: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = (): void => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }

  async close(timeoutMs = 2500): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure =
          !turn.accepted && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(`${this.protocol} session closed.`, {
            preTurnFailure,
            turnAccepted: turn.accepted,
          }),
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
}

export function createStreamJsonSession(
  options: StreamJsonSessionOptions,
): StreamJsonSession {
  return new StreamJsonSession(options);
}
