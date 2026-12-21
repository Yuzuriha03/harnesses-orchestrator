import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { Job } from "./jobs.ts";
import type { PreparedRun, RunOutcome, TokenUsage } from "./types.ts";
import { PiStreamParser } from "./backends/pi.ts";
import { CodexStreamParser } from "./backends/codex.ts";
import { ClaudeStreamParser } from "./backends/claude.ts";
import { GeminiStreamParser } from "./backends/gemini.ts";
import { OpenCodeStreamParser } from "./backends/opencode.ts";
import { DshStreamParser, buildDshOverlayYaml } from "./backends/dsh.ts";
import { CopilotStreamParser } from "./backends/copilot.ts";
import { CursorStreamParser } from "./backends/cursor.ts";
import { QwenStreamParser } from "./backends/qwen.ts";
import { KimiStreamParser } from "./backends/kimi.ts";
import { DroidStreamParser } from "./backends/droid.ts";
import { AmpStreamParser } from "./backends/amp.ts";
import { GooseStreamParser } from "./backends/goose.ts";
import {
  AcpSessionDriver,
  type AcpDriverResult,
} from "./backends/acp.ts";
import { CustomStreamParser, TextStreamParser } from "./backends/custom.ts";
import { spawnProcess, terminateChild, waitForChildExit } from "./process-utils.ts";
import { MAX_STDERR_TAIL_CHARS, PERSISTENT_TIMEOUT_SECONDS } from "./config.ts";
import { errorMessage } from "./util.ts";

const PIPE_CLOSE_GRACE_MS = 500;
const ACP_DONE_GRACE_MS = 250;
const ACTIVE_EXTEND_WINDOW_MS = 300_000;
const ACTIVE_EXTEND_SLICE_MS = 300_000;

interface ParserLike {
  finalMessage: string;
  hasTerminalResult?: boolean;
  error: string;
  usage?: TokenUsage | null;
  feedLine(line: string): void;
  finalize(): void;
}

function cleanupTempDir(dir: string | null): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failures
  }
}

interface LineReader {
  flush(): void;
  stop(): void;
}

/**
 * LF-only incremental UTF-8 line framing. Node's readline also treats U+2028
 * and U+2029 as line separators, which can corrupt valid JSON strings.
 */
function attachLineReader(
  stream: Readable,
  onLine: (line: string) => void,
): LineReader {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let ended = false;

  const emit = (raw: string): void => {
    onLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  };

  const drainLines = (): void => {
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      emit(line);
      index = buffer.indexOf("\n");
    }
  };

  const flush = (): void => {
    if (ended) return;
    ended = true;
    buffer += decoder.end();
    drainLines();
    if (buffer.length > 0) {
      const rest = buffer;
      buffer = "";
      emit(rest);
    }
  };

  const onData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainLines();
  };

  const onEnd = (): void => {
    flush();
  };

  stream.on("data", onData);
  stream.on("end", onEnd);

  return {
    flush,
    stop() {
      stream.off("data", onData);
      stream.off("end", onEnd);
    },
  };
}

function createParser(prep: PreparedRun, job: Job): ParserLike {
  switch (prep.backend) {
    case "pi":
      return new PiStreamParser(job);
    case "codex":
      return new CodexStreamParser(job);
    case "claude":
      return new ClaudeStreamParser(job);
    case "gemini":
      return new GeminiStreamParser(job);
    case "opencode":
      return new OpenCodeStreamParser(job);
    case "dsh":
      return new DshStreamParser(job);
    case "copilot":
      return new CopilotStreamParser(job);
    case "cursor":
      return new CursorStreamParser(job);
    case "qwen":
      return new QwenStreamParser(job);
    case "kimi":
      return new KimiStreamParser(job);
    case "droid":
      return new DroidStreamParser(job);
    case "amp":
      return new AmpStreamParser(job);
    case "goose":
      return new GooseStreamParser(job);
    case "acp":
      return new TextStreamParser(job);
    case "custom":
      return prep.outputMode === "text"
        ? new TextStreamParser(job)
        : new CustomStreamParser(job);
    default:
      return new TextStreamParser(job);
  }
}

