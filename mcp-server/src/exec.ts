import fs from "node:fs";
import path from "node:path";
import type {
  BidirectionalSpec,
  FallbackCandidate,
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
  buildPiArgs,
  findPiCommand,
  resolvePiSandbox,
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
  CLAUDE_READ_ONLY_ALLOWED_TOOLS,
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
  probeBidirectionalCapability,
  type DetectedBidirectionalCapability,
} from "./bidirectional/index.ts";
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

function resolveFallbackTarget(params: {
  config: UserConfig;
  role: "execution" | "advisor" | undefined;
  currentHarness: HarnessConfig;
  currentModel: string;
}): { profile: ModelProfile; harness: HarnessConfig } | null {
  const { config, role, currentHarness, currentModel } = params;
  const rawFallbackId =
    role === "advisor"
      ? config.fallbackAdvisorProfile
      : config.fallbackExecutionProfile;
  const fallbackId = rawFallbackId?.trim();
  if (!fallbackId) return null;
  const fbProfile = config.models.find((profile) => profile.id === fallbackId);
  if (!fbProfile) return null;
  const fbHarness = config.harnesses[fbProfile.harness];
  if (!fbHarness || !fbHarness.enabled) return null;
  if (
    fbHarness.id === currentHarness.id &&
    fbProfile.model === currentModel
  ) {
    return null;
  }
  return { profile: fbProfile, harness: fbHarness };
}

function toFallbackCandidate(target: {
  profile: ModelProfile;
  harness: HarnessConfig;
}): FallbackCandidate {
  const candidate: FallbackCandidate = {
    profile_id: target.profile.id,
    harness_id: target.harness.id,
    model: target.profile.model,
  };
  if (target.profile.label) candidate.label = target.profile.label;
  return candidate;
}

function buildFallbackPrep(params: {
  config: UserConfig;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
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
    platform,
    args,
    role,
    resolvedSandbox,
    currentHarness,
    currentModel,
    workdir,
    prompt,
    contextFiles,
  } = params;
  // Default (autoFallback: false): never auto-switch models inside a job. The
  // Orchestrator decides whether to retry the primary model or dispatch the
  // fallback profile using fallbackCandidate metadata instead.
  if (config.policy?.autoFallback !== true) {
    return undefined;
  }
  // Honor executionMaxRetries / advisorMaxRetries: 0 disables automatic retries & fallback.
  const maxRetriesForRole =
    role === "advisor"
      ? (config.policy?.advisorMaxRetries ?? 1)
      : (config.policy?.executionMaxRetries ?? 1);
  if (maxRetriesForRole <= 0) {
    return undefined;
  }
  const target = resolveFallbackTarget({
    config,
    role,
    currentHarness,
    currentModel,
  });
  if (!target) return undefined;
  const fbProfile = target.profile;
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
        platform,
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
  usePiReadOnlyDefault: boolean,
): SandboxMode {
  const fromArgs = optionString(args, "sandbox");
  if (fromArgs) return fromArgs as SandboxMode;
  if (profile?.defaultSandbox) return profile.defaultSandbox;
  if (role === "advisor") return "read-only";
  const inherited = config.defaultSandbox ?? "workspace-write";
  if (usePiReadOnlyDefault && inherited === "workspace-write") {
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

const AMP_BIDIRECTIONAL_MODES = new Set([
  "smart",
  "rush",
  "deep",
  "free",
  "large",
]);

function filterPiRpcExtraArgs(extraArgs?: string[]): string[] {
  if (!extraArgs?.length) return [];
  const filtered: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (arg === "--print" || arg === "-p") continue;
    if (arg === "--mode") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) continue;
    filtered.push(arg);
  }
  return filtered;
}

