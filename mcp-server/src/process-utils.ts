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

/**
 * Resolve npm-generated .cmd/.bat shims to `node <entry.js>` when possible.
 * Returns the full command (node + entry + args) or null when not an npm shim.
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
    if (resolvedShim) {
      const [nodeExe, entry, ...rest] = resolvedShim;
      return spawn(nodeExe as string, [entry as string, ...rest], options);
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
