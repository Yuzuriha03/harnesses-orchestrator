import path from "node:path";
import type { Backend, PreparedRun, SandboxMode } from "./types.ts";
import {
  DEFAULT_TIMEOUT_SECONDS,
  PERSISTENT_TIMEOUT_SECONDS,
} from "./config.ts";
import {
  backendForModel,
  canonicalPiModel,
  getDefaultModel,
  resolveReasoningEffort,
} from "./effort.ts";
import { isDirectory } from "./discovery.ts";
import {
  PI_WORKSPACE_WRITE_ERROR,
  buildPiArgs,
  findPiCommand,
} from "./backends/pi.ts";
import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  findCodexCommand,
} from "./backends/codex.ts";
import { createTempWorktree } from "./worktree.ts";
import type { SessionStore } from "./sessions.ts";

function optionString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

function resolveWorkdir(rawArgs: Record<string, unknown>): {
  workdir: string;
  explicit: boolean;
} {
  const raw = optionString(rawArgs, "workdir");
  if (!raw) {
    return { workdir: process.cwd(), explicit: false };
  }
  const resolved = path.resolve(raw);
  if (!isDirectory(resolved)) {
    throw new Error(`Working directory does not exist: ${raw}`);
  }
  return { workdir: resolved, explicit: true };
}

function resolveTimeout(
  args: Record<string, unknown>,
  effort: string | null,
): number {
  const raw = args.timeout_seconds;
  if (typeof raw === "number") return raw;
  return effort === "persistent"
    ? PERSISTENT_TIMEOUT_SECONDS
    : DEFAULT_TIMEOUT_SECONDS;
}

function resolveLabel(args: Record<string, unknown>): string | null {
  const value = optionString(args, "label");
  return value || null;
}

function resolveModelAndBackend(
  rawModel: string,
): { backend: Backend; model: string } {
  const backend = backendForModel(rawModel);
  const model = backend === "pi" ? canonicalPiModel(rawModel) : rawModel;
  return { backend, model };
}

export function prepareExec(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): PreparedRun {
  const prompt = optionString(args, "prompt");
  if (!prompt) {
    throw new Error("'prompt' is required.");
  }

  const requestedModel = optionString(args, "model") || getDefaultModel(env);
  const { backend, model } = resolveModelAndBackend(requestedModel);
  const effortResult = resolveReasoningEffort(
    model,
    optionString(args, "reasoning_effort") || null,
  );
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;

  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const sandbox: SandboxMode =
    (optionString(args, "sandbox") as SandboxMode) || "danger-full-access";
  const useWorktree = args.worktree === true;
  const skipGitRepoCheck =
    args.skip_git_repo_check === undefined
      ? true
      : args.skip_git_repo_check === true;
  const timeoutSeconds = resolveTimeout(args, effort);

  if (backend === "pi") {
    if (sandbox === "workspace-write") {
      throw new Error(PI_WORKSPACE_WRITE_ERROR);
    }
    const piCommand = findPiCommand(env);
    const piArgs = buildPiArgs({ model, effort, sandbox });
    const prepared: PreparedRun = {
      backend,
      model,
      reasoning_effort: effort,
      prompt,
      label: resolveLabel(args),
      workdir,
      worktree: null,
      cwd: workdir,
      timeoutSeconds,
      sandbox,
      resumeSessionId: null,
      createCommand: () => [...piCommand, ...piArgs],
    };
    if (useWorktree) {
      // Defer `git worktree add` until the job actually acquires a worker slot
      // so rejected/cancelled-before-start jobs never leave orphan worktrees.
      prepared.prepareWorkspace = () => {
        const worktreePath = createTempWorktree(workdir);
        return { worktree: worktreePath, cwd: worktreePath };
      };
    }
    return prepared;
  }

  const codexCommand = findCodexCommand(env);
  return {
    backend,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    workdir,
    worktree: null,
    cwd: workdir,
    timeoutSeconds,
    sandbox,
    resumeSessionId: null,
    createCommand: (outFile) => {
      if (!outFile) {
        throw new Error("Codex execution requires a temporary output file.");
      }
      return [
        ...codexCommand,
        ...buildCodexExecArgs({
          model,
          sandbox,
          effort,
          workdir: explicitWorkdir ? workdir : null,
          worktree: useWorktree,
          skipGitRepoCheck,
          outFile,
        }),
      ];
    },
  };
}

export function prepareResume(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  sessions?: SessionStore,
): PreparedRun {
  const prompt = optionString(args, "prompt");
  if (!prompt) {
    throw new Error("'prompt' is required.");
  }

  const rawSessionId = optionString(args, "session_id");
  if (rawSessionId.startsWith("-")) {
    throw new Error(
      "Invalid session_id: must not start with '-'. Expected a session UUID or name.",
    );
  }
  const sessionId = rawSessionId || null;

  const explicitModel = optionString(args, "model");
  let backend: Backend;
  let model: string;

  if (explicitModel) {
    const resolved = resolveModelAndBackend(explicitModel);
    backend = resolved.backend;
    model = resolved.model;
  } else {
    const recorded = sessionId ? sessions?.get(sessionId) : undefined;
    if (recorded) {
      backend = recorded.backend;
      model = recorded.model;
    } else {
      const resolved = resolveModelAndBackend(getDefaultModel(env));
      backend = resolved.backend;
      model = resolved.model;
    }
  }

  const effortResult = resolveReasoningEffort(
    model,
    optionString(args, "reasoning_effort") || null,
  );
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;

  const { workdir } = resolveWorkdir(args);
  const timeoutSeconds = resolveTimeout(args, effort);

  if (backend === "pi") {
    const piCommand = findPiCommand(env);
    const piArgs = buildPiArgs({
      model,
      effort,
      resume: true,
      sessionId,
    });
    return {
      backend,
      model,
      reasoning_effort: effort,
      prompt,
      label: resolveLabel(args),
      workdir,
      worktree: null,
      cwd: workdir,
      timeoutSeconds,
      sandbox: "danger-full-access",
      resumeSessionId: sessionId,
      createCommand: () => [...piCommand, ...piArgs],
    };
  }

  const codexCommand = findCodexCommand(env);
  return {
    backend,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    workdir,
    worktree: null,
    cwd: workdir,
    timeoutSeconds,
    sandbox: "danger-full-access",
    resumeSessionId: sessionId,
    createCommand: (outFile) => {
      if (!outFile) {
        throw new Error("Codex resume requires a temporary output file.");
      }
      return [
        ...codexCommand,
        ...buildCodexResumeArgs({
          model,
          effort,
          sessionId,
          skipGitRepoCheck: true,
          outFile,
        }),
      ];
    },
  };
}
