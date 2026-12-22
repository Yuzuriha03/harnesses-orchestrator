import fs from "node:fs";
import os from "node:os";
import path from "node:path";

interface SignalRecord {
  job_id: string;
  status: string;
  terminal?: boolean;
  agent_name?: string | null;
  label?: string | null;
  backend?: string;
  model?: string;
  session_id?: string | null;
  worktree?: string | null;
  elapsed_seconds?: number;
  last_activity?: string;
  error?: string | null;
  server_pid?: number;
  updated_at_ms?: number;
}

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const TERMINAL_STATUSES = new Set(["done", "error", "cancelled"]);
const FALLBACK_POLL_MS = 1000;

function defaultLiveDir(): string {
  const override = process.env.HARNESSES_DATA_DIR?.trim();
  if (override) return path.join(path.resolve(override), "live");
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const pluginDataLive = path.join(
    home,
    ".gemini",
    "antigravity",
    "plugin_data",
    "harnesses-orchestrator",
    "live",
  );
  try {
    if (fs.statSync(pluginDataLive).isDirectory()) return pluginDataLive;
  } catch {
    // Directory does not exist; fall through to the default data dir.
  }
  return path.join(home, ".gemini", "harnesses-orchestrator", "live");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ESRCH";
  }
}

function parseArgs(argv: string[]): {
  dir: string;
  mode: "all" | "any";
  timeoutSeconds: number;
  failFastOnError: boolean;
  jobIds: string[];
} {
  let dir = defaultLiveDir();
  let mode: "all" | "any" = "all";
  let timeoutSeconds = 0;
  let failFastOnError = true;
  const jobIds: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && i + 1 < argv.length) {
      dir = path.resolve(argv[++i]);
      continue;
    }
    if (arg === "--mode" && i + 1 < argv.length) {
      const next = argv[++i];
      if (next !== "all" && next !== "any") {
        throw new Error(`Invalid --mode '${next}': expected 'all' or 'any'.`);
      }
      mode = next;
      continue;
    }
    if (arg === "--timeout" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --timeout value.`);
      }
      timeoutSeconds = Math.floor(parsed);
      continue;
    }
    if (arg === "--no-fail-fast") {
      failFastOnError = false;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node wait.mjs [--dir <liveDir>] [--mode all|any] [--timeout <sec>] [--no-fail-fast] <job_id> [...]\n" +
          "  --no-fail-fast  In --mode all, wait for all workers even if one fails (default: wake early on first failure).\n",
      );
      process.exit(0);
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    const id = arg.trim();
    if (!SAFE_JOB_ID_RE.test(id)) {
      throw new Error(`Invalid job_id: '${arg}'.`);
    }
    if (!jobIds.includes(id)) jobIds.push(id);
  }

  if (jobIds.length === 0) {
    throw new Error("At least one job_id is required.");
  }
  return { dir, mode, timeoutSeconds, failFastOnError, jobIds };
}

function readSignal(dir: string, jobId: string): SignalRecord | null {
  const filePath = path.join(dir, `${jobId}.json`);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as SignalRecord;
    if (!parsed || typeof parsed !== "object" || parsed.job_id !== jobId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isTerminal(rec: SignalRecord | null): boolean {
  if (!rec) return false;
  return rec.terminal === true || TERMINAL_STATUSES.has(rec.status);
}

function formatSummary(
  jobIds: string[],
  records: Map<string, SignalRecord | null>,
  timedOut: boolean,
  failedEarly = false,
): string {
  const lines: string[] = [];
  if (timedOut) {
    lines.push("Wait timed out before completion condition was met.");
  }
  if (failedEarly) {
    lines.push(
      "EARLY FAILURE ALERT: one or more workers failed (status error/lost) while sibling workers are still running. Recover or retry the failed worker(s) immediately instead of waiting for all siblings.",
    );
  }
  for (const id of jobIds) {
    const rec = records.get(id) ?? null;
    if (!rec) {
      lines.push(`- ${id}: [pending] no signal file yet`);
      continue;
    }
    const title = rec.agent_name || rec.label || id;
    const elapsed =
      typeof rec.elapsed_seconds === "number" ? `${rec.elapsed_seconds}s` : "?";
    const extras: string[] = [];
    if (rec.session_id) extras.push(`session_id=${rec.session_id}`);
    if (rec.worktree) extras.push(`worktree=${rec.worktree}`);
    const extraStr = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    const detail = rec.error || rec.last_activity || "";
    lines.push(
      `- ${title} (${id}) [${rec.status}] ${elapsed}${extraStr}${detail ? ` — ${detail}` : ""}`,
    );
  }
  if (failedEarly) {
    const activeIds = jobIds.filter(
      (id) => !isTerminal(records.get(id) ?? null),
    );
    lines.push(
      `Remaining active job_ids (still running; keep waiting on these after recovering failed workers): ${activeIds.join(", ")}`,
    );
  } else {
    lines.push(
      "Workers finished. Call CheckTasks or WaitTasks with these job_ids to retrieve full output.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function main(): void {
  let opts: ReturnType<typeof parseArgs>;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  fs.mkdirSync(opts.dir, { recursive: true });

  const evaluate = (): {
    satisfied: boolean;
    failedEarly: boolean;
    records: Map<string, SignalRecord | null>;
  } => {
    const records = new Map<string, SignalRecord | null>();
    let terminalCount = 0;
    let failedCount = 0;
    for (const id of opts.jobIds) {
      const rec = readSignal(opts.dir, id);
      if (
        rec &&
        !isTerminal(rec) &&
        typeof rec.server_pid === "number" &&
        Number.isInteger(rec.server_pid) &&
        rec.server_pid > 0 &&
        rec.server_pid !== process.pid &&
        !isProcessAlive(rec.server_pid)
      ) {
        rec.status = "lost";
        rec.error = "Owning MCP server process exited unexpectedly";
        rec.terminal = true;
      }
      records.set(id, rec);
      if (isTerminal(rec)) terminalCount += 1;
      if (rec && (rec.status === "error" || rec.status === "lost")) {
        failedCount += 1;
      }
    }
    const failedEarly =
      opts.mode === "all" &&
      opts.failFastOnError &&
      failedCount > 0 &&
      terminalCount < opts.jobIds.length;
    const satisfied =
      opts.mode === "any"
        ? terminalCount > 0
        : terminalCount === opts.jobIds.length || failedEarly;
    return { satisfied, failedEarly, records };
  };

  const initial = evaluate();
  if (initial.satisfied) {
    process.stdout.write(
      formatSummary(opts.jobIds, initial.records, false, initial.failedEarly),
    );
    process.exit(0);
  }

  let settled = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let watcher: fs.FSWatcher | null = null;

  const cleanup = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (fallbackTimer) {
      clearInterval(fallbackTimer);
      fallbackTimer = null;
    }
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore watcher close errors.
      }
      watcher = null;
    }
  };

  const finish = (
    code: number,
    records: Map<string, SignalRecord | null>,
    timedOut: boolean,
    failedEarly = false,
  ): void => {
    if (settled) return;
    settled = true;
    cleanup();
    process.stdout.write(
      formatSummary(opts.jobIds, records, timedOut, failedEarly),
    );
    process.exit(code);
  };

  const checkNow = (): void => {
    if (settled) return;
    const { satisfied, records, failedEarly } = evaluate();
    if (satisfied) {
      finish(0, records, false, failedEarly);
    }
  };

  const scheduleCheck = (): void => {
    if (settled || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkNow();
    }, 25);
  };

  try {
    watcher = fs.watch(opts.dir, { persistent: true }, () => {
      scheduleCheck();
    });
    watcher.on("error", () => {
      // Fallback interval continues checking.
    });
  } catch {
    // Fallback interval handles environments without fs.watch.
  }

  fallbackTimer = setInterval(checkNow, FALLBACK_POLL_MS);

  if (opts.timeoutSeconds > 0) {
    deadlineTimer = setTimeout(() => {
      const { records } = evaluate();
      finish(2, records, true);
    }, opts.timeoutSeconds * 1000);
  }

  process.on("SIGINT", () => {
    if (settled) return;
    settled = true;
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    if (settled) return;
    settled = true;
    cleanup();
    process.exit(143);
  });
}

main();