function filterClaudeStreamExtraArgs(extraArgs?: string[]): string[] {
  if (!extraArgs?.length) return [];
  const filtered: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (arg === "--input-format" || arg === "--output-format") {
      i += 1;
      continue;
    }
    if (
      arg.startsWith("--input-format=") ||
      arg.startsWith("--output-format=")
    ) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

function resolveCommandResolvedPath(
  command: readonly string[],
): string | undefined {
  const first = command[0];
  if (!first) return undefined;
  if (command.length > 1) {
    const base = path.basename(first).toLowerCase();
    if (
      base === "node" ||
      base === "node.exe" ||
      path.resolve(first) === path.resolve(process.execPath)
    ) {
      return command[1];
    }
  }
  return first;
}

function probeHarnessCapability(params: {
  harness: HarnessConfig;
  command: readonly string[];
  sandbox: SandboxMode;
  env: NodeJS.ProcessEnv;
}): DetectedBidirectionalCapability | null {
  const { harness, command, sandbox, env } = params;
  let capability: DetectedBidirectionalCapability | null = null;
  try {
    capability = probeBidirectionalCapability({
      backend: harness.type,
      command,
      resolvedPath: resolveCommandResolvedPath(command),
      sandbox,
      env,
      transportPreference: harness.transport,
    });
  } catch {
    capability = null;
  }
  if (harness.transport === "oneshot") return null;
  return capability;
}

function allowOneShotFallbackFor(harness: HarnessConfig): boolean {
  return harness.type !== "acp" && harness.transport !== "bidirectional";
}

function createAcpBidirectionalSpec(params: {
  harness: HarnessConfig;
  command: string[];
  capability: DetectedBidirectionalCapability;
  extraArgs?: string[];
  validateOneShotFallback?: () => void;
}): BidirectionalSpec {
  const { harness, command, capability, extraArgs, validateOneShotFallback } =
    params;
  return {
    protocol: "acp",
    createCommand: () => [
      ...command,
      ...(capability.modeArgs ?? []),
      ...(extraArgs ?? []),
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback: allowOneShotFallbackFor(harness),
    ...(validateOneShotFallback ? { validateOneShotFallback } : {}),
  };
}

function createClaudeBidirectionalSpec(params: {
  command: string[];
  capability: DetectedBidirectionalCapability;
  model: string;
  effort: string | null;
  sandbox: SandboxMode;
  resume: boolean;
  sessionId: string | null;
  extraArgs?: string[];
  allowOneShotFallback: boolean;
}): BidirectionalSpec {
  const {
    command,
    capability,
    model,
    effort,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback,
  } = params;
  return {
    protocol: "claude-stream-json",
    createCommand: () => {
      const args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
      ...(model && model.toLowerCase() !== "default" ? ["--model", model] : []),
      ];
      if (capability.features?.claudeReplayUserMessages) {
        args.push("--replay-user-messages");
      }
      if (effort && !resume) {
        args.push("--effort", effort);
      }
      if (sandbox === "read-only") {
        args.push(
          "--permission-mode",
          "plan",
          "--allowedTools",
          CLAUDE_READ_ONLY_ALLOWED_TOOLS.join(","),
        );
      } else if (sandbox === "danger-full-access") {
        args.push("--dangerously-skip-permissions");
      } else if (sandbox === "workspace-write") {
        args.push("--permission-mode", "acceptEdits");
      }
      if (sandbox !== "danger-full-access") {
        if (capability.features?.claudePermissionPromptTool) {
          args.push("--permission-prompt-tool", "stdio");
        } else if (capability.features?.claudePermissionPromptsHost) {
          args.push("--permission-prompts", "host");
        }
      }
      if (resume) {
        if (sessionId) {
          args.push("--resume", sessionId);
        } else {
          args.push("--continue");
        }
      }
      args.push(...filterClaudeStreamExtraArgs(extraArgs));
      return [...command, ...args];
    },
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback,
  };
}

function createQwenBidirectionalSpec(params: {
  command: string[];
  capability: DetectedBidirectionalCapability;
  model: string;
  sandbox: SandboxMode;
  resume: boolean;
  sessionId: string | null;
  extraArgs?: string[];
  allowOneShotFallback: boolean;
}): BidirectionalSpec {
  const {
    command,
    capability,
    model,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback,
  } = params;
  return {
    protocol: "qwen-stream-json",
    createCommand: () => [
      ...command,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      ...(model && model.toLowerCase() !== "default" ? ["-m", model] : []),
      ...(sandbox === "read-only"
        ? ["--approval-mode", "plan"]
        : sandbox === "workspace-write"
          ? ["--approval-mode", "auto-edit"]
          : sandbox === "danger-full-access"
            ? ["--yolo"]
            : []),
      ...(resume ? ["--resume", sessionId || "latest"] : []),
      ...(extraArgs ?? []),
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback,
  };
}

function createAmpBidirectionalSpec(params: {
  command: string[];
  capability: DetectedBidirectionalCapability;
  model: string;
  sandbox: SandboxMode;
  resume: boolean;
  sessionId: string | null;
  extraArgs?: string[];
  allowOneShotFallback: boolean;
}): BidirectionalSpec {
  const {
    command,
    capability: _capability,
    model,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback,
  } = params;
  return {
    protocol: "amp-stream-json",
    createCommand: () => [
      ...command,
      ...(resume
        ? [
            "threads",
            "continue",
            ...(sessionId ? [sessionId] : []),
          ]
        : []),
      "--execute",
      "--stream-json",
      "--stream-json-input",
      ...(model && AMP_BIDIRECTIONAL_MODES.has(model.toLowerCase())
        ? ["--mode", model.toLowerCase()]
        : []),
      ...(sandbox === "danger-full-access"
        ? ["--dangerously-allow-all"]
        : []),
      ...(extraArgs ?? []),
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback,
  };
}

function createDroidBidirectionalSpec(params: {
  command: string[];
  capability: DetectedBidirectionalCapability;
  model: string;
  effort: string | null;
  sandbox: SandboxMode;
  extraArgs?: string[];
  allowOneShotFallback: boolean;
}): BidirectionalSpec {
  const {
    command,
    capability: _capability,
    model,
    effort,
    sandbox,
    extraArgs,
    allowOneShotFallback,
  } = params;
  return {
    protocol: "droid-jsonrpc",
    createCommand: () => [
      ...command,
      "exec",
      "--input-format",
      "stream-jsonrpc",
      "--output-format",
      "stream-jsonrpc",
      ...(model && model.toLowerCase() !== "default" ? ["-m", model] : []),
      ...(effort ? ["--reasoning-effort", effort] : []),
      ...(sandbox === "workspace-write"
        ? ["--auto", "medium"]
        : sandbox === "danger-full-access"
          ? ["--auto", "high"]
          : []),
      ...(extraArgs ?? []),
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback,
  };
}

export function prepareExec(
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
  configInput?: ConfigInput,
  internal: {
    fromFallback?: boolean;
    existingWorktree?: string | null;
    fallbackContextFiles?: string[];
    platform?: NodeJS.Platform;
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
  const platform = internal.platform ?? process.platform;
  const isAdvisor = role === "advisor" || (!role && profile?.role === "advisor");
  const allowWindowsPiWorkspaceWrite =
    harness.type === "pi" &&
    platform === "win32" &&
    harness.mapWorkspaceWriteToFullAccess === true &&
    !isAdvisor &&
    internal.fromFallback !== true;
  const effectiveRole = isAdvisor ? "advisor" : role;
  const resolvedSandbox = resolveSandbox(
    args,
    profile,
    config,
    effectiveRole,
    harness.type === "pi" && !allowWindowsPiWorkspaceWrite,
  );
  if (
    internal.fromFallback === true &&
    harness.type === "pi" &&
    resolvedSandbox === "workspace-write"
  ) {
    throw new Error(
      "Pi CLI fallback refuses sandbox 'workspace-write' to avoid escalating to 'danger-full-access'. Use 'read-only' or 'danger-full-access'.",
    );
  }
  const sandbox =
    harness.type === "pi"
      ? resolvePiSandbox(resolvedSandbox, {
          platform,
          mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite,
        })
      : resolvedSandbox;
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
          effectiveRole === "advisor"
            ? (config.policy?.advisorMaxRetries ?? 1)
            : (config.policy?.executionMaxRetries ?? 1),
        ),
      );
  const fallbackTarget =
    internal.fromFallback === true
      ? null
      : resolveFallbackTarget({
          config,
          role: effectiveRole,
          currentHarness: harness,
          currentModel: model,
        });
  const fallbackCandidate = fallbackTarget
    ? toFallbackCandidate(fallbackTarget)
    : null;
  const fallbackPrep = internal.fromFallback
    ? undefined
    : buildFallbackPrep({
        config,
        env,
        platform,
        args,
        role: effectiveRole,
        // The Windows Pi conversion applies only to the Pi invocation.
        resolvedSandbox,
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
    ...(effectiveRole ? { role: effectiveRole } : {}),
    workdir,
    worktree: existingWorktree,
    cwd: existingWorktree ?? workdir,
    maxRetries: configuredMaxRetries,
    sandbox,
    originSandbox: resolvedSandbox,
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
    ...(fallbackCandidate ? { fallbackCandidate } : {}),
  } as const;

  switch (harness.type) {
    case "pi": {
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs(
        { model, effort, sandbox, extraArgs },
        { platform, mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite },
      );
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        piCap?.protocol === "pi-rpc"
          ? {
              protocol: "pi-rpc",
              createCommand: () => [
                ...piCommand,
                "--mode",
                "rpc",
                ...(model && model.toLowerCase() !== "default"
                  ? ["--model", model]
                  : []),
                ...(effort ? ["--thinking", effort] : []),
                ...(sandbox === "read-only"
                  ? ["--tools", "read,grep,find,ls"]
                  : []),
                ...filterPiRpcExtraArgs(extraArgs),
              ],
              resolvedPath: resolveCommandResolvedPath(piCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...piCommand,
        ...piArgs,
      ]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      const codexCap = probeHarnessCapability({
        harness,
        command: codexCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        codexCap?.protocol === "codex-app-server"
          ? {
              protocol: "codex-app-server",
              createCommand: () => [
                ...codexCommand,
                ...(codexCap.modeArgs ?? []),
                ...(extraArgs ?? []),
              ],
              resolvedPath: resolveCommandResolvedPath(codexCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, (self, outFile) => {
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
      const claudeCap = probeHarnessCapability({
        harness,
        command: claudeCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        claudeCap?.protocol === "claude-stream-json"
          ? createClaudeBidirectionalSpec({
              command: claudeCommand,
              capability: claudeCap,
              model,
              effort,
              sandbox: claudeSandbox,
              resume: false,
              sessionId: null,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox, bidirectional },
        () => [...claudeCommand, ...claudeArgs],
      );
    }
    case "gemini": {
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiCap = probeHarnessCapability({
        harness,
        command: geminiCommand,
        sandbox,
        env: resolveEnv,
      });
      const geminiAcp = geminiCap?.protocol === "acp";
      let geminiOneShotArgs: string[] | null = null;
      if (!geminiAcp) {
        assertGeminiSandbox(sandbox);
        geminiOneShotArgs = buildGeminiArgs({
          model,
          effort,
          sandbox,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : undefined,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        geminiAcp && geminiCap
          ? createAcpBidirectionalSpec({
              harness,
              command: geminiCommand,
              capability: geminiCap,
              extraArgs,
              validateOneShotFallback: () => assertGeminiSandbox(sandbox),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertGeminiSandbox(sandbox);
        const args =
          geminiOneShotArgs ??
          buildGeminiArgs({
            model,
            effort,
            sandbox,
            extraArgs,
            prompt: promptMode === "arg" ? prompt : undefined,
          });
        return [...geminiCommand, ...args];
      });
    }
    case "opencode": {
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeCap = probeHarnessCapability({
        harness,
        command: opencodeCommand,
        sandbox,
        env: resolveEnv,
      });
      const opencodeAcp = opencodeCap?.protocol === "acp";
      let opencodeOneShotArgs: string[] | null = null;
      if (!opencodeAcp) {
        assertOpencodeSandbox(sandbox);
        opencodeOneShotArgs = buildOpencodeArgs({
          model,
          effort,
          sandbox,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        opencodeAcp && opencodeCap
          ? createAcpBidirectionalSpec({
              harness,
              command: opencodeCommand,
              capability: opencodeCap,
              extraArgs,
              validateOneShotFallback: () => assertOpencodeSandbox(sandbox),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertOpencodeSandbox(sandbox);
        const args =
          opencodeOneShotArgs ??
          buildOpencodeArgs({
            model,
            effort,
            sandbox,
            extraArgs,
          });
        return [...opencodeCommand, ...args];
      });
    }
    case "dsh": {
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshCap = probeHarnessCapability({
        harness,
        command: resolved.command,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        dshCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: resolved.command,
              capability: dshCap,
              extraArgs,
            })
          : null;
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
        bidirectional,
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
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotCap = probeHarnessCapability({
        harness,
        command: copilotCommand,
        sandbox,
        env: resolveEnv,
      });
      const copilotAcp = copilotCap?.protocol === "acp";
      let copilotOneShotArgs: string[] | null = null;
      if (!copilotAcp) {
        assertCopilotSandbox(sandbox);
        copilotOneShotArgs = buildCopilotArgs({
          model,
          effort,
          sandbox,
          prompt,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        copilotAcp && copilotCap
          ? createAcpBidirectionalSpec({
              harness,
              command: copilotCommand,
              capability: copilotCap,
              extraArgs,
              validateOneShotFallback: () => assertCopilotSandbox(sandbox),
            })
          : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertCopilotSandbox(sandbox);
          const args =
            copilotOneShotArgs ??
            buildCopilotArgs({
              model,
              effort,
              sandbox,
              prompt,
              extraArgs,
            });
          return [...copilotCommand, ...args];
        },
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorCap = probeHarnessCapability({
        harness,
        command: cursorCommand,
        sandbox,
        env: resolveEnv,
      });
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      const bidirectional: BidirectionalSpec | null =
        cursorCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: cursorCommand,
              capability: cursorCap,
              extraArgs,
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...cursorCommand,
        ...cursorArgs,
      ]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenCap = probeHarnessCapability({
        harness,
        command: qwenCommand,
        sandbox,
        env: resolveEnv,
      });
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      const bidirectional: BidirectionalSpec | null =
        qwenCap?.protocol === "qwen-stream-json"
          ? createQwenBidirectionalSpec({
              command: qwenCommand,
              capability: qwenCap,
              model,
              sandbox,
              resume: false,
              sessionId: null,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...qwenCommand,
        ...qwenArgs,
      ]);
    }
    case "kimi": {
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiCap = probeHarnessCapability({
        harness,
        command: kimiCommand,
        sandbox,
        env: resolveEnv,
      });
      const kimiAcp = kimiCap?.protocol === "acp";
      let kimiOneShotArgs: string[] | null = null;
      if (!kimiAcp) {
        assertKimiSandbox(sandbox);
        kimiOneShotArgs = buildKimiArgs({
          model,
          effort,
          sandbox,
          prompt,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        kimiAcp && kimiCap
          ? createAcpBidirectionalSpec({
              harness,
              command: kimiCommand,
              capability: kimiCap,
              extraArgs,
              validateOneShotFallback: () => assertKimiSandbox(sandbox),
            })
          : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertKimiSandbox(sandbox);
          const args =
            kimiOneShotArgs ??
            buildKimiArgs({
              model,
              effort,
              sandbox,
              prompt,
              extraArgs,
            });
          return [...kimiCommand, ...args];
        },
      );
    }
    case "droid": {
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidCap = probeHarnessCapability({
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv,
      });
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      const bidirectional: BidirectionalSpec | null =
        droidCap?.protocol === "droid-jsonrpc"
          ? createDroidBidirectionalSpec({
              command: droidCommand,
              capability: droidCap,
              model,
              effort,
              sandbox,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs,
      ]);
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
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        ampCap?.protocol === "amp-stream-json"
          ? createAmpBidirectionalSpec({
              command: ampCommand,
              capability: ampCap,
              model,
              sandbox,
              resume: false,
              sessionId: null,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...ampCommand,
        ...ampArgs,
      ]);
    }
    case "goose": {
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseCap = probeHarnessCapability({
        harness,
        command: gooseCommand,
        sandbox,
        env: resolveEnv,
      });
      const gooseAcp = gooseCap?.protocol === "acp";
      let gooseOneShotArgs: string[] | null = null;
      if (!gooseAcp) {
        assertGooseSandbox(sandbox);
        gooseOneShotArgs = buildGooseArgs({
          model,
          effort,
          sandbox,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        gooseAcp && gooseCap
          ? createAcpBidirectionalSpec({
              harness,
              command: gooseCommand,
              capability: gooseCap,
              extraArgs,
              validateOneShotFallback: () => assertGooseSandbox(sandbox),
            })
          : null;
      const gooseBase = {
        ...base,
        envOverrides:
          sandbox === "danger-full-access"
            ? mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env)
            : mergeResolvedEnv(harness.env, { GOOSE_MODE: "approve" }),
        bidirectional,
      };
      return makePreparedRun(gooseBase, () => {
        assertGooseSandbox(sandbox);
        const args =
          gooseOneShotArgs ??
          buildGooseArgs({
            model,
            effort,
            sandbox,
            extraArgs,
          });
        return [...gooseCommand, ...args];
      });
    }
    case "acp": {
      const acpCommand = findAcpCommand(harness, resolveEnv);
      const acpCap = probeHarnessCapability({
        harness,
        command: acpCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        acpCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: acpCommand,
              capability: acpCap,
              extraArgs,
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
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
  platform: NodeJS.Platform = process.platform,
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
  const roleArg = optionString(args, "role");
  const isAdvisor =
    roleArg === "advisor" ||
    (!roleArg && (recorded?.role === "advisor" || profile?.role === "advisor"));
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
  if (isAdvisor && effort && !allowUserGatedEffort) {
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
  const allowWindowsPiWorkspaceWrite =
    harness.type === "pi" &&
    platform === "win32" &&
    harness.mapWorkspaceWriteToFullAccess === true &&
    !isAdvisor;
  let resolvedSandbox: SandboxMode;
  if (isAdvisor && !requestedSandbox) {
    resolvedSandbox = "read-only";
  } else {
    resolvedSandbox = (
      requestedSandbox ||
      recorded?.sandbox ||
      profile?.defaultSandbox ||
      (isAdvisor ? "read-only" : undefined) ||
      config.defaultSandbox ||
      (isAdvisor ? "read-only" : "workspace-write")
    ) as SandboxMode;
  }
  if (
    harness.type === "pi" &&
    !allowWindowsPiWorkspaceWrite &&
    !requestedSandbox &&
    !profile?.defaultSandbox &&
    resolvedSandbox === "workspace-write"
  ) {
    resolvedSandbox = "read-only";
  }
  const sandbox =
    harness.type === "pi"
      ? resolvePiSandbox(resolvedSandbox, {
          platform,
          mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite,
        })
      : resolvedSandbox;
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
    ...(isAdvisor ? { role: "advisor" as const } : {}),
    workdir,
    worktree,
    cwd: worktree ?? workdir,
    sandbox,
    originSandbox: resolvedSandbox,
    resumeSessionId: sessionId,
    promptMode,
    outputMode,
    envOverrides,
    inheritLocalCredentials: harness.inheritLocalCredentials === true,
    inheritDesktopProviders: harness.inheritDesktopProviders === true,
  } as const;

  switch (harness.type) {
    case "pi": {
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs(
        { model, effort, sandbox, resume: true, sessionId, extraArgs },
        { platform, mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite },
      );
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        piCap?.protocol === "pi-rpc"
          ? {
              protocol: "pi-rpc",
              createCommand: () => [
                ...piCommand,
                "--mode",
                "rpc",
                ...(model && model.toLowerCase() !== "default"
                  ? ["--model", model]
                  : []),
                ...(effort ? ["--thinking", effort] : []),
                ...(sandbox === "read-only"
                  ? ["--tools", "read,grep,find,ls"]
                  : []),
                ...(sessionId ? ["--session", sessionId] : ["--continue"]),
                ...filterPiRpcExtraArgs(extraArgs),
              ],
              resolvedPath: resolveCommandResolvedPath(piCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...piCommand,
        ...piArgs,
      ]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      const codexCap = probeHarnessCapability({
        harness,
        command: codexCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        codexCap?.protocol === "codex-app-server"
          ? {
              protocol: "codex-app-server",
              createCommand: () => [
                ...codexCommand,
                ...(codexCap.modeArgs ?? []),
                ...(extraArgs ?? []),
              ],
              resolvedPath: resolveCommandResolvedPath(codexCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, (_self, outFile) => {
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
      const claudeCap = probeHarnessCapability({
        harness,
        command: claudeCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        claudeCap?.protocol === "claude-stream-json"
          ? createClaudeBidirectionalSpec({
              command: claudeCommand,
              capability: claudeCap,
              model,
              effort,
              sandbox: claudeSandbox,
              resume: true,
              sessionId,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox, bidirectional },
        () => [...claudeCommand, ...claudeArgs],
      );
    }
    case "gemini": {
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiCap = probeHarnessCapability({
        harness,
        command: geminiCommand,
        sandbox,
        env: resolveEnv,
      });
      const geminiAcp = geminiCap?.protocol === "acp";
      let geminiOneShotArgs: string[] | null = null;
      if (!geminiAcp) {
        assertGeminiSandbox(sandbox);
        geminiOneShotArgs = buildGeminiArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : undefined,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        geminiAcp && geminiCap
          ? createAcpBidirectionalSpec({
              harness,
              command: geminiCommand,
              capability: geminiCap,
              extraArgs,
              validateOneShotFallback: () => assertGeminiSandbox(sandbox),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertGeminiSandbox(sandbox);
        const args =
          geminiOneShotArgs ??
          buildGeminiArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            extraArgs,
            prompt: promptMode === "arg" ? prompt : undefined,
          });
        return [...geminiCommand, ...args];
      });
    }
    case "opencode": {
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeCap = probeHarnessCapability({
        harness,
        command: opencodeCommand,
        sandbox,
        env: resolveEnv,
      });
      const opencodeAcp = opencodeCap?.protocol === "acp";
      let opencodeOneShotArgs: string[] | null = null;
      if (!opencodeAcp) {
        assertOpencodeSandbox(sandbox);
        opencodeOneShotArgs = buildOpencodeArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        opencodeAcp && opencodeCap
          ? createAcpBidirectionalSpec({
              harness,
              command: opencodeCommand,
              capability: opencodeCap,
              extraArgs,
              validateOneShotFallback: () => assertOpencodeSandbox(sandbox),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertOpencodeSandbox(sandbox);
        const args =
          opencodeOneShotArgs ??
          buildOpencodeArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            extraArgs,
          });
        return [...opencodeCommand, ...args];
      });
    }
    case "dsh": {
      if (!sessionId) {
        throw new Error(DSH_RESUME_SESSION_REQUIRED_ERROR);
      }
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshCap = probeHarnessCapability({
        harness,
        command: resolved.command,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        dshCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: resolved.command,
              capability: dshCap,
              extraArgs,
            })
          : null;
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
        bidirectional,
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
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotCap = probeHarnessCapability({
        harness,
        command: copilotCommand,
        sandbox,
        env: resolveEnv,
      });
      const copilotAcp = copilotCap?.protocol === "acp";
      let copilotOneShotArgs: string[] | null = null;
      if (!copilotAcp) {
        assertCopilotSandbox(sandbox);
        copilotOneShotArgs = buildCopilotArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          prompt,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        copilotAcp && copilotCap
          ? createAcpBidirectionalSpec({
              harness,
              command: copilotCommand,
              capability: copilotCap,
              extraArgs,
              validateOneShotFallback: () => assertCopilotSandbox(sandbox),
            })
          : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertCopilotSandbox(sandbox);
          const args =
            copilotOneShotArgs ??
            buildCopilotArgs({
              model,
              effort,
              sandbox,
              resume: true,
              sessionId,
              prompt,
              extraArgs,
            });
          return [...copilotCommand, ...args];
        },
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorCap = probeHarnessCapability({
        harness,
        command: cursorCommand,
        sandbox,
        env: resolveEnv,
      });
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      const bidirectional: BidirectionalSpec | null =
        cursorCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: cursorCommand,
              capability: cursorCap,
              extraArgs,
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...cursorCommand,
        ...cursorArgs,
      ]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenCap = probeHarnessCapability({
        harness,
        command: qwenCommand,
        sandbox,
        env: resolveEnv,
      });
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      });
      const bidirectional: BidirectionalSpec | null =
        qwenCap?.protocol === "qwen-stream-json"
          ? createQwenBidirectionalSpec({
              command: qwenCommand,
              capability: qwenCap,
              model,
              sandbox,
              resume: true,
              sessionId,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...qwenCommand,
        ...qwenArgs,
      ]);
    }
    case "kimi": {
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiCap = probeHarnessCapability({
        harness,
        command: kimiCommand,
        sandbox,
        env: resolveEnv,
      });
      const kimiAcp = kimiCap?.protocol === "acp";
      let kimiOneShotArgs: string[] | null = null;
      if (!kimiAcp) {
        assertKimiSandbox(sandbox);
        kimiOneShotArgs = buildKimiArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          prompt,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        kimiAcp && kimiCap
          ? createAcpBidirectionalSpec({
              harness,
              command: kimiCommand,
              capability: kimiCap,
              extraArgs,
              validateOneShotFallback: () => assertKimiSandbox(sandbox),
            })
          : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertKimiSandbox(sandbox);
          const args =
            kimiOneShotArgs ??
            buildKimiArgs({
              model,
              effort,
              sandbox,
              resume: true,
              sessionId,
              prompt,
              extraArgs,
            });
          return [...kimiCommand, ...args];
        },
      );
    }
    case "droid": {
      if (!sessionId) {
        throw new Error(DROID_RESUME_SESSION_REQUIRED_ERROR);
      }
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidCap = probeHarnessCapability({
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv,
      });
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      const bidirectional: BidirectionalSpec | null =
        droidCap?.protocol === "droid-jsonrpc"
          ? createDroidBidirectionalSpec({
              command: droidCommand,
              capability: droidCap,
              model,
              effort,
              sandbox,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs,
      ]);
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
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        ampCap?.protocol === "amp-stream-json"
          ? createAmpBidirectionalSpec({
              command: ampCommand,
              capability: ampCap,
              model,
              sandbox,
              resume: true,
              sessionId,
              extraArgs,
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...ampCommand,
        ...ampArgs,
      ]);
    }
    case "goose": {
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseCap = probeHarnessCapability({
        harness,
        command: gooseCommand,
        sandbox,
        env: resolveEnv,
      });
      const gooseAcp = gooseCap?.protocol === "acp";
      let gooseOneShotArgs: string[] | null = null;
      if (!gooseAcp) {
        assertGooseSandbox(sandbox);
        gooseOneShotArgs = buildGooseArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs,
        });
      }
      const bidirectional: BidirectionalSpec | null =
        gooseAcp && gooseCap
          ? createAcpBidirectionalSpec({
              harness,
              command: gooseCommand,
              capability: gooseCap,
              extraArgs,
              validateOneShotFallback: () => assertGooseSandbox(sandbox),
            })
          : null;
      const gooseBase = {
        ...base,
        envOverrides:
          sandbox === "danger-full-access"
            ? mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env)
            : mergeResolvedEnv(harness.env, { GOOSE_MODE: "approve" }),
        bidirectional,
      };
      return makePreparedRun(gooseBase, () => {
        assertGooseSandbox(sandbox);
        const args =
          gooseOneShotArgs ??
          buildGooseArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            extraArgs,
          });
        return [...gooseCommand, ...args];
      });
    }
    case "acp": {
      if (!sessionId) {
        throw new Error(
          "ACP resume requires an explicit non-empty session_id.",
        );
      }
      const acpCommand = findAcpCommand(harness, resolveEnv);
      const acpCap = probeHarnessCapability({
        harness,
        command: acpCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        acpCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: acpCommand,
              capability: acpCap,
              extraArgs,
            })
          : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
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
