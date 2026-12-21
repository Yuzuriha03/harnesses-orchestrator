import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { isFile } from "./discovery.ts";

function unresolvedWindowsShimError(file: string): Error {
  return new Error(
    `Refusing to execute Windows command shim '${file}': could not resolve it to a native executable or Node.js JS entrypoint. Configure the harness command to point directly at the native binary or JS entrypoint instead of a .cmd/.bat shim.`,
  );
}

/**
 * Reject .cmd/.bat files on Windows that cannot be resolved to a native
 * executable or Node.js JS entrypoint (callers must not fall back to cmd.exe).
 */
export function assertWindowsCommandSafe(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return;
  if (!resolveWindowsShim(file, [], env)) {
    throw unresolvedWindowsShimError(file);
  }
}

function findShimNode(shimDir: string, env: NodeJS.ProcessEnv): string {
  const localNode = path.join(shimDir, "node.exe");
  if (isFile(localNode)) return localNode;
  const envNode = env.npm_node_execpath?.trim() || env.NODE_EXE?.trim();
  if (envNode && isFile(envNode)) return envNode;
  if (process.execPath && isFile(process.execPath)) return process.execPath;
  return "node";
}

const DISALLOWED_SHIM_EXECUTABLES = new Set<string>([
  "node.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "sh.exe",
  "bash.exe",
  "wscript.exe",
  "cscript.exe",
  "mshta.exe",
  "rundll32.exe",
]);

function isAllowedNativeShimTarget(candidatePath: string): boolean {
  const base = path.basename(candidatePath).toLowerCase();
  if (!base.endsWith(".exe")) return false;
  if (DISALLOWED_SHIM_EXECUTABLES.has(base)) return false;
  return isFile(candidatePath);
}

const WINDOWS_SHELL_META_CHARS = /[&|<>^!]/;

function containsDisallowedEnvExpansion(raw: string): boolean {
  const stripped = raw
    .replace(/%dp0%/gi, "")
    .replace(/%~dp0/gi, "");
  return stripped.includes("%");
}

function expandAllowedDp0(raw: string, shimDir: string): string {
  const dir = shimDir.endsWith(path.sep) ? shimDir : `${shimDir}${path.sep}`;
  return raw
    .replace(/%dp0%\\?/gi, dir)
    .replace(/%~dp0\\?/gi, dir);
}

interface WindowsCommandToken {
  value: string;
  quoted: boolean;
}

function tokenizeWindowsCommand(command: string): WindowsCommandToken[] | null {
  const tokens: WindowsCommandToken[] = [];
  let index = 0;
  while (index < command.length) {
    while (index < command.length && /\s/.test(command[index]!)) index += 1;
    if (index >= command.length) break;
    if (command[index] === '"') {
      const start = index + 1;
      index += 1;
      while (index < command.length && command[index] !== '"') index += 1;
      if (index >= command.length) return null;
      const value = command.slice(start, index);
      index += 1;
      if (index < command.length && !/\s/.test(command[index]!)) return null;
      tokens.push({ value, quoted: true });
    } else {
      const start = index;
      while (index < command.length && !/\s/.test(command[index]!)) {
        index += 1;
      }
      const value = command.slice(start, index);
      if (/["()]/.test(value)) return null;
      tokens.push({ value, quoted: false });
    }
  }
  return tokens;
}

function extractIfExistCommand(line: string): string | null {
  const match = /^if\s+exist\s+(?:"[^"]*"|\S+)\s+(.+)$/i.exec(line);
  if (!match) return null;
  let rest = match[1]?.trim() ?? "";
  if (!rest) return null;
  if (rest.startsWith("(")) {
    if (!rest.endsWith(")")) return null;
    if (/\)\s*else\b/i.test(rest)) return null;
    rest = rest.slice(1, -1).trim();
    if (!rest || /[()]/.test(rest)) return null;
    return rest;
  }
  if (/[()]/.test(rest)) return null;
  return rest;
}

type NativeShimParseResult =
  | { status: "skip" }
  | { status: "unsafe" }
  | { status: "ok"; executable: string; fixedArgs: string[] };

function parseNativeShimCommand(
  command: string,
  shimDir: string,
): NativeShimParseResult {
  if (WINDOWS_SHELL_META_CHARS.test(command)) return { status: "unsafe" };
  const tokens = tokenizeWindowsCommand(command);
  if (!tokens || tokens.length === 0) return { status: "unsafe" };
  const first = tokens[0]!;
  const rawExe = first.value;
  // Only treat the command as a native target when its first token is an exe.
  if (!/\.exe$/i.test(rawExe)) return { status: "skip" };
  if (containsDisallowedEnvExpansion(rawExe)) return { status: "unsafe" };
  const normalized = rawExe
    .replace(/%dp0%\\?/gi, "")
    .replace(/%~dp0\\?/gi, "");
  if (normalized.includes("%")) return { status: "unsafe" };
  const entry = path.isAbsolute(normalized)
    ? normalized
    : path.resolve(shimDir, normalized.replace(/[\\/]/g, path.sep));
  if (DISALLOWED_SHIM_EXECUTABLES.has(path.basename(entry).toLowerCase())) {
    return { status: "unsafe" };
  }
  if (!isAllowedNativeShimTarget(entry)) return { status: "skip" };

  const fixedArgs: string[] = [];
  let wildcardIndex = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (!token.quoted && token.value === "%*") {
      wildcardIndex = i;
      break;
    }
    if (containsDisallowedEnvExpansion(token.value)) {
      return { status: "unsafe" };
    }
    fixedArgs.push(expandAllowedDp0(token.value, shimDir));
  }
  if (wildcardIndex === -1) return { status: "unsafe" };
  if (wildcardIndex !== tokens.length - 1) return { status: "unsafe" };
  return { status: "ok", executable: entry, fixedArgs };
}

