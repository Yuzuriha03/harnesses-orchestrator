import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type { Backend } from "../types.ts";
import type {
  DetectedBidirectionalCapability,
  ProbeBidirectionalOptions,
} from "./contracts.ts";

const JS_FILE_RE = /\.(?:js|mjs|cjs)$/i;
const WRAPPER_RE = /\.(?:cmd|bat|sh)$/i;
const MAX_JS_BYTES = 512 * 1024;
const MAX_WRAPPER_BYTES = 16 * 1024;
const HELP_TIMEOUT_MS = 2500;

const capabilityCache = new Map<string, DetectedBidirectionalCapability | null>();
const unsupportedSet = new Set<string>();

function isFileSafe(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function unsupportedKey(backend: Backend, target: string): string {
  return `${backend}::${target}`;
}

function isMarkedUnsupported(
  backend: Backend,
  candidates: Array<string | undefined>,
): boolean {
  if (unsupportedSet.has(unsupportedKey(backend, "*"))) return true;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (unsupportedSet.has(unsupportedKey(backend, candidate))) return true;
    const resolved = path.resolve(candidate);
    if (unsupportedSet.has(unsupportedKey(backend, resolved))) return true;
  }
  return false;
}

export function markBidirectionalUnsupported(
  backend: Backend,
  resolvedPath: string | undefined,
): void {
  const target = resolvedPath && resolvedPath.trim() ? resolvedPath : "*";
  unsupportedSet.add(unsupportedKey(backend, target));
  if (target !== "*") {
    try {
      unsupportedSet.add(unsupportedKey(backend, path.resolve(target)));
    } catch {
      // ignore resolution errors
    }
  }
}

export function clearBidirectionalCapabilityCache(): void {
  capabilityCache.clear();
  unsupportedSet.clear();
}