function labelFor(prep: PreparedRun): string {
  if (prep.harness_name?.trim()) return prep.harness_name.trim();
  switch (prep.backend) {
    case "pi":
      return "Pi";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "opencode":
      return "OpenCode";
    case "dsh":
      return "DeepSeek Harness";
    case "copilot":
      return "Copilot";
    case "cursor":
      return "Cursor";
    case "qwen":
      return "Qwen";
    case "kimi":
      return "Kimi";
    case "droid":
      return "Droid";
    case "amp":
      return "Amp";
    case "goose":
      return "Goose";
    case "acp":
      return "ACP";
    case "custom":
      return "Custom";
    default:
      return String(prep.backend);
  }
}

function runAcpJob(
  job: Job,
  prep: PreparedRun,
  spawnEnv: NodeJS.ProcessEnv,
): Promise<RunOutcome> {
  const label = labelFor(prep);
  if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
    return Promise.resolve({
      finalOutput: job.final_output,
      error: job.error ?? "Cancelled.",
      isError: true,
      exitCode: null,
    });
  }
  let command: string[];
  try {
    command = prep.createCommand(null);
  } catch (error) {
    return Promise.resolve({
      finalOutput: null,
      error: errorMessage(error),
      isError: true,
      exitCode: null,
    });
  }

  return new Promise<RunOutcome>((resolve) => {
    let settled = false;
    let boundaryCompleting = false;
    let timedOut = false;
    let idleTimedOut = false;
    let effectiveTimeoutSeconds = prep.timeoutSeconds;
    let stderrTail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let outReader: LineReader | null = null;
    let errReader: LineReader | null = null;
    let child: ChildProcess | null = null;
    let driver: AcpSessionDriver | null = null;
    let doneResult: AcpDriverResult | null = null;
    let stdinClosed = false;
    let cancelling = false;
    let abortHandler: (() => void) | null = null;
    let observedExitCode: number | null | undefined;

    const clearIdleTimer = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearIdleTimer();
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (abortHandler) {
        try {
          job.cancelSignal.removeEventListener("abort", abortHandler);
        } catch {
          // ignore abort listener teardown failures
        }
        abortHandler = null;
      }
      outReader?.stop();
      outReader = null;
      errReader?.stop();
      errReader = null;
      try {
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // ignore stream teardown failures
      }
    };

    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const endStdin = (): void => {
      if (stdinClosed) return;
      stdinClosed = true;
      const stdin = child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      try {
        stdin.end();
      } catch {
        // ignore stdin teardown failures
      }
    };

    const sendMessage = (msg: Record<string, unknown>): void => {
      const stdin = child?.stdin;
      if (!stdin || stdinClosed || stdin.destroyed || stdin.writableEnded) {
        return;
      }
      try {
        stdin.write(`${JSON.stringify(msg)}\n`);
      } catch {
        // Ignore EPIPE and write failures when the ACP server exits early.
      }
    };

    const finishCancelled = (exitCode: number | null): void => {
      if (settled || cancelling) return;
      cancelling = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearIdleTimer();
      try {
        driver?.cancel();
      } catch {
        // ignore cancel write failures
      }
      endStdin();
      const complete = (): void => {
        if (settled) return;
        if (child) terminateChild(child);
        const finalMessage =
          driver?.finalMessage.trim() || job.final_output || null;
        finish({
          finalOutput: finalMessage,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: exitCode ?? child?.exitCode ?? null,
        });
      };
      if (
        child &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        // Give the ACP server a brief moment to receive session/cancel before
        // terminating the process tree, while still finishing promptly.
        const cancelTimer = setTimeout(() => {
          if (graceTimer === cancelTimer) graceTimer = null;
          complete();
        }, 30);
        cancelTimer.unref?.();
        graceTimer = cancelTimer;
        child.once("exit", () => {
          if (graceTimer === cancelTimer) {
            clearTimeout(cancelTimer);
            graceTimer = null;
          }
          complete();
        });
        return;
      }
      complete();
    };

    const finishFromDone = (exitCode: number | null): void => {
      if (settled || !doneResult) return;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearIdleTimer();
      if (doneResult.usage) job.setUsage(doneResult.usage);
      const finalMessage = (doneResult.finalMessage ?? "").trim();
      let errorDetail = "";
      if (doneResult.error && doneResult.error.trim()) {
        errorDetail = doneResult.error.trim();
      } else if (!finalMessage) {
        errorDetail =
          stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || "No final message.";
      }
      const failed = Boolean(errorDetail);
      if (
        failed &&
        job.status === "running" &&
        !(doneResult.error && doneResult.error.trim())
      ) {
        job.addEvent("error", `${label} error`, errorDetail);
      }
      finish({
        finalOutput: finalMessage || job.final_output || null,
        error: failed ? errorDetail : null,
        isError: failed,
        exitCode,
      });
    };

    const completeFromExit = (code: number | null): void => {
      if (settled || boundaryCompleting) return;
      outReader?.flush();
      errReader?.flush();
      if (settled) return;
      if (doneResult) {
        if (job.status === "cancelled" || job.cancelled || cancelling) {
          finishCancelled(code);
        } else {
          finishFromDone(code);
        }
        return;
      }
      if (job.status === "cancelled" || job.cancelled || cancelling) {
        finishCancelled(code);
        return;
      }
      driver?.finalize();
      const finalMessage = (driver?.finalMessage ?? "").trim();
      const driverError = (driver?.error ?? "").trim();
      let errorDetail = "";
      if (idleTimedOut) {
        errorDetail = `${label} stalled with no output for ${prep.idleTimeoutSeconds}s.`;
      } else if (timedOut) {
        errorDetail = `${label} timed out after ${effectiveTimeoutSeconds}s.`;
      } else if (driverError) {
        errorDetail = driverError;
      } else if (code !== 0) {
        errorDetail =
          stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) ||
          `${label} exited with code ${code ?? "unknown"}.`;
      } else if (!finalMessage) {
        errorDetail =
          stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || "No final message.";
      }
      const failed = Boolean(errorDetail);
      if (failed && job.status === "running" && !driverError && !timedOut) {
        job.addEvent("error", `${label} error`, errorDetail);
      }
      finish({
        finalOutput: finalMessage || null,
        error: failed ? errorDetail : null,
        isError: failed,
        exitCode: code,
      });
    };

    const handleDone = (result: AcpDriverResult): void => {
      if (settled || doneResult) return;
      doneResult = result;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearIdleTimer();
      endStdin();
      if (
        job.status === "cancelled" ||
        job.cancelled ||
        cancelling
      ) {
        finishCancelled(child?.exitCode ?? null);
        return;
      }
      if (
        child &&
        (child.exitCode !== null || child.signalCode !== null)
      ) {
        completeFromExit(child.exitCode);
        return;
      }
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (settled) return;
        if (child) terminateChild(child);
        // Wait briefly for the terminated server to exit before resolving.
        graceTimer = setTimeout(() => {
          graceTimer = null;
          finishFromDone(child?.exitCode ?? null);
        }, PIPE_CLOSE_GRACE_MS);
        graceTimer.unref?.();
      }, ACP_DONE_GRACE_MS);
      graceTimer.unref?.();
    };

    const resetIdleTimer = (): void => {
      if (settled || doneResult) return;
      if (!prep.idleTimeoutSeconds || prep.idleTimeoutSeconds <= 0) return;
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (settled || doneResult) return;
        if (job.status === "cancelled" || job.cancelled) {
          finishCancelled(child?.exitCode ?? null);
          return;
        }
        try {
          driver?.cancel();
        } catch {
          // ignore cancel write failures
        }
        endStdin();
        if (child) terminateChild(child);
        idleTimedOut = true;
        const message = `${label} stalled with no output for ${prep.idleTimeoutSeconds}s.`;
        if (job.status === "running") {
          job.addEvent("error", "Idle timeout", message);
        }
        finish({
          finalOutput: driver?.finalMessage.trim() || job.final_output || null,
          error: message,
          isError: true,
          exitCode: child?.exitCode ?? null,
        });
      }, prep.idleTimeoutSeconds * 1000);
      idleTimer.unref?.();
    };

    try {
      if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
        finishCancelled(null);
        return;
      }
      child = spawnProcess(command, {
        cwd: prep.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const detail = `Failed to start ${label} CLI: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null,
      });
      return;
    }

    job.setChild(child);
    child.stdin?.on("error", () => {
      // Ignore EPIPE when the ACP server exits before reading all stdin.
    });

    driver = new AcpSessionDriver({
      sink: job,
      prompt: prep.prompt,
      cwd: prep.cwd,
      sandbox: prep.sandbox,
      model: prep.model,
      resumeSessionId: prep.resumeSessionId,
      sendMessage,
      onDone: handleDone,
    });

    const runStartedAtMs = Date.now();
    let lastOutputAtMs = 0;

    const noteOutputActivity = (): void => {
      lastOutputAtMs = Date.now();
      resetIdleTimer();
    };

    if (child.stdout) {
      child.stdout.on("data", noteOutputActivity);
      outReader = attachLineReader(child.stdout, (line) => {
        if (settled) return;
        if (job.status === "cancelled" || job.cancelled) {
          finishCancelled(child?.exitCode ?? null);
          return;
        }
        try {
          driver?.feedLine(line);
        } catch (error) {
          job.addEvent("error", "Parse error", errorMessage(error));
        }
      });
    }

    if (child.stderr) {
      child.stderr.on("data", noteOutputActivity);
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrTail = (stderrTail + line + "\n").slice(-MAX_STDERR_TAIL_CHARS);
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }

    const activeTimeoutCapMs =
      Math.max(prep.timeoutSeconds, PERSISTENT_TIMEOUT_SECONDS || 3600) * 1000;
    const scheduleAcpWallTimeout = (delayMs: number): void => {
      if (delayMs <= 0) return;
      timer = setTimeout(() => {
        timer = null;
        if (settled || doneResult) return;
        if (job.status === "cancelled" || job.cancelled) {
          finishCancelled(child?.exitCode ?? null);
          return;
        }
        const nowMs = Date.now();
        const elapsedMs = nowMs - runStartedAtMs;
        const recentlyActive =
          lastOutputAtMs > 0 && nowMs - lastOutputAtMs < ACTIVE_EXTEND_WINDOW_MS;
        if (
          prep.explicitTimeout === false &&
          recentlyActive &&
          elapsedMs < activeTimeoutCapMs
        ) {
          const sliceMs = Math.min(
            ACTIVE_EXTEND_SLICE_MS,
            Math.max(1000, activeTimeoutCapMs - elapsedMs),
          );
          if (job.status === "running") {
            const idleAgoSec = Math.max(
              0,
              Math.round((nowMs - lastOutputAtMs) / 1000),
            );
            job.addEvent(
              "status",
              "Timeout extended",
              `Worker is still active (last output ${idleAgoSec}s ago); extending timeout by ${Math.round(sliceMs / 1000)}s.`,
            );
          }
          scheduleAcpWallTimeout(sliceMs);
          return;
        }
        try {
          driver?.cancel();
        } catch {
          // ignore cancel write failures
        }
        endStdin();
        if (child) terminateChild(child);
        timedOut = true;
        const totalSec = Math.max(prep.timeoutSeconds, Math.round(elapsedMs / 1000));
        const message = `${label} timed out after ${totalSec}s.`;
        if (job.status === "running") {
          job.addEvent("error", "Timeout", message);
        }
        finish({
          finalOutput: driver?.finalMessage.trim() || job.final_output || null,
          error: message,
          isError: true,
          exitCode: child?.exitCode ?? null,
        });
      }, delayMs);
      timer.unref?.();
    };
    if (prep.timeoutSeconds > 0) {
      scheduleAcpWallTimeout(prep.timeoutSeconds * 1000);
    }

    resetIdleTimer();

    abortHandler = (): void => {
      finishCancelled(child?.exitCode ?? null);
    };
    try {
      job.cancelSignal.addEventListener("abort", abortHandler, { once: true });
    } catch {
      // ignore abort listener registration failures
    }

    child.once("error", (error) => {
      const detail = `Failed to start ${label} CLI: ${error.message}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: job.final_output,
        error: detail,
        isError: true,
        exitCode: null,
      });
    });

    child.once("exit", (code) => {
      observedExitCode = code;
      if (settled) return;
      if (doneResult) {
        completeFromExit(code);
        return;
      }
      if (job.status === "cancelled" || job.cancelled || cancelling) {
        finishCancelled(code);
        return;
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          graceTimer = null;
          completeFromExit(observedExitCode ?? null);
        }, PIPE_CLOSE_GRACE_MS);
        graceTimer.unref?.();
      }
    });

    child.once("close", (code) => {
      if (settled) return;
      completeFromExit(code ?? observedExitCode ?? null);
    });

    if (job.cancelSignal.aborted) {
      finishCancelled(child.exitCode);
      return;
    }

    try {
      driver.start();
    } catch (error) {
      const detail = `Failed to start ${label} ACP session: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} ACP error`, detail);
      }
      endStdin();
      terminateChild(child);
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null,
      });
    }
  });
}