/**
 * Resolve npm/package-manager `.cmd`/`.bat` shims to either `node <entry.js>`
 * or a direct native `.exe` binary (e.g., Claude Code / Codex npm wrappers)
 * without ever invoking `cmd.exe`.
 */
export function resolveWindowsShim(
  file: string,
  args: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string[] | null {
  if (!/\.(cmd|bat)$/i.test(file)) return null;
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }

  const shimDir = path.dirname(file);
  const patterns = [
    /%dp0%\\([^"\r\n]+?\.(?:c|m)?js)\b/gi,
    /%~dp0\\([^"\r\n]+?\.(?:c|m)?js)\b/gi,
    /%~dp0([^"\r\n]+?\.(?:c|m)?js)\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const relative = match[1];
      if (!relative) continue;
      const entry = path.resolve(shimDir, relative.replace(/[\\/]/g, path.sep));
      if (!isFile(entry)) continue;
      return [findShimNode(shimDir, env), entry, ...args];
    }
  }

  // Fallback for shims that reference a node_modules JS entry directly.
  const fallback = /"([^"\r\n]*node_modules[^"\r\n]+?\.(?:c|m)?js)"/gi;
  for (const match of content.matchAll(fallback)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    const normalized = raw
      .replace(/%dp0%\\?/gi, "")
      .replace(/%~dp0\\?/gi, "");
    const entry = path.isAbsolute(normalized)
      ? normalized
      : path.resolve(shimDir, normalized.replace(/[\\/]/g, path.sep));
    if (!isFile(entry)) continue;
    return [findShimNode(shimDir, env), entry, ...args];
  }

  // Native binary .cmd shims (e.g., `"%dp0%\node_modules\...\bin\claude.exe" %*`
  // or `"%~dp0\codex.exe" --profile default %*`): inspect executable lines
  // invoking `%*`, including simple `if exist` guarded commands.
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@")) line = line.slice(1).trim();
    if (!line) continue;
    if (/^(?:echo\b|rem\b|::|set\b|goto\b|call\b|:)/i.test(line)) {
      continue;
    }
    if (/^if\b/i.test(line)) {
      const extracted = extractIfExistCommand(line);
      if (!extracted) continue;
      line = extracted.startsWith("@") ? extracted.slice(1).trim() : extracted;
    }
    if (!/%\*/.test(line)) continue;
    const parsed = parseNativeShimCommand(line, shimDir);
    if (parsed.status === "unsafe") return null;
    if (parsed.status === "ok") {
      return [parsed.executable, ...parsed.fixedArgs, ...args];
    }
  }

  return null;
}

/**
 * Spawn a command cross-platform, transparently wrapping .cmd/.bat shims on Windows.
 */
export function spawnProcess(
  command: string[],
  options: SpawnOptions,
): ChildProcess {
  const [file, ...args] = command;
  if (!file) {
    throw new Error("Cannot spawn an empty command.");
  }

  const spawnOptions: SpawnOptions =
    process.platform === "win32"
      ? options
      : { ...options, detached: options.detached ?? true };

  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const env = options.env ?? process.env;
    const resolvedShim = resolveWindowsShim(file, args, env);
    if (resolvedShim && resolvedShim.length > 0) {
      const [exe, ...rest] = resolvedShim;
      return spawn(exe as string, rest, options);
    }
    throw unresolvedWindowsShimError(file);
  }

  return spawn(file, args, spawnOptions);
}

/**
 * Terminate a child process cleanly (SIGTERM -> SIGKILL) or whole tree on Windows.
 */
export function terminateChild(child: ChildProcess): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;

  if (process.platform === "win32") {
    const fallback = (): void => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    if (!pid) {
      fallback();
      return;
    }
    let fellBack = false;
    const fallbackOnce = (): void => {
      if (fellBack) return;
      fellBack = true;
      fallback();
    };
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", fallbackOnce);
      killer.once("exit", (code) => {
        if (code !== 0) fallbackOnce();
      });
    } catch {
      fallbackOnce();
    }
    return;
  }

  const signalTree = (signal: NodeJS.Signals): void => {
    let sentToGroup = false;
    if (pid) {
      try {
        process.kill(-pid, signal);
        sentToGroup = true;
      } catch {
        // Fall back to signaling the direct child below.
      }
    }
    if (!sentToGroup) {
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    }
  };

  signalTree("SIGTERM");

  const forceTimer = setTimeout(() => {
    // Signal the whole process group even if the direct child already exited,
    // so grandchildren that ignore SIGTERM are still cleaned up.
    if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
        // Fall through to direct child kill when the group is gone.
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 2000);
  forceTimer.unref?.();
}

/**
 * Clean up any lingering detached descendants after a child process exits (Opus M9).
 */
export function terminateProcessGroup(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        // Ignore if taskkill cannot run or PID is already gone.
      });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Group already exited cleanly.
    }
  }, 1500);
  forceTimer.unref?.();
}

export function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      child.off("exit", finish);
      child.off("close", finish);
      child.off("error", finish);
      resolve();
    };
    timer = setTimeout(finish, Math.max(0, timeoutMs));
    timer.unref?.();
    child.once("exit", finish);
    child.once("close", finish);
    child.once("error", finish);
  });
}
