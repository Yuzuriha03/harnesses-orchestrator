import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { Job } from "./jobs.ts";
import type { CollabAttemptBinding, CollabAttemptTransport, PreparedRun, RunOutcome, TokenUsage } from "./types.ts";
import { qualifyCollabHarness, resolveCollabNodeExecutable, resolveCollabScriptPath } from "./exec.ts";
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
  acpSetupTimeoutMs,
  AcpSessionDriver,
  type AcpDriverResult,
} from "./backends/acp.ts";
import { CustomStreamParser, TextStreamParser } from "./backends/custom.ts";
import {
  spawnProcess,
  terminateChild,
  terminateProcessGroup,
} from "./process-utils.ts";
import { errorMessage } from "./util.ts";
import {
  runBidirectionalTurn,
  type LiveSessionPoolLike,
} from "./bidirectional/index.ts";

const PIPE_CLOSE_GRACE_MS = 500;
const ACP_DONE_GRACE_MS = 250;
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const STRICT_TERMINAL_BACKENDS = new Set<string>([
  "claude",
  "codex",
  "pi",
  "dsh",
  "gemini",
]);

interface ParserLike {
  finalMessage: string;
  hasTerminalResult?: boolean;
  error: string;
  usage?: TokenUsage | null;
  feedLine(line: string): void;
  finalize(): void;
}

const activeTempDirs = new Set<string>();
let tempCleanupRegistered = false;

function registerTempDir(dir: string | null): void {
  if (!dir) return;
  activeTempDirs.add(dir);
  if (!tempCleanupRegistered) {
    tempCleanupRegistered = true;
    process.once("exit", () => {
      for (const entry of activeTempDirs) {
        try {
          fs.rmSync(entry, { recursive: true, force: true });
        } catch {
          // best-effort exit cleanup (Opus L6)
        }
      }
      activeTempDirs.clear();
    });
  }
}

const pendingTempDirs = new Set<string>();

export function retryTempCleanup(): void {
  for (const dir of pendingTempDirs) cleanupTempDir(dir);
}

function cleanupTempDir(dir: string | null): void {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (!pendingTempDirs.has(dir)) {
        pendingTempDirs.add(dir);
        setTimeout(() => {
          if (pendingTempDirs.delete(dir)) cleanupTempDir(dir);
        }, 500).unref();
      }
      return;
    }
  }
  pendingTempDirs.delete(dir);
  activeTempDirs.delete(dir);
}

interface LineReader {
  flush(): void;
  stop(): void;
}

interface LineReaderOptions {
  maxLineBytes?: number;
  onOverflow?: () => void;
  onEnd?: () => void;
}

/**
 * LF-only incremental UTF-8 line framing with a bounded single-line buffer.
 * Node's readline also treats U+2028 and U+2029 as line separators, which can
 * corrupt valid JSON strings.
 */