export function runPreparedJob(
  job: Job,
  prep: PreparedRun,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunOutcome> {
  let outDir: string | null = null;
  let outFile: string | null = null;
  const spawnEnv = prep.envOverrides
    ? { ...env, ...prep.envOverrides }
    : env;

  if (prep.backend === "acp") {
    return runAcpJob(job, prep, spawnEnv);
  }

  if (prep.backend === "codex") {
    try {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "harnesses-codex-"));
      outFile = path.join(outDir, "last-message.txt");
    } catch (error) {
      return Promise.resolve({
        finalOutput: null,
        error: `Failed to create Codex temp output file: ${errorMessage(error)}`,
        isError: true,
        exitCode: null,
      });
    }
  } else if (prep.backend === "dsh") {
    try {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "harnesses-dsh-"));
      outFile = path.join(outDir, "cordis.patch.yml");
      const overlay = buildDshOverlayYaml({
        model: prep.model,
        effort: prep.reasoning_effort,
        env: spawnEnv,
        inheritLocalCredentials: prep.inheritLocalCredentials === true,
        inheritDesktopProviders: prep.inheritDesktopProviders === true,
      });
      fs.writeFileSync(outFile, overlay, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      try {
        fs.chmodSync(outFile, 0o600);
      } catch {
        // Best-effort on platforms without POSIX permission bits.
      }
    } catch (error) {
      cleanupTempDir(outDir);
      outDir = null;
      return Promise.resolve({
        finalOutput: null,
        error: `Failed to create DeepSeek Harness temp patch file: ${errorMessage(error)}`,
        isError: true,
        exitCode: null,
      });
    }
  }

  let command: string[];
  try {
    command = prep.createCommand(outFile);
  } catch (error) {
    cleanupTempDir(outDir);
    return Promise.resolve({
      finalOutput: null,
      error: errorMessage(error),
      isError: true,
      exitCode: null,
    });
  }

  const label = labelFor(prep);
  if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
    cleanupTempDir(outDir);
    return Promise.resolve({
      finalOutput: job.final_output,
      error: job.error ?? "Cancelled.",
      isError: true,
      exitCode: null,
    });
  }
  const parser = createParser(prep, job);

  return new Promise<RunOutcome>((resolve) => {
    let settled = false;
    let boundaryCompleting = false;
    let timedOut = false;
    let idleTimedOut = false;
    let effectiveTimeoutSeconds = prep.timeoutSeconds;
    let stderrTail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let abortHandler: (() => void) | null = null;
    let outReader: LineReader | null = null;
    let errReader: LineReader | null = null;
    let child: ChildProcess | null = null;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      if (abortHandler) {
        try {
          job.cancelSignal.removeEventListener("abort", abortHandler);
        } catch {
          // ignore abort listener teardown failures
        }
        abortHandler = null;
      }
      outReader?.stop();
      outReader = null;
      errReader?.stop();
      errReader = null;
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // ignore stream teardown failures
      }
      cleanupTempDir(outDir);
    };

    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const completedOutputAtBoundary = (): {
      completed: boolean;
      finalOutput: string | null;
    } => {
      outReader?.flush();
      errReader?.flush();
      parser.finalize();
      if (parser.usage) job.setUsage(parser.usage);

      let fileMessage = "";
      if (outFile && prep.backend === "codex") {
        try {
          fileMessage = fs.readFileSync(outFile, "utf8").trim();
        } catch {
          // Output file may not have been created yet.
        }
      }
      const parserMessage = parser.finalMessage.trim();
      const hasCompletedParserResult =
        parser.hasTerminalResult === true && parserMessage.length > 0;
      const hasCodexFileMessage =
        prep.backend === "codex" && fileMessage.length > 0;
      return {
        completed:
          !parser.error &&
          (hasCompletedParserResult || hasCodexFileMessage),
        finalOutput:
          parserMessage || fileMessage || job.final_output || null,
      };
    };

    const clearIdleTimer = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const onIdleTimeout = (): void => {
      if (settled) return;
      idleTimer = null;
      if (job.status === "cancelled" || job.cancelled) return;
      const boundary = completedOutputAtBoundary();
      if (boundary.completed) {
        boundaryCompleting = true;
        if (job.status === "running") {
          job.addEvent(
            "status",
            "Completed at idle check",
            "Worker already produced final output; finishing cleanly.",
          );
        }
        const exitCode = child?.exitCode ?? 0;
        const activeChild = child;
        if (activeChild) terminateChild(activeChild);
        void (activeChild
          ? waitForChildExit(activeChild, 2500)
          : Promise.resolve()
        ).then(() => {
          finish({
            finalOutput: boundary.finalOutput,
            error: null,
            isError: false,
            exitCode,
          });
        });
        return;
      }
      boundaryCompleting = true;
      idleTimedOut = true;
      const message = `${label} stalled with no output for ${prep.idleTimeoutSeconds}s.`;
      if (job.status === "running") {
        job.addEvent("error", "Idle timeout", message);
      }
      const activeChild = child;
      if (activeChild) terminateChild(activeChild);
      void (activeChild
        ? waitForChildExit(activeChild, 2500)
        : Promise.resolve()
      ).then(() => {
        finish({
          finalOutput: job.final_output,
          error: message,
          isError: true,
          exitCode: activeChild?.exitCode ?? null,
        });
      });
    };

    const resetIdleTimer = (): void => {
      if (settled) return;
      if (!prep.idleTimeoutSeconds || prep.idleTimeoutSeconds <= 0) return;
      clearIdleTimer();
      idleTimer = setTimeout(
        onIdleTimeout,
        prep.idleTimeoutSeconds * 1000,
      );
      idleTimer.unref?.();
    };

    const completeFromExit = (code: number | null): void => {
      if (settled || boundaryCompleting) return;
      if (job.status === "cancelled" || job.cancelled) {
        finish({
          finalOutput: job.final_output,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: code,
        });
        return;
      }

      outReader?.flush();
      errReader?.flush();
      parser.finalize();
      if (parser.usage) job.setUsage(parser.usage);

      let fileMessage = "";
      if (outFile && prep.backend === "codex") {
        try {
          fileMessage = fs.readFileSync(outFile, "utf8").trim();
        } catch {
          // -o file may not exist when Codex failed early
        }
      }

      let finalMessage = parser.finalMessage.trim();
      if (!finalMessage && fileMessage) {
        finalMessage = fileMessage;
        if (job.status === "running") {
          job.addEvent("message", "Final message", finalMessage);
        }
      }

      // A transient Codex retry error should not fail a clean final turn.
      if (
        prep.backend === "codex" &&
        code === 0 &&
        finalMessage &&
        parser instanceof CodexStreamParser &&
        parser.hasRecoverableError()
      ) {
        parser.clearError();
      }

      let errorDetail = "";
      if (idleTimedOut) {
        errorDetail = `${label} stalled with no output for ${prep.idleTimeoutSeconds}s.`;
      } else if (timedOut) {
        errorDetail = `${label} timed out after ${effectiveTimeoutSeconds}s.`;
      } else if (parser.error) {
        errorDetail = parser.error;
      } else if (code !== 0) {
        errorDetail =
          stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) ||
          `${label} exited with code ${code ?? "unknown"}.`;
      } else if (!finalMessage) {
        errorDetail =
          stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || "No final message.";
      }

      const failed =
        idleTimedOut ||
        timedOut ||
        code !== 0 ||
        Boolean(parser.error) ||
        !finalMessage;

      if (failed && job.status === "running") {
        if (!parser.error && !timedOut) {
          job.addEvent("error", `${label} error`, errorDetail || "Worker failed.");
        }
      }

      finish({
        finalOutput: finalMessage || null,
        error: failed ? errorDetail || "Worker failed." : null,
        isError: failed,
        exitCode: code,
      });
    };

    abortHandler = (): void => {
      if (settled) return;
      if (child) terminateChild(child);
      if (!cancelGraceTimer) {
        cancelGraceTimer = setTimeout(() => {
          cancelGraceTimer = null;
          if (settled) return;
          finish({
            finalOutput: job.final_output,
            error: job.error ?? "Cancelled.",
            isError: true,
            exitCode: child?.exitCode ?? null,
          });
        }, 2500);
        cancelGraceTimer.unref?.();
      }
    };
    job.cancelSignal.addEventListener("abort", abortHandler, { once: true });

    try {
      if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
        finish({
          finalOutput: job.final_output,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: null,
        });
        return;
      }
      child = spawnProcess(command, {
        cwd: prep.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const detail = `Failed to start ${label} CLI: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null,
      });
      return;
    }

    job.setChild(child);
    child.stdin?.on("error", () => {
      // Ignore EPIPE when the child exits before reading all stdin.
    });
    try {
      if (prep.promptMode === "arg") {
        child.stdin?.end();
      } else {
        child.stdin?.end(prep.prompt, "utf8");
      }
    } catch {
      // ignore stdin write failures; close/error events will report them
    }

    const runStartedAtMs = Date.now();
    let lastOutputAtMs = 0;

    const noteOutputActivity = (): void => {
      lastOutputAtMs = Date.now();
      resetIdleTimer();
    };

    const activeTimeoutCapMs =
      Math.max(prep.timeoutSeconds, PERSISTENT_TIMEOUT_SECONDS || 3600) * 1000;
    const scheduleWallTimeout = (delayMs: number): void => {
      if (delayMs <= 0) return;
      timer = setTimeout(() => {
        timer = null;
        if (settled || boundaryCompleting) return;
        if (job.status === "cancelled" || job.cancelled) return;

        // For default (non-explicit) timeouts, check activity BEFORE flushing
        // stream readers so live workers keep streaming cleanly without being
        // killed or having their line readers ended prematurely.
        const nowMs = Date.now();
        const elapsedMs = nowMs - runStartedAtMs;
        const recentlyActive =
          lastOutputAtMs > 0 && nowMs - lastOutputAtMs < ACTIVE_EXTEND_WINDOW_MS;
        if (
          prep.explicitTimeout === false &&
          recentlyActive &&
          elapsedMs < activeTimeoutCapMs &&
          parser.hasTerminalResult !== true
        ) {
          const sliceMs = Math.min(
            ACTIVE_EXTEND_SLICE_MS,
            Math.max(1000, activeTimeoutCapMs - elapsedMs),
          );
          effectiveTimeoutSeconds = Math.round((elapsedMs + sliceMs) / 1000);
          if (job.status === "running") {
            const idleAgoSec = Math.max(
              0,
              Math.round((nowMs - lastOutputAtMs) / 1000),
            );
            job.addEvent(
              "status",
              "Timeout extended",
              `Worker is still active (last output ${idleAgoSec}s ago); extending timeout by ${Math.round(sliceMs / 1000)}s.`,
            );
          }
          scheduleWallTimeout(sliceMs);
          return;
        }

        // Check whether the worker already emitted a true terminal completion
        // event (never treat mid-turn assistant text before tool calls as done).
        const boundary = completedOutputAtBoundary();
        if (boundary.completed) {
          boundaryCompleting = true;
          if (job.status === "running") {
            job.addEvent(
              "status",
              "Completed at timeout check",
              "Worker already produced final output; finishing cleanly.",
            );
          }
          const exitCode = child?.exitCode ?? 0;
          const activeChild = child;
          if (activeChild) terminateChild(activeChild);
          void (activeChild
            ? waitForChildExit(activeChild, 2500)
            : Promise.resolve()
          ).then(() => {
            finish({
              finalOutput: boundary.finalOutput,
              error: null,
              isError: false,
              exitCode,
            });
          });
          return;
        }

        timedOut = true;
        effectiveTimeoutSeconds = Math.max(
          prep.timeoutSeconds,
          Math.round(elapsedMs / 1000),
        );
        if (job.status === "running") {
          job.addEvent(
            "error",
            "Timeout",
            `${label} timed out after ${effectiveTimeoutSeconds}s.`,
          );
        }
        const activeChild = child;
        if (activeChild) terminateChild(activeChild);
        if (!cancelGraceTimer) {
          cancelGraceTimer = setTimeout(() => {
            cancelGraceTimer = null;
            if (settled) return;
            completeFromExit(activeChild?.exitCode ?? null);
          }, 2500);
          cancelGraceTimer.unref?.();
        }
      }, delayMs);
      timer.unref?.();
    };
    if (prep.timeoutSeconds > 0) {
      scheduleWallTimeout(prep.timeoutSeconds * 1000);
    }

    if (child.stdout) {
      child.stdout.on("data", noteOutputActivity);
      outReader = attachLineReader(child.stdout, (line) => {
        if (job.status !== "running") return;
        try {
          parser.feedLine(line);
        } catch (error) {
          job.addEvent("error", "Parse error", errorMessage(error));
        }
      });
    }

    if (child.stderr) {
      child.stderr.on("data", noteOutputActivity);
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrTail = (stderrTail + line + "\n").slice(-MAX_STDERR_TAIL_CHARS);
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }

    resetIdleTimer();

    let observedExitCode: number | null | undefined;
    child.once("error", (error) => {
      const detail = `Failed to start ${label} CLI: ${error.message}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: job.final_output,
        error: detail,
        isError: true,
        exitCode: null,
      });
    });

    child.once("exit", (code) => {
      observedExitCode = code;
      if (settled || closeGraceTimer) return;
      if (job.status === "cancelled" || job.cancelled) {
        // Deterministically clean up temp dirs when cancelled/shutdown even if
        // an orphaned grandchild keeps stdout/stderr pipes open.
        completeFromExit(code);
        return;
      }
      closeGraceTimer = setTimeout(() => {
        closeGraceTimer = null;
        completeFromExit(observedExitCode ?? null);
      }, PIPE_CLOSE_GRACE_MS);
      closeGraceTimer.unref?.();
    });

    child.once("close", (code) => {
      if (settled) return;
      completeFromExit(code ?? observedExitCode ?? null);
    });
  });
}
