import type { ChildProcess } from "node:child_process";
import type { HarnessConfig, UserConfig } from "./user-config.ts";
import type { HarnessType } from "./types.ts";
import { resolveHarnessCommand } from "./backends/registry.ts";
import { spawnProcess, terminateChild } from "./process-utils.ts";
import { errorMessage } from "./util.ts";

export const PROBE_TIMEOUT_MS = 5000;

export interface HarnessProbeResult {
  id: string;
  type: HarnessType;
  displayName: string;
  enabled: boolean;
  installed: boolean;
  resolvedPath: string | null;
  version: string | null;
  error: string | null;
}

const STUB_SHIM_VERSION_RE =
  /was not found|run copilot in a terminal to install/i;

function runVersionCommand(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<{
  version: string | null;
  error: string | null;
  stubShim: boolean;
  spawnError: boolean;
}> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: {
      version: string | null;
      error: string | null;
      stubShim?: boolean;
      spawnError?: boolean;
    }): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // ignore stream teardown errors
      }
      resolve({
        version: result.version,
        error: result.error,
        stubShim: result.stubShim === true,
        spawnError: result.spawnError === true,
      });
    };

    try {
      child = spawnProcess([...command, "--version"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({ version: null, error: errorMessage(error), spawnError: true });
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 65536) stdout += chunk.slice(0, 65536 - stdout.length);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 65536) stderr += chunk.slice(0, 65536 - stderr.length);
    });
    child.once("error", (error) => {
      finish({ version: null, error: errorMessage(error), spawnError: true });
    });
    child.once("close", (code) => {
      const combined = `${stdout}\n${stderr}`.trim();
      if (code === 0) {
        const firstLine = combined
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        finish({
          version: firstLine ?? null,
          error: firstLine ? null : "Command produced no version output.",
        });
        return;
      }
      finish({
        version: null,
        error:
          combined.slice(0, 500) ||
          `--version exited with code ${code ?? "unknown"}.`,
        stubShim: code !== 0 && STUB_SHIM_VERSION_RE.test(combined),
      });
    });

    timer = setTimeout(() => {
      if (child) terminateChild(child);
      finish({
        version: null,
        error: `Timed out after ${Math.round(timeoutMs / 1000)}s.`,
      });
    }, timeoutMs);
    timer.unref?.();
  });
}

export async function probeHarness(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HarnessProbeResult> {
  const base = {
    id: harness.id,
    type: harness.type,
    displayName: harness.displayName,
    enabled: harness.enabled,
  };
  const mergedEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(harness.env ?? {}),
  };
  let resolved: {
    command: string[];
    resolvedPath: string;
    env?: Record<string, string>;
  };
  try {
    resolved = resolveHarnessCommand(harness, mergedEnv);
  } catch (error) {
    return {
      ...base,
      installed: false,
      resolvedPath: null,
      version: null,
      error: errorMessage(error),
    };
  }

  const spawnEnv = {
    ...mergedEnv,
    ...(resolved.env ?? {}),
    ...(harness.env ?? {}),
  };
  const versionResult = await runVersionCommand(resolved.command, spawnEnv);
  return {
    ...base,
    installed: !versionResult.stubShim && !versionResult.spawnError,
    resolvedPath: resolved.resolvedPath,
    version: versionResult.version,
    error: versionResult.error,
  };
}

export async function probeHarnesses(
  config: UserConfig,
  options: {
    harnessIds?: string[];
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<HarnessProbeResult[]> {
  const env = options.env ?? process.env;
  const requested = options.harnessIds;
  if (requested && requested.length > 0) {
    return Promise.all(
      requested.map(async (id) => {
        const harness = config.harnesses[id];
        if (!harness) {
          return {
            id,
            type: "custom" as HarnessType,
            displayName: id,
            enabled: false,
            installed: false,
            resolvedPath: null,
            version: null,
            error: `Unknown harness id '${id}'.`,
          };
        }
        return probeHarness(harness, env);
      }),
    );
  }
  return Promise.all(
    Object.values(config.harnesses).map((harness) => probeHarness(harness, env)),
  );
}
