import fs from "node:fs";
import path from "node:path";
import type {
  OutputMode,
  PreparedRun,
  PromptMode,
  SandboxMode,
} from "./types.ts";
import { getMaxWorkers } from "./config.ts";
import {
  canonicalPiModel,
  compareEffort,
  getDefaultModel,
  MODEL_DEFAULT_EFFORT,
  MODEL_SUPPORTED_EFFORTS,
  VALID_REASONING_EFFORTS,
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
import {
  findClaudeCommand,
  buildClaudeArgs,
  resolveClaudeSandbox,
} from "./backends/claude.ts";
import {
  assertGeminiSandbox,
  findGeminiCommand,
  buildGeminiArgs,
} from "./backends/gemini.ts";
import {
  assertOpencodeSandbox,
  findOpencodeCommand,
  buildOpencodeArgs,
} from "./backends/opencode.ts";
import {
  DSH_RESUME_SESSION_REQUIRED_ERROR,
  buildDshArgs,
  findDshCommand,
  resolveDshWorktreeAddDir,
} from "./backends/dsh.ts";
import {
  assertCopilotSandbox,
  buildCopilotArgs,
  findCopilotCommand,
} from "./backends/copilot.ts";
import { buildCursorArgs, findCursorCommand } from "./backends/cursor.ts";
import { buildQwenArgs, findQwenCommand } from "./backends/qwen.ts";
import {
  assertKimiSandbox,
  buildKimiArgs,
  findKimiCommand,
} from "./backends/kimi.ts";
import {
  DROID_RESUME_SESSION_REQUIRED_ERROR,
  buildDroidArgs,
  findDroidCommand,
} from "./backends/droid.ts";
import {
  assertAmpSandbox,
  buildAmpArgs,
  findAmpCommand,
} from "./backends/amp.ts";
import {
  assertGooseSandbox,
  buildGooseArgs,
  findGooseCommand,
} from "./backends/goose.ts";
import { findAcpCommand } from "./backends/acp.ts";
import {
  buildCustomArgs,
  findCustomCommand,
  resolveCustomTemplateValues,
} from "./backends/custom.ts";
import { createTempWorktree } from "./worktree.ts";
import type { SessionStore } from "./sessions.ts";
import {
  ConfigStore,
  defaultUserConfig,
  type HarnessConfig,
  type ModelProfile,
  type UserConfig,
} from "./user-config.ts";

function optionString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

export const MAX_CONTEXT_FILES = 32;

function normalizeForPathCompare(value: string): string {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isStrictlyInsidePath(root: string, target: string): boolean {
  const rel = path.relative(
    normalizeForPathCompare(root),
    normalizeForPathCompare(target),
  );
  if (!rel || rel === ".") return false;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function formatContextFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function resolveContextFiles(
  workdir: string,
  rawFiles: unknown,
): { relativePaths: string[]; header: string } {
  if (rawFiles === undefined || rawFiles === null) {
    return { relativePaths: [], header: "" };
  }
  if (!Array.isArray(rawFiles)) {
    throw new Error("'context_files' must be an array of file paths.");
  }
  const candidates: string[] = [];
  for (const entry of rawFiles) {
    if (typeof entry !== "string") {
      throw new Error("'context_files' entries must be strings.");
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    candidates.push(trimmed);
  }
  if (candidates.length > MAX_CONTEXT_FILES) {
    throw new Error(
      `Too many context_files: ${candidates.length} provided (maximum ${MAX_CONTEXT_FILES}).`,
    );
  }
  if (candidates.length === 0) {
    return { relativePaths: [], header: "" };
  }

  const resolvedWorkdir = path.resolve(workdir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolvedWorkdir);
  } catch {
    throw new Error(`Working directory cannot be resolved: ${workdir}`);
  }

  const seen = new Set<string>();
  const relativePaths: string[] = [];
  const lines: string[] = [];
  for (const candidate of candidates) {
    const target = path.resolve(resolvedWorkdir, candidate);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      throw new Error(`Context file does not exist: ${candidate}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Context file is not a regular file: ${candidate}`);
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(target);
    } catch {
      throw new Error(`Context file cannot be resolved: ${candidate}`);
    }
    if (!isStrictlyInsidePath(realRoot, realTarget)) {
      throw new Error(`Refusing context file outside workdir: ${candidate}`);
    }
    const relRaw = path.relative(resolvedWorkdir, target);
    const rel = relRaw.split(/[\\/]+/).join("/");
    if (
      !rel ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("../") ||
      path.isAbsolute(rel)
    ) {
      throw new Error(`Refusing context file outside workdir: ${candidate}`);
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    relativePaths.push(rel);
    lines.push(`- ${rel} (${formatContextFileSize(stat.size)})`);
  }

  const header =
    relativePaths.length > 0
      ? `[Attached Context Files — inspect these first]\n${lines.join("\n")}`
      : "";
  return { relativePaths, header };
}

function buildFallbackPrep(params: {
  config: UserConfig;
  env: NodeJS.ProcessEnv;
  args: Record<string, unknown>;
  role: "execution" | "advisor" | undefined;
  resolvedSandbox: SandboxMode;
  currentHarness: HarnessConfig;
  currentModel: string;
  workdir: string;
  prompt: string;
  contextFiles: string[];
}): ((existingWorktree?: string | null) => PreparedRun | null) | undefined {
  const {
    config,
    env,
    args,
    role,
    resolvedSandbox,
    currentHarness,
    currentModel,
    workdir,
    prompt,
    contextFiles,
  } = params;
  const rawFallbackId =
    role === "advisor"
      ? config.fallbackAdvisorProfile
      : config.fallbackExecutionProfile;
  // Honor executionMaxRetries / advisorMaxRetries: 0 disables automatic retries & fallback.
  const maxRetriesForRole =
    role === "advisor"
      ? (config.policy?.advisorMaxRetries ?? 1)
      : (config.policy?.executionMaxRetries ?? 1);
  if (maxRetriesForRole <= 0) {
    return undefined;
  }
  const fallbackId = rawFallbackId?.trim();
  if (!fallbackId) return undefined;
  const fbProfile = config.models.find((profile) => profile.id === fallbackId);
  if (!fbProfile) return undefined;
  const fbHarness = config.harnesses[fbProfile.harness];
  if (!fbHarness || !fbHarness.enabled) return undefined;
  if (
    fbHarness.id === currentHarness.id &&
    fbProfile.model === currentModel
  ) {
    return undefined;
  }
  const requestedWorktree = args.worktree === true;
  return (existingWorktree?: string | null) => {
    // Never fall back into the main workspace when worktree isolation was
    // requested but no isolated worktree path is available (H3).
    if (requestedWorktree && !existingWorktree) {
      return null;
    }
    return prepareExec(
      {
        ...args,
        harness: fbProfile.harness,
        model: fbProfile.id,
        role,
        sandbox: resolvedSandbox,
        allow_user_gated_effort: args.allow_user_gated_effort,
        reasoning_effort: undefined,
        worktree: false,
        workdir,
        prompt,
        context_files: undefined,
      },
      env,
      config,
      {
        fromFallback: true,
        existingWorktree: existingWorktree ?? null,
        fallbackContextFiles: contextFiles,
      },
    );
  };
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

function resolveLabel(args: Record<string, unknown>): string | null {
  const value = optionString(args, "label");
  return value || null;
}

function resolveRequestedAgentName(args: Record<string, unknown>): string | null {
  const value = optionString(args, "agent_name");
  return value || null;
}

type ConfigInput = ConfigStore | UserConfig | undefined;

interface ResolvedConfigContext {
  config: UserConfig;
  hasFile: boolean;
}

function resolveConfigContext(
  env: NodeJS.ProcessEnv,
  input: ConfigInput,
): ResolvedConfigContext {
  if (input instanceof ConfigStore) {
    return { config: input.getConfig(), hasFile: input.hasConfigFile() };
  }
  if (input && typeof input === "object" && "version" in input) {
    return { config: input, hasFile: true };
  }
  const store = new ConfigStore({ env });
  return { config: store.getConfig(), hasFile: store.hasConfigFile() };
}

function disabledHarnessError(harness: HarnessConfig): Error {
  return new Error(
    `Harness '${harness.id}' (${harness.displayName}) is disabled. Enable it in Workers Monitor Settings or in config.json by setting harnesses.${harness.id}.enabled = true.`,
  );
}

function requireHarness(
  config: UserConfig,
  harnessId: string,
): HarnessConfig {
  const harness = config.harnesses[harnessId];
  if (!harness) {
    const available = Object.keys(config.harnesses).join(", ");
    throw new Error(
      `Unknown harness '${harnessId}'. Configured harnesses: ${available || "(none)"}.`,
    );
  }
  if (!harness.enabled) throw disabledHarnessError(harness);
  return harness;
}

function findProfile(
  config: UserConfig,
  raw: string,
): ModelProfile | undefined {
  const needle = raw.trim();
  if (!needle) return undefined;
  const lower = needle.toLowerCase();
  return config.models.find((profile) => {
    if (profile.id === needle || profile.id.toLowerCase() === lower) return true;
    if (profile.model === needle || profile.model.toLowerCase() === lower) {
      return true;
    }
    if (profile.aliases) {
      for (const alias of profile.aliases) {
        if (alias === needle || alias.toLowerCase() === lower) return true;
      }
    }
    return false;
  });
}

function defaultProfileForHarness(
  config: UserConfig,
  harnessId: string,
): ModelProfile | undefined {
  return config.models.find((profile) => profile.harness === harnessId);
}

type DispatchRole = "execution" | "advisor";

function resolveDefaultProfileTarget(
  config: UserConfig,
  role: DispatchRole,
): ResolvedTarget {
  const isHarnessEnabled = (entry: ModelProfile): boolean =>
    Boolean(config.harnesses[entry.harness]?.enabled);
  const defaultId =
    role === "advisor"
      ? config.defaultAdvisorProfile
      : config.defaultExecutionProfile;
  let profile = config.models.find(
    (entry) => entry.id === defaultId && isHarnessEnabled(entry),
  );
  if (!profile && role === "advisor") {
    profile =
      config.models.find(
        (entry) =>
          isHarnessEnabled(entry) &&
          (entry.role === "advisor" || entry.role === "both"),
      ) ??
      config.models.find(
        (entry) =>
          entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry),
      );
  }
  profile ??=
    config.models.find(
      (entry) =>
        entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry),
    ) ??
    config.models.find(isHarnessEnabled) ??
    config.models[0];
  if (!profile) {
    throw new Error(
      "No model profiles are configured. Add a ModelProfile in config.json.",
    );
  }
  const harness = requireHarness(config, profile.harness);
  return { harness, model: profile.model, profile };
}

export interface ResolvedTarget {
  harness: HarnessConfig;
  model: string;
  profile?: ModelProfile;
}

/**
 * Smart model/harness resolution:
 * explicit harness + model -> `<harnessId>:<model>` -> matching ModelProfile
 * by id/model/alias -> configured defaultExecutionProfile (or Codex for
 * unknown models when Codex is enabled).
 */
export function resolveHarnessTarget(
  config: UserConfig,
  explicitHarnessRaw: string,
  rawModelRaw: string,
  options: {
    env?: NodeJS.ProcessEnv;
    hasFile?: boolean;
    role?: DispatchRole;
  } = {},
): ResolvedTarget {
  const env = options.env ?? process.env;
  const explicitHarness = explicitHarnessRaw.trim();
  let rawModel = rawModelRaw.trim();
  const role = options.role;
  if (role !== undefined && role !== "execution" && role !== "advisor") {
    throw new Error(
      `Invalid role '${String(role)}'. Expected 'execution' or 'advisor'.`,
    );
  }

  // An explicit harness always wins, even when no model was supplied. Resolve
  // its first configured profile before falling back to defaultExecutionProfile.
  if (explicitHarness) {
    const harness = requireHarness(config, explicitHarness);
    if (rawModel.startsWith(`${explicitHarness}:`)) {
      rawModel = rawModel.slice(explicitHarness.length + 1).trim();
    }
    if (!rawModel) {
      const profile = defaultProfileForHarness(config, harness.id);
      if (profile) {
        return { harness, model: profile.model, profile };
      }
      return { harness, model: "", profile: undefined };
    }
    const profile = findProfile(config, rawModel);
    if (profile && profile.harness === harness.id) {
      return { harness, model: profile.model, profile };
    }
    const model =
      harness.type === "pi" ? canonicalPiModel(rawModel) : rawModel;
    return {
      harness,
      model,
      profile: profile && profile.harness === harness.id ? profile : undefined,
    };
  }

  if (!rawModel) {
    if (role === "advisor") {
      return resolveDefaultProfileTarget(config, "advisor");
    }
    if (role === "execution") {
      return resolveDefaultProfileTarget(config, "execution");
    }
    if (options.hasFile === false || !options.hasFile) {
      // Preserve legacy HARNESSES_DEFAULT_MODEL / CODEX_DEFAULT_MODEL only
      // before a config.json exists.
      rawModel = getDefaultModel(env);
    }
    if (!rawModel) {
      return resolveDefaultProfileTarget(config, "execution");
    }
  }

  const colonIndex = rawModel.indexOf(":");
  if (colonIndex > 0) {
    const prefix = rawModel.slice(0, colonIndex).trim();
    const rest = rawModel.slice(colonIndex + 1).trim();
    if (Object.prototype.hasOwnProperty.call(config.harnesses, prefix)) {
      const harness = requireHarness(config, prefix);
      if (!rest) {
        const profile = defaultProfileForHarness(config, harness.id);
        if (!profile) {
          throw new Error(
            `No model configured for harness '${harness.id}'. Add a ModelProfile in config.json.`,
          );
        }
        return { harness, model: profile.model, profile };
      }
      const profile = findProfile(config, rest);
      if (profile && profile.harness === harness.id) {
        return { harness, model: profile.model, profile };
      }
      const model = harness.type === "pi" ? canonicalPiModel(rest) : rest;
      return {
        harness,
        model,
        profile: profile && profile.harness === harness.id ? profile : undefined,
      };
    }
  }

  const matched = findProfile(config, rawModel);
  if (matched) {
    const harness = requireHarness(config, matched.harness);
    return { harness, model: matched.model, profile: matched };
  }

  // Unknown model: preserve legacy Codex routing when Codex is enabled.
  const codexHarness =
    (config.harnesses.codex && config.harnesses.codex.enabled
      ? config.harnesses.codex
      : Object.values(config.harnesses).find(
          (entry) => entry.type === "codex" && entry.enabled,
        )) ?? null;
  if (codexHarness && rawModel) {
    return { harness: codexHarness, model: rawModel };
  }

  // Otherwise fall back to the configured default execution profile.
  const isHarnessEnabled = (entry: ModelProfile): boolean =>
    Boolean(config.harnesses[entry.harness]?.enabled);
  const fallback =
    config.models.find(
      (entry) =>
        entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry),
    ) ??
    config.models.find(isHarnessEnabled) ??
    config.models[0];
  if (!fallback) {
    throw new Error(
      "No model profiles are configured. Add a ModelProfile in config.json.",
    );
  }
  const harness = requireHarness(config, fallback.harness);
  return { harness, model: fallback.model, profile: fallback };
}

function resolveEffortForTarget(
  model: string,
  profile: ModelProfile | undefined,
  requestedRaw: string | null,
): { effort: string | null; error?: string } {
  const explicit = typeof requestedRaw === "string" ? requestedRaw.trim() : "";
  const defaultEffort =
    profile?.defaultEffort ??
    (MODEL_DEFAULT_EFFORT[model] as string | undefined) ??
    "";
  const resolved = explicit || defaultEffort;
  if (!resolved) return { effort: null };

  if (!VALID_REASONING_EFFORTS.includes(resolved as never)) {
    return {
      effort: null,
      error: `Error: invalid reasoning_effort '${resolved}'. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
    };
  }

  const profileSupported =
    profile?.supportedEfforts && profile.supportedEfforts.length > 0
      ? profile.supportedEfforts
      : undefined;
  const supported =
    profileSupported ??
    (MODEL_SUPPORTED_EFFORTS[model] as readonly string[] | undefined);
  if (supported) {
    if (!supported.includes(resolved)) {
      return {
        effort: null,
        error: `Error: reasoning_effort '${resolved}' is not supported on '${model}' (supported: ${supported.join(", ")}).`,
      };
    }
    return { effort: resolved };
  }

  return { effort: resolved };
}

function resolveSandbox(
  args: Record<string, unknown>,
  profile: ModelProfile | undefined,
  config: UserConfig,
  role: "execution" | "advisor" | undefined,
  harnessType?: HarnessConfig["type"],
): SandboxMode {
  const fromArgs = optionString(args, "sandbox");
  if (fromArgs) return fromArgs as SandboxMode;
  if (profile?.defaultSandbox) return profile.defaultSandbox;
  if (role === "advisor") return "read-only";
  const inherited = config.defaultSandbox ?? "workspace-write";
  if (harnessType === "pi" && inherited === "workspace-write") {
    return "read-only";
  }
  return inherited;
}

function makePreparedRun(
  params: Omit<PreparedRun, "createCommand" | "prepareWorkspace"> & {
    useWorktree?: boolean;
  },
  createCommand: (self: PreparedRun, outFile: string | null) => string[],
): PreparedRun {
  const prepared = {
    ...params,
    createCommand: (outFile: string | null) => createCommand(prepared, outFile),
  } as PreparedRun;
  if (params.useWorktree && !params.worktree) {
    // Deferred until slot acquisition so cancelled jobs never leak worktrees.
    // Tracked for ALL backends including Codex so fallback/resume preserve isolation (H3).
    prepared.prepareWorkspace = () => {
      const worktreePath = createTempWorktree(prepared.workdir);
      return { worktree: worktreePath, cwd: worktreePath };
    };
  }
  return prepared;
}

function harnessModes(
  harness: HarnessConfig,
): { promptMode: PromptMode; outputMode: OutputMode } {
  const promptMode: PromptMode = harness.promptMode ?? "stdin";
  let outputMode: OutputMode;
  if (harness.type === "custom") {
    outputMode = harness.outputMode ?? "text";
  } else {
    outputMode = "jsonl";
  }
  return { promptMode, outputMode };
}

function envOverridesFor(
  harness: HarnessConfig,
): Record<string, string> | undefined {
  if (!harness.env) return undefined;
  return { ...harness.env };
}

function mergeResolvedEnv(
  resolvedEnv: Record<string, string> | undefined,
  harnessEnv: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!resolvedEnv && !harnessEnv) return undefined;
  return { ...(resolvedEnv ?? {}), ...(harnessEnv ?? {}) };
}

export function prepareExec(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  configInput?: ConfigInput,
  internal: {
    fromFallback?: boolean;
    existingWorktree?: string | null;
    fallbackContextFiles?: string[];
  } = {},
): PreparedRun {
  const rawPrompt = optionString(args, "prompt");
  if (!rawPrompt) {
    throw new Error("'prompt' is required.");
  }

  const { config, hasFile } = resolveConfigContext(env, configInput);
  const explicitHarness = optionString(args, "harness");
  const requestedModel = optionString(args, "model");
  const roleArg = optionString(args, "role");
  const role = (roleArg || undefined) as
    | "execution"
    | "advisor"
    | undefined;
  const target = resolveHarnessTarget(config, explicitHarness, requestedModel, {
    env,
    hasFile,
    role,
  });
  const { harness, profile } = target;
  const resolveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(harness.env ?? {}),
  };
  const model =
    harness.type === "pi" ? canonicalPiModel(target.model) : target.model;

  const requestedEffort = optionString(args, "reasoning_effort");
  const usesAdvisorRoleDefault =
    roleArg === "advisor" && !explicitHarness && !requestedModel;
  let effortResult: { effort: string | null; error?: string };
  if (!requestedEffort && usesAdvisorRoleDefault) {
    const advisorEffort = config.policy?.advisorDefaultEffort?.trim() || null;
    effortResult = resolveEffortForTarget(model, profile, advisorEffort);
    // Policy efforts are global, while a profile may support a narrower set.
    // Fall back to the profile's own default effort when the policy effort is
    // not supported by the resolved advisor model.
    if (effortResult.error) {
      const profileFallback = resolveEffortForTarget(model, profile, null);
      if (!profileFallback.error) effortResult = profileFallback;
    }
  } else {
    effortResult = resolveEffortForTarget(model, profile, requestedEffort || null);
  }
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;

  // Enforce Advisor proactive effort ceiling & user-gated efforts (H7).
  const allowUserGatedEffort = args.allow_user_gated_effort === true;
  if (
    (role === "advisor" || profile?.role === "advisor") &&
    effort &&
    !allowUserGatedEffort
  ) {
    const policy = config.policy;
    const gatedSet = new Set<string>([
      ...(policy?.advisorUserGatedEfforts ?? []),
      ...(profile?.userGatedEfforts ?? []),
    ]);
    if (gatedSet.has(effort)) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' is user-gated by policy (advisorUserGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`,
      );
    }
    const maxProactive = policy?.advisorMaxProactiveEffort?.trim();
    if (maxProactive && compareEffort(effort, maxProactive) > 0) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' exceeds policy.advisorMaxProactiveEffort ('${maxProactive}'). Lower reasoning_effort or set allow_user_gated_effort: true only when explicitly requested by the user.`,
      );
    }
  }

  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const sandbox = resolveSandbox(args, profile, config, role, harness.type);
  const useWorktree = args.worktree === true;
  const skipGitRepoCheck =
    args.skip_git_repo_check === undefined
      ? true
      : args.skip_git_repo_check === true;
  let context: { relativePaths: string[]; header: string };
  let prompt: string;
  if (internal.fromFallback && internal.fallbackContextFiles !== undefined) {
    context = {
      relativePaths: [...internal.fallbackContextFiles],
      header: "",
    };
    prompt = rawPrompt;
  } else {
    context = resolveContextFiles(workdir, args.context_files);
    prompt = context.header
      ? `${context.header}\n\n${rawPrompt}`
      : rawPrompt;
  }
  const existingWorktree = internal.existingWorktree?.trim() || null;
  const configuredMaxRetries = internal.fromFallback
    ? 0
    : Math.max(
        0,
        Math.min(
          3,
          role === "advisor"
            ? (config.policy?.advisorMaxRetries ?? 1)
            : (config.policy?.executionMaxRetries ?? 1),
        ),
      );
  const fallbackPrep = internal.fromFallback
    ? undefined
    : buildFallbackPrep({
        config,
        env,
        args,
        role,
        resolvedSandbox: sandbox,
        currentHarness: harness,
        currentModel: model,
        workdir,
        prompt,
        contextFiles: context.relativePaths,
      });
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    backend: harness.type,
    harness_id: harness.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args),
    workdir,
    worktree: existingWorktree,
    cwd: existingWorktree ?? workdir,
    maxRetries: configuredMaxRetries,
    sandbox,
    resumeSessionId: null,
    promptMode,
    outputMode,
    envOverrides,
    inheritLocalCredentials: harness.inheritLocalCredentials === true,
    inheritDesktopProviders: harness.inheritDesktopProviders === true,
    useWorktree,
    ...(context.relativePaths.length > 0
      ? { contextFiles: context.relativePaths }
      : {}),
    ...(fallbackPrep ? { fallbackPrep } : {}),
  } as const;

  switch (harness.type) {
    case "pi": {
      if (sandbox === "workspace-write") {
        throw new Error(PI_WORKSPACE_WRITE_ERROR);
      }
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun(base, () => [...piCommand, ...piArgs]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      return makePreparedRun(base, (self, outFile) => {
        if (!outFile) {
          throw new Error("Codex execution requires a temporary output file.");
        }
        return [
          ...codexCommand,
          ...buildCodexExecArgs({
            model,
            sandbox,
            effort,
            workdir:
              explicitWorkdir || Boolean(self.worktree) ? self.cwd : null,
            worktree: false,
            skipGitRepoCheck,
            outFile,
            extraArgs,
          }),
        ];
      });
    }
    case "claude": {
      const claudeSandbox = resolveClaudeSandbox(
        sandbox,
        harness.allowFullAccess === true,
      );
      const claudeCommand = findClaudeCommand(resolveEnv, harness);
      const claudeArgs = buildClaudeArgs({
        model,
        effort,
        sandbox: claudeSandbox,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox },
        () => [...claudeCommand, ...claudeArgs],
      );
    }
    case "gemini": {
      assertGeminiSandbox(sandbox);
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiArgs = buildGeminiArgs({
        model,
        effort,
        sandbox,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      return makePreparedRun(base, () => [...geminiCommand, ...geminiArgs]);
    }
    case "opencode": {
      assertOpencodeSandbox(sandbox);
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeArgs = buildOpencodeArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun(base, () => [
        ...opencodeCommand,
        ...opencodeArgs,
      ]);
    }
    case "dsh": {
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
      };
      return makePreparedRun(dshBase, (self, patchFile) => {
        if (!patchFile) {
          throw new Error(
            "DeepSeek Harness (dsh) execution requires a temporary patch overlay file.",
          );
        }
        const addDirs: string[] = [];
        if ((useWorktree || Boolean(self.worktree)) && sandbox !== "read-only") {
          const commonGitDir = resolveDshWorktreeAddDir(self.cwd);
          if (commonGitDir) addDirs.push(commonGitDir);
        }
        return [
          ...resolved.command,
          ...buildDshArgs({
            patchFile,
            sandbox,
            addDirs,
            extraArgs,
          }),
        ];
      });
    }
    case "copilot": {
      assertCopilotSandbox(sandbox);
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotArgs = buildCopilotArgs({
        model,
        effort,
        sandbox,
        prompt,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, promptMode: "arg" },
        () => [...copilotCommand, ...copilotArgs],
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun(base, () => [...cursorCommand, ...cursorArgs]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      return makePreparedRun(base, () => [...qwenCommand, ...qwenArgs]);
    }
    case "kimi": {
      assertKimiSandbox(sandbox);
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiArgs = buildKimiArgs({
        model,
        effort,
        sandbox,
        prompt,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, promptMode: "arg" },
        () => [...kimiCommand, ...kimiArgs],
      );
    }
    case "droid": {
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun(base, () => [...droidCommand, ...droidArgs]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampArgs = buildAmpArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun(base, () => [...ampCommand, ...ampArgs]);
    }
    case "goose": {
      assertGooseSandbox(sandbox);
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseArgs = buildGooseArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      const gooseBase = {
        ...base,
        envOverrides: mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env),
      };
      return makePreparedRun(gooseBase, () => [
        ...gooseCommand,
        ...gooseArgs,
      ]);
    }
    case "acp": {
      const acpCommand = findAcpCommand(harness, resolveEnv);
      return makePreparedRun(base, () => [
        ...acpCommand,
        ...(extraArgs ?? []),
      ]);
    }
    case "custom": {
      const customCommand = findCustomCommand(harness, resolveEnv);
      return makePreparedRun(base, (self) => {
        const values = resolveCustomTemplateValues({
          prompt: self.prompt,
          model: self.model,
          effort: self.reasoning_effort,
          workdir: self.cwd,
          sessionId: self.resumeSessionId,
          sandbox: self.sandbox,
        });
        const customArgs = buildCustomArgs(harness, values, { resume: false });
        return [...customCommand, ...customArgs];
      });
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}

export function prepareResume(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  sessions?: SessionStore,
  configInput?: ConfigInput,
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

  const { config, hasFile } = resolveConfigContext(env, configInput);
  const explicitHarness = optionString(args, "harness");
  const explicitModel = optionString(args, "model");
  let target: ResolvedTarget;

  if (explicitHarness || explicitModel) {
    target = resolveHarnessTarget(config, explicitHarness, explicitModel, {
      env,
      hasFile,
    });
  } else {
    const recorded = sessionId ? sessions?.get(sessionId) : undefined;
    if (recorded) {
      const harnessId = recorded.harness_id ?? recorded.backend;
      const harness = requireHarness(config, harnessId);
      if (!recorded.model) {
        const profile = defaultProfileForHarness(config, harness.id);
        target = {
          harness,
          model: profile?.model ?? "",
          profile,
        };
      } else {
        const profile = findProfile(config, recorded.model);
        target = {
          harness,
          model: recorded.model,
          profile:
            profile && profile.harness === harness.id ? profile : undefined,
        };
      }
    } else {
      target = resolveHarnessTarget(config, "", "", { env, hasFile });
    }
  }

  const { harness, profile } = target;
  const resolveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(harness.env ?? {}),
  };
  const model =
    harness.type === "pi" ? canonicalPiModel(target.model) : target.model;
  const recorded = sessionId ? sessions?.get(sessionId) : undefined;
  const requestedEffort = optionString(args, "reasoning_effort");
  const effortResult = resolveEffortForTarget(
    model,
    profile,
    requestedEffort || recorded?.reasoning_effort || null,
  );
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;

  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const recordedWorktree = recorded?.worktree ?? null;
  const worktree =
    explicitWorkdir &&
    recordedWorktree &&
    normalizeForPathCompare(path.resolve(workdir)) !==
      normalizeForPathCompare(path.resolve(recordedWorktree))
      ? null
      : recordedWorktree;
  const allowUserGatedEffort = args.allow_user_gated_effort === true;
  if (
    (recorded?.role === "advisor" || profile?.role === "advisor") &&
    effort &&
    !allowUserGatedEffort
  ) {
    const policy = config.policy;
    const gatedSet = new Set<string>([
      ...(policy?.advisorUserGatedEfforts ?? []),
      ...(profile?.userGatedEfforts ?? []),
    ]);
    if (gatedSet.has(effort)) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' is user-gated by policy (advisorUserGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`,
      );
    }
    const maxProactive = policy?.advisorMaxProactiveEffort?.trim();
    if (maxProactive && compareEffort(effort, maxProactive) > 0) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' exceeds policy.advisorMaxProactiveEffort ('${maxProactive}'). Lower reasoning_effort or set allow_user_gated_effort: true only when explicitly requested by the user.`,
      );
    }
  }
  const requestedSandbox = optionString(args, "sandbox");
  let sandbox: SandboxMode = (
    requestedSandbox ||
    recorded?.sandbox ||
    profile?.defaultSandbox ||
    config.defaultSandbox ||
    (recorded?.role === "advisor" ? "read-only" : "workspace-write")
  ) as SandboxMode;
  if (
    harness.type === "pi" &&
    !requestedSandbox &&
    !profile?.defaultSandbox &&
    sandbox === "workspace-write"
  ) {
    sandbox = "read-only";
  }
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    backend: harness.type,
    harness_id: harness.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args) ?? recorded?.agent_name ?? null,
    workdir,
    worktree,
    cwd: workdir,
    sandbox,
    resumeSessionId: sessionId,
    promptMode,
    outputMode,
    envOverrides,
    inheritLocalCredentials: harness.inheritLocalCredentials === true,
    inheritDesktopProviders: harness.inheritDesktopProviders === true,
  } as const;

  switch (harness.type) {
    case "pi": {
      if (sandbox === "workspace-write") {
        throw new Error(PI_WORKSPACE_WRITE_ERROR);
      }
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(base, () => [...piCommand, ...piArgs]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      return makePreparedRun(base, (_self, outFile) => {
        if (!outFile) {
          throw new Error("Codex resume requires a temporary output file.");
        }
        return [
          ...codexCommand,
          ...buildCodexResumeArgs({
            model,
            effort,
            sandbox,
            sessionId,
            skipGitRepoCheck: true,
            outFile,
            extraArgs,
          }),
        ];
      });
    }
    case "claude": {
      const claudeSandbox = resolveClaudeSandbox(
        sandbox,
        harness.allowFullAccess === true,
      );
      const claudeCommand = findClaudeCommand(resolveEnv, harness);
      const claudeArgs = buildClaudeArgs({
        model,
        effort,
        sandbox: claudeSandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox },
        () => [...claudeCommand, ...claudeArgs],
      );
    }
    case "gemini": {
      assertGeminiSandbox(sandbox);
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiArgs = buildGeminiArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      return makePreparedRun(base, () => [...geminiCommand, ...geminiArgs]);
    }
    case "opencode": {
      assertOpencodeSandbox(sandbox);
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeArgs = buildOpencodeArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(base, () => [
        ...opencodeCommand,
        ...opencodeArgs,
      ]);
    }
    case "dsh": {
      if (!sessionId) {
        throw new Error(DSH_RESUME_SESSION_REQUIRED_ERROR);
      }
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
      };
      return makePreparedRun(dshBase, (self, patchFile) => {
        if (!patchFile) {
          throw new Error(
            "DeepSeek Harness (dsh) resume requires a temporary patch overlay file.",
          );
        }
        const addDirs: string[] = [];
        if (Boolean(self.worktree) && sandbox !== "read-only") {
          const commonGitDir = resolveDshWorktreeAddDir(self.cwd);
          if (commonGitDir) addDirs.push(commonGitDir);
        }
        return [
          ...resolved.command,
          ...buildDshArgs({
            patchFile,
            sandbox,
            addDirs,
            resume: true,
            sessionId,
            extraArgs,
          }),
        ];
      });
    }
    case "copilot": {
      assertCopilotSandbox(sandbox);
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotArgs = buildCopilotArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        prompt,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, promptMode: "arg" },
        () => [...copilotCommand, ...copilotArgs],
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(base, () => [...cursorCommand, ...cursorArgs]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      return makePreparedRun(base, () => [...qwenCommand, ...qwenArgs]);
    }
    case "kimi": {
      assertKimiSandbox(sandbox);
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiArgs = buildKimiArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        prompt,
        extraArgs,
      });
      return makePreparedRun(
        { ...base, promptMode: "arg" },
        () => [...kimiCommand, ...kimiArgs],
      );
    }
    case "droid": {
      if (!sessionId) {
        throw new Error(DROID_RESUME_SESSION_REQUIRED_ERROR);
      }
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(base, () => [...droidCommand, ...droidArgs]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampArgs = buildAmpArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun(base, () => [...ampCommand, ...ampArgs]);
    }
    case "goose": {
      assertGooseSandbox(sandbox);
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseArgs = buildGooseArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      const gooseBase = {
        ...base,
        envOverrides: mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env),
      };
      return makePreparedRun(gooseBase, () => [
        ...gooseCommand,
        ...gooseArgs,
      ]);
    }
    case "acp": {
      if (!sessionId) {
        throw new Error(
          "ACP resume requires an explicit non-empty session_id.",
        );
      }
      const acpCommand = findAcpCommand(harness, resolveEnv);
      return makePreparedRun(base, () => [
        ...acpCommand,
        ...(extraArgs ?? []),
      ]);
    }
    case "custom": {
      const customCommand = findCustomCommand(harness, resolveEnv);
      return makePreparedRun(base, (self) => {
        const values = resolveCustomTemplateValues({
          prompt: self.prompt,
          model: self.model,
          effort: self.reasoning_effort,
          workdir: self.cwd,
          sessionId: self.resumeSessionId,
          sandbox: self.sandbox,
        });
        const customArgs = buildCustomArgs(harness, values, { resume: true });
        return [...customCommand, ...customArgs];
      });
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}

export function defaultConfigForEnv(
  env: NodeJS.ProcessEnv = process.env,
): UserConfig {
  return defaultUserConfig(env);
}

export { getMaxWorkers };
