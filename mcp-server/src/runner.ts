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
import { CustomStreamParser, TextStreamParser } from "./backends/custom.ts";
import { spawnProcess, terminateChild } from "./process-utils.ts";
import { MAX_STDERR_TAIL_CHARS } from "./config.ts";
import { errorMessage } from "./util.ts";

const PIPE_CLOSE_GRACE_MS = 500;

interface ParserLike {
  finalMessage: string;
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
    case "custom":
      return "Custom";
    default:
      return String(prep.backend);
  }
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
  const parser = createParser(prep, job);

  return new Promise<RunOutcome>((resolve) => {
    let settled = false;
    let timedOut = false;
    let idleTimedOut = false;
    let stderrTail = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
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
      const hasCodexFileMessage =
        prep.backend === "codex" && fileMessage.length > 0;
      return {
        completed:
          !parser.error &&
          (parserMessage.length > 0 || hasCodexFileMessage),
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
        if (job.status === "running") {
          job.addEvent(
            "status",
            "Completed at idle check",
            "Worker already produced final output; finishing cleanly.",
          );
        }
        const exitCode = child?.exitCode ?? 0;
        if (child) terminateChild(child);
        finish({
          finalOutput: boundary.finalOutput,
          error: null,
          isError: false,
          exitCode,
        });
        return;
      }
      idleTimedOut = true;
      const message = `${label} stalled with no output for ${prep.idleTimeoutSeconds}s.`;
      if (job.status === "running") {
        job.addEvent("error", "Idle timeout", message);
      }
      if (child) terminateChild(child);
      finish({
        finalOutput: job.final_output,
        error: message,
        isError: true,
        exitCode: child?.exitCode ?? null,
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
      if (settled) return;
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
        errorDetail = `${label} timed out after ${prep.timeoutSeconds}s.`;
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

    try {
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

    timer = setTimeout(() => {
      // Flush buffered output and check whether the worker already produced
      // its final result before treating the timeout as a failure.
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
      const hasCodexFileMessage =
        prep.backend === "codex" && fileMessage.length > 0;
      const completedAtTimeoutCheck =
        !parser.error &&
        (parserMessage.length > 0 || hasCodexFileMessage);

      if (completedAtTimeoutCheck) {
        const finalOutput =
          parserMessage || fileMessage || job.final_output || null;
        if (job.status === "running") {
          job.addEvent(
            "status",
            "Completed at timeout check",
            "Worker already produced final output; finishing cleanly.",
          );
        }
        const exitCode = child?.exitCode ?? 0;
        if (child) terminateChild(child);
        finish({
          finalOutput,
          error: null,
          isError: false,
          exitCode,
        });
        return;
      }

      timedOut = true;
      if (job.status === "running") {
        job.addEvent(
          "error",
          "Timeout",
          `${label} timed out after ${prep.timeoutSeconds}s.`,
        );
      }
      if (child) terminateChild(child);
    }, prep.timeoutSeconds * 1000);
    timer.unref?.();

    if (child.stdout) {
      child.stdout.on("data", resetIdleTimer);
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
      child.stderr.on("data", resetIdleTimer);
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