function readPrefixBytes(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function findCommandJsTarget(
  command: readonly string[],
  resolvedPath: string | undefined,
): string | null {
  // Prefer the last JS entry in argv (handles Electron flags and node cli.js).
  for (let index = command.length - 1; index >= 0; index -= 1) {
    const entry = command[index];
    if (!entry || !JS_FILE_RE.test(entry)) continue;
    if (isFileSafe(entry)) return entry;
  }
  if (resolvedPath && JS_FILE_RE.test(resolvedPath) && isFileSafe(resolvedPath)) {
    return resolvedPath;
  }
  return null;
}

function resolveWrapperJsTarget(wrapperPath: string): string | null {
  if (!isFileSafe(wrapperPath)) return null;
  const prefix = readPrefixBytes(wrapperPath, MAX_WRAPPER_BYTES);
  if (!prefix) return null;
  const text = prefix.toString("utf8");
  const dir = path.dirname(wrapperPath);
  const candidates: string[] = [];

  const pushCandidate = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let expanded = trimmed
      .replace(/^%dp0%[\\/]?/i, "")
      .replace(/^%~dp0[\\/]?/i, "");
    expanded = expanded.replace(/^["']|["']$/g, "");
    if (!expanded || expanded.includes("%")) return;
    expanded = expanded.replace(/[\\/]/g, path.sep);
    if (path.isAbsolute(expanded)) {
      candidates.push(expanded);
    } else {
      candidates.push(path.resolve(dir, expanded));
    }
  };

  const patterns: Array<{ regex: RegExp; group: number }> = [
    { regex: /%dp0%[\\/]([^"\r\n]+?\.(?:c|m)?js)\b/gi, group: 1 },
    { regex: /%~dp0[\\/]?([^"\r\n]+?\.(?:c|m)?js)\b/gi, group: 1 },
    { regex: /"([^"\r\n]+?\.(?:c|m)?js)"/gi, group: 1 },
    { regex: /'([^'\r\n]+?\.(?:c|m)?js)'/gi, group: 1 },
    { regex: /(?:^|[\s=])([^\s"'`]+?\.(?:c|m)?js)\b/gim, group: 1 },
  ];
  for (const { regex, group } of patterns) {
    for (const match of text.matchAll(regex)) {
      const raw = match[group];
      if (raw) pushCandidate(raw);
    }
  }
  for (const candidate of candidates) {
    if (isFileSafe(candidate)) return candidate;
  }
  return null;
}

function detectFromText(
  backend: Backend,
  text: string,
  filePath: string,
): DetectedBidirectionalCapability | null {
  const siblingRpcEntry = isFileSafe(
    path.join(path.dirname(filePath), "rpc-entry.js"),
  );

  switch (backend) {
    case "pi": {
      const hasRpcLiteral =
        text.includes('"rpc"') || text.includes("'rpc'") || text.includes("`rpc`");
      const hasRpcTarget = text.includes("get_state") || text.includes("--mode");
      if (
        siblingRpcEntry ||
        text.includes("runRpcMode") ||
        (hasRpcLiteral && hasRpcTarget)
      ) {
        return { protocol: "pi-rpc", modeArgs: ["--mode", "rpc"] };
      }
      return null;
    }
    case "codex": {
      if (text.includes("app-server") || text.includes("thread/start")) {
        return {
          protocol: "codex-app-server",
          modeArgs: ["app-server", "--listen", "stdio://"],
        };
      }
      return null;
    }
    case "claude": {
      if (/input-format/.test(text) || text.includes("control_request")) {
        return {
          protocol: "claude-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
          ],
          features: {
            claudeReplayUserMessages: /replay-user-messages/.test(text),
            claudePermissionPromptsHost: /permission-prompts\b/.test(text),
            claudePermissionPromptTool: /permission-prompt-tool\b/.test(text),
          },
        };
      }
      return null;
    }
    case "qwen": {
      if (/input-format/.test(text)) {
        return {
          protocol: "qwen-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
          ],
        };
      }
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      return null;
    }
    case "amp": {
      if (text.includes("stream-json-input")) {
        return {
          protocol: "amp-stream-json",
          modeArgs: ["--execute", "--stream-json", "--stream-json-input"],
        };
      }
      return null;
    }
    case "droid": {
      if (text.includes("stream-jsonrpc") || text.includes("factoryApiVersion")) {
        return {
          protocol: "droid-jsonrpc",
          modeArgs: [
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc",
          ],
        };
      }
      if (text.includes("session/prompt") || /--acp\b/.test(text)) {
        return {
          protocol: "acp",
          modeArgs: ["exec", "--output-format", "acp"],
        };
      }
      return null;
    }
    case "gemini": {
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      if (/--experimental-acp\b/.test(text)) {
        return { protocol: "acp", modeArgs: ["--experimental-acp"] };
      }
      return null;
    }
    case "copilot": {
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp", "--stdio"] };
      }
      return null;
    }
    case "opencode":
    case "cursor":
    case "kimi":
    case "goose": {
      if (/\bacp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "dsh": {
      if (text.includes("dsh-acp") || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    default:
      return null;
  }
}

function inspectJsFile(
  backend: Backend,
  filePath: string,
): { handled: boolean; capability: DetectedBidirectionalCapability | null } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { handled: false, capability: null };
  }
  const cacheKey = `${backend}::js::${filePath}::${stat.mtimeMs}::${stat.size}`;
  if (capabilityCache.has(cacheKey)) {
    return { handled: true, capability: capabilityCache.get(cacheKey) ?? null };
  }
  const prefix = readPrefixBytes(filePath, Math.min(4096, Math.max(1, stat.size)));
  if (!prefix) {
    return { handled: false, capability: null };
  }
  // Binary files are not inspected as static JS text.
  for (let i = 0; i < Math.min(prefix.length, 4096); i += 1) {
    if (prefix[i] === 0) {
      return { handled: false, capability: null };
    }
  }
  const contentBytes = readPrefixBytes(
    filePath,
    Math.min(MAX_JS_BYTES, Math.max(1, stat.size)),
  );
  const text = contentBytes ? contentBytes.toString("utf8") : "";
  const capability = detectFromText(backend, text, filePath);
  capabilityCache.set(cacheKey, capability);
  return { handled: true, capability };
}

function matchHelpOutput(
  backend: Backend,
  output: string,
): DetectedBidirectionalCapability | null {
  switch (backend) {
    case "pi": {
      if (/--mode\b/.test(output) && /\brpc\b/.test(output)) {
        return { protocol: "pi-rpc", modeArgs: ["--mode", "rpc"] };
      }
      return null;
    }
    case "codex": {
      if (/\bapp-server\b/.test(output)) {
        return {
          protocol: "codex-app-server",
          modeArgs: ["app-server", "--listen", "stdio://"],
        };
      }
      return null;
    }
    case "claude": {
      if (/--input-format\b/.test(output) && /stream-json/.test(output)) {
        return {
          protocol: "claude-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
          ],
          features: {
            claudeReplayUserMessages: /--replay-user-messages\b/.test(output),
            claudePermissionPromptsHost: /--permission-prompts\b/.test(output),
            claudePermissionPromptTool: /--permission-prompt-tool\b/.test(output),
          },
        };
      }
      return null;
    }
    case "qwen": {
      if (/--input-format\b/.test(output) && /stream-json/.test(output)) {
        return {
          protocol: "qwen-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages",
          ],
        };
      }
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      return null;
    }
    case "amp": {
      if (/--stream-json-input\b/.test(output)) {
        return {
          protocol: "amp-stream-json",
          modeArgs: ["--execute", "--stream-json", "--stream-json-input"],
        };
      }
      return null;
    }
    case "gemini": {
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      if (/--experimental-acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--experimental-acp"] };
      }
      return null;
    }
    case "copilot": {
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp", "--stdio"] };
      }
      return null;
    }
    case "opencode":
    case "cursor":
    case "kimi":
    case "goose": {
      if (/\bacp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "dsh": {
      if (/\bdsh-acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "droid": {
      if (/stream-jsonrpc/.test(output)) {
        return {
          protocol: "droid-jsonrpc",
          modeArgs: [
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc",
          ],
        };
      }
      if (/\bacp\b/.test(output)) {
        return {
          protocol: "acp",
          modeArgs: ["exec", "--output-format", "acp"],
        };
      }
      return null;
    }
    default:
      return null;
  }
}

function probeCompiledBinary(
  options: ProbeBidirectionalOptions,
  targetPath: string,
): DetectedBidirectionalCapability | null {
  const command = options.command;
  if (!command || command.length === 0 || !command[0]) return null;
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    stat = null;
  }
  const statKey = stat ? `${stat.mtimeMs}::${stat.size}` : "missing";
  const cacheKey = `${options.backend}::${targetPath}::${statKey}`;
  if (capabilityCache.has(cacheKey)) {
    return capabilityCache.get(cacheKey) ?? null;
  }

  const env = options.env ?? process.env;
  const runHelp = (args: string[]): string => {
    try {
      const result = spawnSync(command[0] as string, args, {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: HELP_TIMEOUT_MS,
        windowsHide: true,
        env,
      });
      const stdout = typeof result.stdout === "string" ? result.stdout : "";
      const stderr = typeof result.stderr === "string" ? result.stderr : "";
      return `${stdout}\n${stderr}`;
    } catch {
      return "";
    }
  };

  let output = runHelp([...command.slice(1), "--help"]);
  if (
    options.backend === "droid" &&
    /(?:^|\W)exec(?:\W|$)/.test(output) &&
    !output.includes("stream-jsonrpc")
  ) {
    const second = runHelp([...command.slice(1), "exec", "--help"]);
    output = `${output}\n${second}`;
  }
  const capability = matchHelpOutput(options.backend, output);
  capabilityCache.set(cacheKey, capability);
  return capability;
}

export function probeBidirectionalCapability(
  options: ProbeBidirectionalOptions,
): DetectedBidirectionalCapability | null {
  if (options.transportPreference === "oneshot") return null;
  if (options.backend === "acp") {
    return { protocol: "acp", modeArgs: [] };
  }
  if (options.backend === "custom") return null;

  const command = options.command ?? [];
  const resolvedPath = options.resolvedPath;

  if (
    isMarkedUnsupported(options.backend, [
      resolvedPath,
      command[0],
    ])
  ) {
    return null;
  }

  // 1) Direct JS entrypoint in argv.
  const directJs = findCommandJsTarget(command, resolvedPath);
  if (directJs) {
    if (isMarkedUnsupported(options.backend, [directJs, resolvedPath])) {
      return null;
    }
    const inspected = inspectJsFile(options.backend, directJs);
    if (inspected.handled) {
      return inspected.capability;
    }
  }

  // 2) Windows .cmd/.bat or .sh wrapper referencing a JS entrypoint.
  const first = command[0];
  if (first && WRAPPER_RE.test(first) && isFileSafe(first)) {
    const wrapperJs = resolveWrapperJsTarget(first);
    if (wrapperJs) {
      if (isMarkedUnsupported(options.backend, [wrapperJs, resolvedPath])) {
        return null;
      }
      const inspected = inspectJsFile(options.backend, wrapperJs);
      if (inspected.handled) {
        return inspected.capability;
      }
    }
  }

  // 3) Bare node/node.exe with no existing JS entrypoint: never spawn node --help.
  if (first) {
    const base = path
      .basename(first)
      .replace(/\.exe$/i, "")
      .toLowerCase();
    if (base === "node") {
      const hasExistingJs = command
        .slice(1)
        .some((entry) => JS_FILE_RE.test(entry) && isFileSafe(entry));
      if (!hasExistingJs) return null;
    }
  }

  // 4) Compiled binary --help probe (cached).
  const targetPath = resolvedPath || first || "";
  if (!targetPath) return null;
  if (isMarkedUnsupported(options.backend, [targetPath, first, resolvedPath])) {
    return null;
  }
  return probeCompiledBinary(options, targetPath);
}