function attachLineReader(
  stream: Readable,
  onLine: (line: string) => void,
  options: LineReaderOptions = {},
): LineReader {
  const decoder = new StringDecoder("utf8");
  const maxBytes = options.maxLineBytes ?? MAX_LINE_BYTES;
  let buffer = "";
  let droppingOversized = false;
  let overflowNotified = false;
  let ended = false;

  const emit = (raw: string): void => {
    onLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  };

  const drainLines = (): void => {
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) {
        if (!droppingOversized && buffer.length > maxBytes) {
          droppingOversized = true;
          buffer = "";
          if (!overflowNotified) {
            overflowNotified = true;
            options.onOverflow?.();
          }
        } else if (droppingOversized) {
          buffer = "";
        }
        return;
      }
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (droppingOversized) {
        droppingOversized = false;
        continue;
      }
      emit(line);
    }
  };

  const flush = (): void => {
    if (ended) return;
    ended = true;
    buffer += decoder.end();
    drainLines();
    if (!droppingOversized && buffer.length > 0) {
      const rest = buffer;
      buffer = "";
      emit(rest);
    } else {
      buffer = "";
      droppingOversized = false;
    }
  };

  const onData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainLines();
  };

  const onEnd = (): void => {
    flush();
    options.onEnd?.();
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
  binding?: CollabAttemptBinding | null,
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
    let stderrText = "";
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

    const cleanup = (): void => {
      driver?.clearSetupTimer();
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
      if (doneResult.usage) job.setUsage(doneResult.usage);
      const finalMessage = (doneResult.finalMessage ?? "").trim();
      let errorDetail = "";
      if (doneResult.error && doneResult.error.trim()) {
        errorDetail = doneResult.error.trim();
      } else if (!finalMessage) {
        errorDetail =
          stderrText.trim() || "No final message.";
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
      if (settled) return;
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
      if (driverError) {
        errorDetail = driverError;
      } else if (code !== 0) {
        errorDetail =
          stderrText.trim() ||
          `${label} exited with code ${code ?? "unknown"}.`;
      } else {
        // ACP process exited without returning a session/prompt response:
        // never promote partial streamed text as a successful completion (Opus M2 / Codex H7).
        errorDetail =
          stderrText.trim() ||
          `${label} exited before completing session/prompt.`;
      }
      const failed = Boolean(errorDetail);
      if (failed && job.status === "running" && !driverError) {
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
        if (!child) {
          finishFromDone(null);
          return;
        }
        terminateChild(child);
        // Wait up to 2500ms (longer than POSIX SIGKILL escalation) for the
        // terminated server to exit before resolving.
        let exitObserved = false;
        const onTerminatedExit = (): void => {
          if (exitObserved) return;
          exitObserved = true;
          if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          if (!settled) finishFromDone(child?.exitCode ?? null);
        };
        child.once("exit", onTerminatedExit);
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (exitObserved) return;
          exitObserved = true;
          child?.off?.("exit", onTerminatedExit);
          if (!settled) finishFromDone(child?.exitCode ?? null);
        }, 2500);
        graceTimer.unref?.();
      }, ACP_DONE_GRACE_MS);
      graceTimer.unref?.();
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

    const failAcpTransport = (reason: string): void => {
      if (settled || doneResult || cancelling) return;
      if (job.status === "cancelled" || job.cancelled) {
        finishCancelled(child?.exitCode ?? null);
        return;
      }
      if (child) terminateChild(child);
      driver?.finalize();
      const finalMessage = (driver?.finalMessage ?? "").trim();
      const driverError = (driver?.error ?? "").trim();
      const detail =
        driverError || stderrText.trim() || reason;
      if (job.status === "running" && !driverError) {
        job.addEvent("error", `${label} transport error`, detail);
      }
      finish({
        finalOutput: finalMessage || null,
        error: detail,
        isError: true,
        exitCode: child?.exitCode ?? null,
      });
    };

    job.setChild(child);
    child.stdin?.on("error", (err) => {
      // If stdin breaks before the ACP server returns a prompt result, fail cleanly
      // instead of hanging forever.
      if (!settled && !doneResult && !cancelling && !stdinClosed) {
        failAcpTransport(
          `${label} stdin closed unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    driver = new AcpSessionDriver({
      setupTimeoutMs: acpSetupTimeoutMs(spawnEnv.HARNESSES_ACP_SETUP_TIMEOUT_MS),
      mcpServers: binding?.acpMcpServers,
      allowedCollabTools: binding?.allowedCollabTools,
      sink: job,
      prompt: prep.prompt,
      cwd: prep.cwd,
      sandbox: prep.sandbox,
      model: prep.model,
      resumeSessionId: prep.resumeSessionId,
      sendMessage,
      onDone: handleDone,
    });

    if (child.stdout) {
      outReader = attachLineReader(
        child.stdout,
        (line) => {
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
        },
        {
          onOverflow: () => {
            if (job.status === "running") {
              job.addEvent(
                "status",
                "Oversized line dropped",
                `${label} emitted a stdout line exceeding ${Math.round(MAX_LINE_BYTES / (1024 * 1024))}MB; dropped to protect memory.`,
              );
            }
          },
          onEnd: () => {
            if (!settled && !doneResult && !cancelling) {
              failAcpTransport(
                `${label} closed stdout before completing session/prompt.`,
              );
            }
          },
        },
      );
    }

    if (child.stderr) {
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrText += line + "\n";
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }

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

function acquireCollabForAttempt(
  job: Job, prep: PreparedRun, transport: CollabAttemptTransport, env: NodeJS.ProcessEnv,
) {
  if (!prep.collab) return null;
  return prep.collab.acquireAttemptBinding(qualifyCollabHarness(prep.backend, undefined, { transport }), job.job_id, { transport, env, workdir: prep.cwd });
}

function checkCollabReadiness(outcome: RunOutcome, binding: CollabAttemptBinding | null): RunOutcome {
  if (!outcome.isError && binding?.transport === "acp" && binding.isMcpAuthenticated?.() === false) {
    return { ...outcome, isError: true, noRetryOrFallback: true, finalOutput: null, exitCode: 1,
      error: "Collaboration MCP server did not authenticate during this ACP session; this ACP agent may have ignored session/new mcpServers." };
  }
  if (binding?.harness !== "pi" || binding.isReadyVerified?.() !== false) return outcome;
  if (outcome.isError && outcome.error && !binding.wasReadyFailed?.()) return outcome;
  return {
    ...outcome, isError: true, noRetryOrFallback: !outcome.isError || outcome.noRetryOrFallback,
    error: "Pi collaboration extension did not verify tools before exit.",
  };
}

function attemptEnv(env: NodeJS.ProcessEnv, binding: CollabAttemptBinding) {
  const base = { ...env };
  if (binding.harness === "pi") base.HARNESS_COLLAB_BOOTSTRAP = binding.bootstrapPath;
  else delete base.HARNESS_COLLAB_BOOTSTRAP;
  return binding.envOverrides ? { ...base, ...binding.envOverrides } : base;
}

export async function runPreparedJob(
  job: Job,
  prep: PreparedRun,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    sessionPool?: LiveSessionPoolLike | null;
    preserveSessionOnAbort?: () => boolean;
    authorizeAttempt?: (prep: PreparedRun) => string | null;
  },
): Promise<RunOutcome> {
  const spawnEnv = prep.envOverrides
    ? { ...env, ...prep.envOverrides }
    : env;

  if (prep.bidirectional) {
    const spec = prep.bidirectional;
    job.transport = spec.protocol;
    const biBinding = prep.collab ? await acquireCollabForAttempt(job, prep, spec.protocol, spawnEnv) : null;
    const priorSessionId = job.session_id;
    let biResult;
    try {
      const postBindAuthError = options?.authorizeAttempt?.(prep);
      if (postBindAuthError) {
        job.addEvent("error", "Attempt blocked", postBindAuthError);
        return {
          finalOutput: job.final_output,
          error: postBindAuthError,
          isError: true,
          exitCode: null,
          noRetryOrFallback: true,
          transport: spec.protocol,
        };
      }
      biResult = await runBidirectionalTurn({
        job,
        prep,
        spec,
        env: biBinding ? attemptEnv(spawnEnv, biBinding) : spawnEnv,
        collabBinding: biBinding,
        sessionPool: options?.sessionPool,
        preserveSessionOnAbort: options?.preserveSessionOnAbort,
        authorizeAttempt: options?.authorizeAttempt,
      });
      if (biBinding && biResult.kind === "completed") {
        biResult.outcome = checkCollabReadiness(biResult.outcome, biBinding);
      }
    } finally {
      try {
        if (spec.protocol === "codex-app-server") prep.collab?.registerLiveSteer?.(null);
      } finally {
        biBinding?.cleanup();
      }
    }
    if (biResult.kind === "completed") {
      return {
        ...biResult.outcome,
        transport: biResult.outcome.transport ?? spec.protocol,
      };
    }
    if (spec.protocol === "acp") job.session_id = priorSessionId;
    // Pre-turn handshake failure: guard one-shot fallback, then fall through.
    try {
      spec.validateOneShotFallback?.();
    } catch (error) {
      if (job.status === "running") {
        job.addEvent("error", "Protocol fallback blocked", errorMessage(error));
      }
      return {
        finalOutput: null,
        error: errorMessage(error),
        isError: true,
        exitCode: null,
        transport: "one-shot",
        protocolFallbackUsed: true,
      };
    }
    const fbAuthError = options?.authorizeAttempt?.(prep);
    if (fbAuthError) {
      job.addEvent("error", "Protocol fallback blocked", fbAuthError);
      return {
        finalOutput: job.final_output,
        error: fbAuthError,
        isError: true,
        exitCode: null,
        noRetryOrFallback: true,
        transport: "one-shot",
        protocolFallbackUsed: true,
      };
    }
    job.addEvent(
      "status",
      "Protocol fallback",
      `Native ${spec.protocol} handshake unavailable (${biResult.reason}); falling back to one-shot CLI mode.`,
    );
    job.transport = "one-shot";
    const outcome = await runOneShotPreparedJob(job, prep, spawnEnv, options?.authorizeAttempt);
    return {
      ...outcome,
      transport: "one-shot",
      protocolFallbackUsed: true,
    };
  }

  job.transport = prep.backend === "acp" ? "acp" : "one-shot";
  return runOneShotPreparedJob(job, prep, spawnEnv, options?.authorizeAttempt);
}

function runOneShotPreparedJob(
  job: Job,
  prep: PreparedRun,
  env: NodeJS.ProcessEnv = process.env,
  authorizeAttempt?: (prep: PreparedRun) => string | null,
): Promise<RunOutcome> {
  if (!prep.collab) return spawnOneShot(job, prep, env);
  return (async () => {
    const transport = prep.backend === "acp" ? "acp" : "one-shot";
    const oneShotBinding = await acquireCollabForAttempt(job, prep, transport, env);
    try {
      const postBindAuthError = authorizeAttempt?.(prep);
      if (postBindAuthError) {
        job.addEvent("error", "Attempt blocked", postBindAuthError);
        return {
          finalOutput: job.final_output,
          error: postBindAuthError,
          isError: true,
          exitCode: null,
          noRetryOrFallback: true,
          transport,
        };
      }
      const outcome = await spawnOneShot(job, prep, env, oneShotBinding);
      return checkCollabReadiness(outcome, oneShotBinding);
    } finally {
      oneShotBinding?.cleanup();
    }
  })();
}

function spawnOneShot(
  job: Job,
  prep: PreparedRun,
  env: NodeJS.ProcessEnv,
  binding?: CollabAttemptBinding | null,
): Promise<RunOutcome> {
  let outDir: string | null = null;
  let outFile: string | null = null;
  const spawnEnv = binding ? attemptEnv(env, binding) : env;

  if (prep.backend === "acp") {
    return runAcpJob(job, prep, spawnEnv, binding);
  }

  if (prep.backend === "codex") {
    try {
      outDir = fs.mkdtempSync(path.join(os.tmpdir(), "harnesses-codex-"));
      registerTempDir(outDir);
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
      registerTempDir(outDir);
      outFile = path.join(outDir, "cordis.patch.yml");
      const overlay = buildDshOverlayYaml({
        collabMcp: binding ? {
          command: resolveCollabNodeExecutable(spawnEnv),
          args: [resolveCollabScriptPath("mcp"), binding.bootstrapPath],
        } : undefined,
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
    command = binding ? prep.createCommand(outFile, binding) : prep.createCommand(outFile);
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
    let stderrText = "";
    let closeGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelGraceTimer: ReturnType<typeof setTimeout> | null = null;
    let abortHandler: (() => void) | null = null;
    let outReader: LineReader | null = null;
    let errReader: LineReader | null = null;
    let child: ChildProcess | null = null;

    const cleanup = (): void => {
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
      if (child?.pid) {
        terminateProcessGroup(child.pid);
      }
    };

    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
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

      const requiresTerminalEvent =
        STRICT_TERMINAL_BACKENDS.has(prep.backend) &&
        !(prep.backend === "codex" && Boolean(fileMessage));
      const incompleteStream =
        code === 0 &&
        !parser.error &&
        Boolean(finalMessage) &&
        requiresTerminalEvent &&
        parser.hasTerminalResult === false;

      let errorDetail = "";
      if (parser.error) {
        errorDetail = parser.error;
      } else if (code !== 0) {
        errorDetail =
          stderrText.trim() ||
          `${label} exited with code ${code ?? "unknown"}.`;
      } else if (incompleteStream) {
        errorDetail =
          stderrText.trim() ||
          `${label} exited cleanly before emitting a terminal completion result (incomplete stream).`;
      } else if (!finalMessage) {
        errorDetail =
          stderrText.trim() || "No final message.";
      }

      const failed =
        code !== 0 ||
        Boolean(parser.error) ||
        incompleteStream ||
        !finalMessage;

      if (failed && job.status === "running") {
        if (!parser.error) {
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

    if (child.stdout) {
      outReader = attachLineReader(
        child.stdout,
        (line) => {
          if (job.status !== "running") return;
          try {
            parser.feedLine(line);
          } catch (error) {
            job.addEvent("error", "Parse error", errorMessage(error));
          }
        },
        {
          onOverflow: () => {
            if (job.status === "running") {
              job.addEvent(
                "status",
                "Oversized line dropped",
                `${label} emitted a stdout line exceeding ${Math.round(MAX_LINE_BYTES / (1024 * 1024))}MB; dropped to protect memory.`,
              );
            }
          },
        },
      );
    }

    if (child.stderr) {
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrText += line + "\n";
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }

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
