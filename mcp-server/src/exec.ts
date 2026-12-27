import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Backend,
  CollabAttemptBinding,
  CollabHarness,
  CollabRunConfig,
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
  getDefaultModel,
  MODEL_DEFAULT_EFFORT,
  MODEL_SUPPORTED_EFFORTS,
  VALID_REASONING_EFFORTS,
} from "./effort.ts";
import { isDirectory, isFile } from "./discovery.ts";
import {
  buildPiArgs,
  findPiCommand,
  resolvePiSandbox,
} from "./backends/pi.ts";
import {
  buildCodexCollabArgs,
  buildCodexExecArgs,
  buildCodexResumeArgs,
  findCodexCommand,
} from "./backends/codex.ts";
import {
  findClaudeCommand,
  buildClaudeArgs,
  resolveClaudeSandbox,
  appendClaudePermissions,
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
  buildAmpCollabMcpConfigJson,
  findAmpCommand,
} from "./backends/amp.ts";
import {
  assertGooseSandbox,
  buildGooseArgs,
  buildGooseCollabExtensionArg,
  findGooseCommand,
} from "./backends/goose.ts";
import { findAcpCommand } from "./backends/acp.ts";
import {
  buildCustomArgs,
  findCustomCommand,
  resolveCustomTemplateValues,
} from "./backends/custom.ts";
import { createTempWorkspace, worktreeCwd } from "./worktree.ts";
import {
  consumePlanGrant,
  isStrictlyInsidePath,
  isSupportedPlanName,
  isValidConversationId,
  normalizeContainmentPath,
  type PlanGrantTool,
} from "./plan-grants.ts";
import type { SessionRecord, SessionStore } from "./sessions.ts";
import { resolveTrustedEnvConversationId } from "./collab-grants.ts";
import {
  probeBidirectionalCapability,
  type DetectedBidirectionalCapability,
} from "./bidirectional/index.ts";
import {
  ConfigStore,
  activeDefaultProfile,
  defaultUserConfig,
  getEffectiveHomeDir,
  getEffectiveModelEfforts,
  getModelDefaultEffort,
  getModelUserGatedEfforts,
  type HarnessConfig,
  type ModelProfile,
  type UserConfig,
} from "./user-config.ts";

export const COLLAB_SUPPORTED_BACKENDS = new Set<Backend>([
  "codex", "claude", "pi", "dsh", "acp", "gemini", "opencode", "copilot",
  "goose", "kimi", "qwen", "amp", "cursor", "droid",
]);

class UnsupportedCollabTransport extends Error {}

export function qualifyCollabHarness(
  backend: Backend,
  harnessName?: string,
  options?: { transport?: string | null },
): CollabHarness {
  const label = harnessName || backend;
  if (backend === "custom") {
    throw new UnsupportedCollabTransport(`${label}: inter-worker collaboration does not support 'custom' harnesses.`);
  }
  if ((backend === "cursor" || backend === "droid") && options?.transport && options.transport !== "acp") {
    const command = backend === "cursor" ? "cursor-agent acp" : "droid exec --output-format acp";
    const dir = backend === "cursor" ? ".cursor" : ".factory";
    throw new UnsupportedCollabTransport(
      `${label}: collaboration requires ACP transport (${command}). Other modes lack a per-invocation MCP flag ` +
      `and would require modifying ~/${dir}/mcp.json or ${dir}/mcp.json.`,
    );
  }
  return backend;
}

function requireCollabAcp(harness: HarnessConfig, spec: BidirectionalSpec | null) {
  qualifyCollabHarness(harness.type, harness.displayName, { transport: spec?.protocol ?? "one-shot" });
  return spec && {
    ...spec,
    allowOneShotFallback: false,
    validateOneShotFallback: () => {
      qualifyCollabHarness(harness.type, harness.displayName, { transport: "one-shot" });
    },
  };
}

export function resolveCollabScriptPath(
  kind: "mcp" | "pi-ext",
  baseDir = path.dirname(fileURLToPath(import.meta.url)),
): string {
  const name = "collab-" + kind;
  for (const dir of [baseDir, path.join(baseDir, "../dist"), path.join(baseDir, "../../plugin/bin")]) {
    const file = path.join(dir, name + ".mjs");
    if (isFile(file)) return file;
  }
  return path.join(baseDir, name + ".ts");
}

export function resolveCollabNodeExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_NODE_EXE?.trim();
  if (override && isFile(override)) return path.resolve(override);
  if (/^node(?:\.exe)?$/i.test(path.basename(process.execPath))) return path.resolve(process.execPath);
  for (const dir of (env.PATH ?? env.Path ?? env.path ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
    if (isFile(file)) return path.resolve(file);
  }
  return path.resolve(process.execPath);
}

export function applyCollabPromptPreamble(prep: PreparedRun, preamble: string): void {
  if (prep.collabPreambleApplied) return;
  prep.collabPreambleApplied = true;
  prep.displayPrompt ??= prep.prompt;
  const prefix = preamble + "\n\n";
  if (!prep.prompt.startsWith(prefix)) prep.prompt = prefix + prep.prompt;
  const fallback = prep.fallbackPrep;
  if (fallback) {
    prep.fallbackPrep = worktree => {
      const next = fallback(worktree);
      if (next) applyCollabPromptPreamble(next, preamble);
      return next;
    };
  }
}

interface CollabOptions {
  collab?: boolean;
  collabGroupId?: string | null;
  collabPeerHandle?: string | null;
  collabRunConfig?: CollabRunConfig | null;
}

function collabFields(harness: HarnessConfig, options: CollabOptions) {
  qualifyCollabHarness(harness.type, harness.displayName);
  const collab = options.collabRunConfig ?? null;
  return {
    disableSessionPool: true,
    collab,
    collab_group_id: options.collabGroupId ?? collab?.groupId ?? null,
    collab_peer_handle: options.collabPeerHandle ?? collab?.peerHandle ?? null,
  };
}

function codexCollabArgs(binding: CollabAttemptBinding, env: NodeJS.ProcessEnv) {
  return buildCodexCollabArgs(resolveCollabNodeExecutable(env), resolveCollabScriptPath("mcp"), binding.bootstrapPath);
}

function claudeCollabOptions(binding: CollabAttemptBinding) {
  return {
    collabMcpConfigPath: binding.mcpConfigPath,
    collabAllowedTools: binding.allowedCollabTools && [...binding.allowedCollabTools],
  };
}

function optionString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}

export const MAX_CONTEXT_FILES = 32;

function formatContextFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export const MAX_PLAN_FILE_BYTES = 24576;

function planAllowed(target: string, local: boolean, id: string, env: NodeJS.ProcessEnv, home: string): boolean {
  const roots = ["antigravity", "antigravity-cli", "antigravity-ide"].map(
    (name) => path.join(home, ".gemini", name, "brain"),
  );
  if (env.AGY_BRAIN_DIR?.trim()) roots.push(env.AGY_BRAIN_DIR.trim());
  let inBrain = false;
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const brain = fs.realpathSync(root);
    if (!isStrictlyInsidePath(brain, target)) continue;
    // Brain ownership takes precedence even when the caller selects an ancestor workdir.
    if (!isValidConversationId(id)) return false;
    const [owner] = path.relative(brain, target).split(path.sep);
    if (owner !== id || !isStrictlyInsidePath(path.join(brain, id), target)) return false;
    inBrain = true;
  }
  return local || inBrain;
}

interface PlanAuthorization {
  grantConversationId?: string | null;
  grantTool?: PlanGrantTool;
  authorizedPlanPaths?: ReadonlySet<string>;
}

export function resolvePlanFile(
  workdir: string,
  rawPlanFile: unknown,
  options: PlanAuthorization & { conversationId?: string | null; env?: NodeJS.ProcessEnv; home?: string } = {},
): { path: string | null; header: string } {
  if (rawPlanFile === undefined) return { path: null, header: "" };
  if (typeof rawPlanFile !== "string") throw new Error("'plan_file' must be a string.");
  const file = rawPlanFile.trim();
  if (!file) return { path: null, header: "" };
  const realWorkdir = fs.realpathSync(workdir);
  const candidate = path.resolve(workdir, file);
  let target: string;
  try {
    target = fs.realpathSync(candidate);
  } catch {
    throw new Error(`Cannot resolve plan_file: ${file}`);
  }
  const local = isStrictlyInsidePath(realWorkdir, target);
  const env = options.env ?? process.env;
  const home = options.home ?? getEffectiveHomeDir(env);
  const preAuthorized = options.authorizedPlanPaths?.has(normalizeContainmentPath(target)) === true;
  if (options.authorizedPlanPaths !== undefined && !preAuthorized) {
    throw new Error("'plan_file' changed during batch preparation.");
  }
  const directlyAllowed = !preAuthorized && planAllowed(target, local, options.conversationId ?? "", env, home);
  const supported = isSupportedPlanName(path.basename(file)) && isSupportedPlanName(path.basename(target));
  const stat = fs.statSync(target, { bigint: true });
  let grantConsumed = false;
  if (directlyAllowed && options.grantTool) {
    // Retire a hook ticket even when the workdir or trusted host already grants access.
    const conversationId = options.grantConversationId || options.conversationId || "";
    if (isValidConversationId(conversationId)) {
      consumePlanGrant({ target, conversationId, tool: options.grantTool, env });
    }
  }
  if (!preAuthorized && !directlyAllowed) {
    if (options.grantTool && options.grantConversationId && supported && stat.isFile()) {
      grantConsumed = consumePlanGrant({
        target, conversationId: options.grantConversationId, tool: options.grantTool, env,
      });
    }
    if (!grantConsumed) {
      throw new Error("Refusing plan_file outside workdir and the current conversation's brain directory.");
    }
  }
  if (!supported) {
    throw new Error("Unsafe or unsupported plan_file name. Use a non-secret text plan.");
  }
  if (!stat.isFile()) throw new Error("'plan_file' must be a regular file.");
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.realpathSync(candidate);
    const verified = fs.statSync(current, { bigint: true });
    if (
      current !== target || !opened.isFile() ||
      opened.ino !== stat.ino || opened.dev !== stat.dev ||
      opened.ino !== verified.ino || opened.dev !== verified.dev ||
      (!preAuthorized && !grantConsumed && !planAllowed(current, local, options.conversationId ?? "", env, home))
    ) {
      throw new Error("'plan_file' changed while opening.");
    }
    const buffer = Buffer.alloc(MAX_PLAN_FILE_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const truncated = size > MAX_PLAN_FILE_BYTES;
    const bytes = buffer.subarray(0, Math.min(size, MAX_PLAN_FILE_BYTES));
    // Streaming decoding drops only the unfinished code point at the byte limit.
    let content = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(content)) throw new Error("'plan_file' must be UTF-8 text.");
    if (truncated) content += `\n[Truncated at ${MAX_PLAN_FILE_BYTES} bytes]`;
    const displayPath = local ? path.relative(realWorkdir, target) : target;
    return {
      path: target,
      header: `[Attached Plan — follow this specification faithfully (source: ${displayPath})]\n${content}`,
    };
  } finally {
    fs.closeSync(fd);
  }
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
  configInput?: ConfigInput;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  args: Record<string, unknown>;
  role: "execution" | "advisor" | undefined;
  resolvedSandbox: SandboxMode;
  currentHarness: HarnessConfig;
  currentModel: string;
  workdir: string;
  prompt: string;
  displayPrompt?: string;
  contextFiles: string[];
}): ((existingWorktree?: string | null) => PreparedRun | null) | undefined {
  const {
    config,
    configInput,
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
  if (args.collab === true) {
    try {
      qualifyCollabHarness(target.harness.type, target.harness.id);
    } catch {
      return undefined;
    }
  }
  const fbProfile = target.profile;
  const requestedWorktree = args.worktree === true;
  return (existingWorktree?: string | null) => {
    // Never fall back into the main workspace when worktree isolation was
    // requested but no isolated worktree path is available (H3).
    if (requestedWorktree && !existingWorktree) {
      return null;
    }
    const liveConfig = configInput ? resolveConfigContext(env, configInput).config : config;
    try {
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
        liveConfig,
        {
          fromFallback: true,
          existingWorktree: existingWorktree ?? null,
          fallbackContextFiles: contextFiles,
          displayPrompt: params.displayPrompt,
          platform,
        },
      );
    } catch (error) {
      if (args.collab && error instanceof UnsupportedCollabTransport) return null;
      throw error;
    }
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

export function findProfile(
  config: UserConfig,
  raw: string,
  harnessId?: string,
  profileId?: string,
): ModelProfile | undefined {
  const profiles = harnessId
    ? config.models.filter((entry) => entry.harness === harnessId)
    : config.models;
  const recorded = profileId && profiles.find((entry) => entry.id === profileId);
  if (recorded) return recorded;
  const needle = raw.trim();
  if (!needle) return undefined;
  const exact = profiles.find((entry) => entry.id === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  const matches = (value: string) => value.toLowerCase() === lower;
  return profiles.find((profile) => {
    if (matches(profile.id) || matches(profile.model) || profile.aliases?.some(matches)) {
      return true;
    }
    return config.harnesses[profile.harness]?.type === "pi" &&
      canonicalPiModel(profile.model).toLowerCase() === canonicalPiModel(lower);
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
  const profile = activeDefaultProfile(config, role) ?? config.models[0];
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
    const profile = findProfile(config, rawModel, harness.id);
    if (profile) {
      return { harness, model: profile.model, profile };
    }
    const model =
      harness.type === "pi" ? canonicalPiModel(rawModel) : rawModel;
    return {
      harness,
      model,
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
      const profile = findProfile(config, rest, harness.id);
      if (profile) {
        return { harness, model: profile.model, profile };
      }
      const model = harness.type === "pi" ? canonicalPiModel(rest) : rest;
      return {
        harness,
        model,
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
  return resolveDefaultProfileTarget(config, "execution");
}

export function resolveEffortForTarget(
  model: string,
  profile: ModelProfile | undefined,
  requestedRaw: string | null,
  allowUserGatedEffort: boolean,
  role?: DispatchRole,
): string | null {
  const override = role && profile?.roleEfforts?.[role];
  const roleLabel = override ? ` for role '${role}'` : "";
  const configured = getEffectiveModelEfforts(profile, role);
  const effectiveAllowed: readonly string[] | undefined =
    configured.length ? configured : MODEL_SUPPORTED_EFFORTS[model];
  const fallback = MODEL_DEFAULT_EFFORT[model];
  const defaultEffort = getModelDefaultEffort(profile, role) ??
    (!override && fallback && (!effectiveAllowed || effectiveAllowed.includes(fallback)) ? fallback : null);
  const effort = requestedRaw?.trim() || defaultEffort;
  if (!effort) return null;
  if (effectiveAllowed && !effectiveAllowed.includes(effort)) {
    throw new Error(
      `Error: reasoning_effort '${effort}' is not allowed on '${profile?.id || model}'${roleLabel} (allowed: ${effectiveAllowed.join(", ")}).`,
    );
  }
  if (!(VALID_REASONING_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error(
      `Error: invalid reasoning_effort '${effort}'${roleLabel}. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
    );
  }
  if (!allowUserGatedEffort && getModelUserGatedEfforts(profile, role).includes(effort)) {
    throw new Error(
      `reasoning_effort '${effort}' is user-gated on model '${profile?.id || model}'${roleLabel} (userGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`,
    );
  }
  return effort;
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

export function assertAuditOnlyAllows(
  config: UserConfig,
  role: DispatchRole,
  sandbox: SandboxMode,
  harnessType?: HarnessConfig["type"],
): void {
  if (config.policy.auditOnly !== true) return;
  if (harnessType === "custom") {
    throw new Error(
      "Audit-only mode is enabled (policy.auditOnly=true): custom harnesses are blocked because read-only sandbox enforcement cannot be verified from command templates. Disable Audit-only mode in Workers Monitor -> Settings or use a built-in read-only Advisor harness.",
    );
  }
  if (role === "advisor" && sandbox === "read-only") return;
  throw new Error(
    "Audit-only mode is enabled (policy.auditOnly=true): only read-only Advisor audits (role: 'advisor', sandbox: 'read-only') are allowed. Disable Audit-only mode in Workers Monitor -> Settings to run execution or write-enabled workers.",
  );
}

function makePreparedRun(
  params: Omit<PreparedRun, "createCommand" | "prepareWorkspace"> & {
    useWorktree?: boolean;
  },
  createCommand: (self: PreparedRun, outFile: string | null, binding?: CollabAttemptBinding | null) => string[],
): PreparedRun {
  const prepared = {
    ...params,
    createCommand: (outFile, binding) => createCommand(prepared, outFile, binding),
  } as PreparedRun;
  if (prepared.disableSessionPool) {
    if (prepared.bidirectional) prepared.bidirectional.skipCapabilityCacheOnFailure = true;
    const fallback = prepared.fallbackPrep;
    if (fallback) {
      // The broker can attach the peer after preparation, once a job ID exists.
      prepared.fallbackPrep = worktree => {
        const next = fallback(worktree);
        if (next) {
          next.collab = prepared.collab;
          next.collab_group_id = prepared.collab_group_id;
          next.collab_peer_handle = prepared.collab_peer_handle;
        }
        return next;
      };
    }
  }
  if (params.useWorktree && !params.worktree) {
    // Deferred until slot acquisition so cancelled jobs never leak worktrees.
    // Tracked for ALL backends including Codex so fallback/resume preserve isolation (H3).
    prepared.prepareWorkspace = () => createTempWorkspace(prepared.workdir);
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

function filterPiRpcExtraArgs(extraArgs?: string[], preserveSeparator = false): string[] {
  if (!extraArgs?.length) return [];
  const filtered: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (preserveSeparator && arg === "--") {
      filtered.push(...extraArgs.slice(i));
      break;
    }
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
  preferAcp?: boolean;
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
  if (params.preferAcp && capability?.alternateAcpArgs) {
    return { protocol: "acp", modeArgs: capability.alternateAcpArgs };
  }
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

function createPiBidirectionalSpec(
  command: string[],
  options: Parameters<typeof buildPiArgs>[0],
  allowOneShotFallback: boolean,
): BidirectionalSpec {
  return {
    protocol: "pi-rpc",
    createCommand: binding => [
      ...command,
      ...buildPiArgs({
        ...options,
        rpc: true,
        extraArgs: filterPiRpcExtraArgs(options.extraArgs, Boolean(binding)),
        collabExtensionPath: binding ? resolveCollabScriptPath("pi-ext") : undefined,
      }),
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback,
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
    createCommand: binding => {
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
      appendClaudePermissions(args, binding ? { sandbox, ...claudeCollabOptions(binding) } : { sandbox });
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

function ampCollabConfig(binding: CollabAttemptBinding, env: NodeJS.ProcessEnv) {
  return buildAmpCollabMcpConfigJson(resolveCollabNodeExecutable(env), resolveCollabScriptPath("mcp"), binding.bootstrapPath);
}

function createAmpBidirectionalSpec(params: {
  resolveEnv: NodeJS.ProcessEnv;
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
    createCommand: (binding) => [
      ...command,
      ...(binding ? ["--mcp-config", ampCollabConfig(binding, params.resolveEnv)] : []),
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
  internal: PlanAuthorization & CollabOptions & {
    inheritedRole?: DispatchRole;
    fromFallback?: boolean;
    existingWorktree?: string | null;
    fallbackContextFiles?: string[];
    trustedConversationId?: string | null;
    displayPrompt?: string;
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
  const role = (roleArg || internal.inheritedRole) as DispatchRole | undefined;
  const target = resolveHarnessTarget(config, explicitHarness, requestedModel, {
    env,
    hasFile,
    role,
  });
  const { harness, profile } = target;
  const collaboration = (internal.collab ?? args.collab) === true
    ? collabFields(harness, { ...args, ...internal })
    : undefined;
  const resolveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(harness.env ?? {}),
  };
  const model =
    harness.type === "pi" ? canonicalPiModel(target.model) : target.model;

  const isAdvisor = role === "advisor" ||
    (!role && !!(explicitHarness || requestedModel) && profile?.role === "advisor");
  const requestedEffort = optionString(args, "reasoning_effort");
  const effectiveEffortRole: DispatchRole = isAdvisor ? "advisor" : "execution";
  const effort = resolveEffortForTarget(
    model,
    profile,
    requestedEffort,
    args.allow_user_gated_effort === true,
    effectiveEffortRole,
  );

  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const platform = internal.platform ?? process.platform;
  const allowWindowsPiWorkspaceWrite =
    harness.type === "pi" &&
    platform === "win32" &&
    harness.mapWorkspaceWriteToFullAccess === true &&
    !isAdvisor &&
    internal.fromFallback !== true;
  // Record inferred execution when a later resume could otherwise pick a different policy.
  const effectiveRole = isAdvisor || profile?.role === "advisor" || profile?.roleEfforts
    ? effectiveEffortRole
    : role;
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
  assertAuditOnlyAllows(config, effectiveEffortRole, sandbox, harness.type);
  const useWorktree = args.worktree === true;
  const skipGitRepoCheck =
    args.skip_git_repo_check === undefined
      ? true
      : args.skip_git_repo_check === true;
  let context: { relativePaths: string[]; header: string };
  let prompt: string;
  let displayPrompt = internal.displayPrompt;
  let planFilePath: string | null = null;
  if (internal.fromFallback) {
    context = {
      relativePaths: [...(internal.fallbackContextFiles ?? [])],
      header: "",
    };
    prompt = rawPrompt;
  } else {
    context = resolveContextFiles(workdir, args.context_files);
    const plan = resolvePlanFile(workdir, args.plan_file, {
      grantConversationId: internal.grantConversationId,
      grantTool: internal.grantTool,
      authorizedPlanPaths: internal.authorizedPlanPaths,
      conversationId: internal.trustedConversationId === undefined
        ? resolveTrustedEnvConversationId(env)
        : internal.trustedConversationId,
      env,
    });
    planFilePath = plan.path;
    if (plan.path) {
      const root = fs.realpathSync(workdir);
      const displayPath = isStrictlyInsidePath(root, plan.path) ? path.relative(root, plan.path) : plan.path;
      displayPrompt = [context.header, `[Attached Plan: ${displayPath}]`, rawPrompt].filter(Boolean).join("\n\n");
    }
    prompt = [context.header, plan.header, rawPrompt].filter(Boolean).join("\n\n");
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
  const fallbackRole: DispatchRole = effectiveRole ?? effectiveEffortRole;
  const fallbackTarget =
    internal.fromFallback === true
      ? null
      : resolveFallbackTarget({
          config,
          role: fallbackRole,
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
        configInput,
        env,
        platform,
        args: collaboration ? { ...args, collab: true } : args,
        role: fallbackRole,
        // The Windows Pi conversion applies only to the Pi invocation.
        resolvedSandbox,
        currentHarness: harness,
        currentModel: model,
        workdir,
        prompt,
        displayPrompt,
        contextFiles: context.relativePaths,
      });
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    ...collaboration,
    backend: harness.type,
    harness_id: harness.id,
    profile_id: profile?.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    displayPrompt,
    planFilePath,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args),
    ...(effectiveRole ? { role: effectiveRole } as const : {}),
    workdir,
    worktree: existingWorktree,
    cwd: existingWorktree ? worktreeCwd(existingWorktree, workdir) : workdir,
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
      const piOptions = { model, effort, sandbox, extraArgs };
      const piArgs = buildPiArgs(piOptions);
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        piCap?.protocol === "pi-rpc"
          ? createPiBidirectionalSpec(piCommand, piOptions, allowOneShotFallbackFor(harness))
          : null;
      return makePreparedRun({ ...base, bidirectional }, (_self, _outFile, binding) => [
        ...piCommand,
        ...(binding ? buildPiArgs({ ...piOptions, collabExtensionPath: resolveCollabScriptPath("pi-ext") }) : piArgs),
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
              createCommand: binding => [
                ...codexCommand,
                ...(codexCap.modeArgs ?? []),
                ...(extraArgs ?? []),
                ...(binding ? codexCollabArgs(binding, resolveEnv) : []),
              ],
              resolvedPath: resolveCommandResolvedPath(codexCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, (self, outFile, binding) => {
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
            collabArgs: binding ? codexCollabArgs(binding, resolveEnv) : undefined,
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
      const claudeOptions = { model, effort, sandbox: claudeSandbox, extraArgs };
      const claudeArgs = buildClaudeArgs(claudeOptions);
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
        (_self, _outFile, binding) => [
          ...claudeCommand,
          ...(binding ? buildClaudeArgs({ ...claudeOptions, ...claudeCollabOptions(binding) }) : claudeArgs),
        ],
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
      return makePreparedRun({ ...base, bidirectional }, (self, _outFile, binding) => {
        assertGeminiSandbox(sandbox);
        const args =
          (binding || self.prompt !== prompt ? null : geminiOneShotArgs) ??
          buildGeminiArgs({
            model,
            effort,
            sandbox,
            extraArgs,
            prompt: promptMode === "arg" ? self.prompt : undefined,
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
        (self, _outFile, binding) => {
          assertCopilotSandbox(sandbox);
          const args =
            (binding || self.prompt !== prompt ? null : copilotOneShotArgs) ??
            buildCopilotArgs({
              model,
              effort,
              sandbox,
              prompt: self.prompt,
              collabMcpConfigPath: binding?.mcpConfigPath,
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
      let bidirectional: BidirectionalSpec | null =
        cursorCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: cursorCommand,
              capability: cursorCap,
              extraArgs,
            })
          : null;
      if (collaboration) bidirectional = requireCollabAcp(harness, bidirectional);
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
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
      const qwenOptions = {
        model,
        effort,
        sandbox,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      };
      const qwenArgs = buildQwenArgs(qwenOptions);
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
          : qwenCap?.protocol === "acp"
            ? createAcpBidirectionalSpec({ harness, command: qwenCommand, capability: qwenCap, extraArgs })
            : null;
      return makePreparedRun({ ...base, bidirectional }, (self, _outFile, binding) => [
        ...qwenCommand,
        ...(binding || self.prompt !== prompt
          ? buildQwenArgs({ ...qwenOptions, prompt: promptMode === "arg" ? self.prompt : undefined })
          : qwenArgs),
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
        (self, _outFile, binding) => {
          assertKimiSandbox(sandbox);
          const args =
            (binding || self.prompt !== prompt ? null : kimiOneShotArgs) ??
            buildKimiArgs({
              model,
              effort,
              sandbox,
              prompt: self.prompt,
              collabMcpConfigPath: binding?.mcpConfigPath,
              extraArgs,
            });
          return [...kimiCommand, ...args];
        },
      );
    }
    case "droid": {
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidCap = probeHarnessCapability({
        preferAcp: !!collaboration,
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv,
      });
      let bidirectional: BidirectionalSpec | null =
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
          : droidCap?.protocol === "acp"
            ? createAcpBidirectionalSpec({ harness, command: droidCommand, capability: droidCap, extraArgs })
            : null;
      if (collaboration) bidirectional = requireCollabAcp(harness, bidirectional);
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        extraArgs,
      });
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs,
      ]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampOptions = {
        model,
        effort,
        sandbox,
        extraArgs,
      };
      const ampArgs = buildAmpArgs(ampOptions);
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        ampCap?.protocol === "amp-stream-json"
          ? createAmpBidirectionalSpec({
              resolveEnv,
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
      return makePreparedRun({ ...base, bidirectional }, (_self, _outFile, binding) => [
        ...ampCommand,
        ...(binding
          ? buildAmpArgs({ ...ampOptions, collabMcpConfigJson: ampCollabConfig(binding, resolveEnv) })
          : ampArgs),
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
      return makePreparedRun(gooseBase, (_self, _outFile, binding) => {
        assertGooseSandbox(sandbox);
        const args =
          (binding ? null : gooseOneShotArgs) ??
          buildGooseArgs({
            model,
            effort,
            sandbox,
            extraArgs,
            collabExtension: binding
              ? buildGooseCollabExtensionArg(resolveCollabNodeExecutable(resolveEnv), resolveCollabScriptPath("mcp"), binding.bootstrapPath)
              : undefined,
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
  internal: CollabOptions & {
    recorded?: SessionRecord;
    inheritedRole?: DispatchRole;
    preserveCliDefault?: boolean;
    clearInheritedEffort?: boolean;
  } = {},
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
  const recorded = internal.recorded ?? (sessionId ? sessions?.get(sessionId, explicitHarness) : undefined);
  const recordedHarness = recorded?.harness_id ?? recorded?.backend;
  const sameHarness = !explicitHarness || explicitHarness === recordedHarness;
  const sameModel = !explicitModel || explicitModel === recorded?.model ||
    (recorded?.backend === "pi" &&
      canonicalPiModel(explicitModel) === canonicalPiModel(recorded.model));
  let target: ResolvedTarget;
  if (recorded && recordedHarness && sameHarness && sameModel) {
    const harness = requireHarness(config, recordedHarness);
    const profile = findProfile(config, recorded.model, harness.id, recorded.profile_id)
      ?? (!recorded.model ? defaultProfileForHarness(config, harness.id) : undefined);
    target = { harness, model: recorded.model || profile?.model || "", profile };
  } else {
    target = resolveHarnessTarget(config, explicitHarness, explicitModel, { env, hasFile });
  }

  const { harness, profile } = target;
  const collaboration = (internal.collab ?? args.collab) === true
    ? collabFields(harness, { ...args, ...internal })
    : undefined;
  const resolveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(harness.env ?? {}),
  };
  const model =
    harness.type === "pi" ? canonicalPiModel(target.model) : target.model;
  const roleArg = optionString(args, "role");
  if (roleArg && roleArg !== "execution" && roleArg !== "advisor") {
    throw new Error(`Invalid role '${roleArg}'. Expected one of: execution, advisor.`);
  }
  const isAdvisorSandbox = roleArg === "advisor" ||
    (!roleArg && (recorded?.role === "advisor" || profile?.role === "advisor"));
  const effectiveEffortRole: DispatchRole = roleArg === "execution" || roleArg === "advisor"
    ? roleArg
    : internal.inheritedRole ?? recorded?.role ?? (profile?.role === "advisor" ? "advisor" : "execution");
  const requestedEffort = optionString(args, "reasoning_effort");
  const inheritEffort = !internal.preserveCliDefault &&
    !internal.clearInheritedEffort &&
    (!recorded?.role || recorded.role === effectiveEffortRole);
  const effort = resolveEffortForTarget(
    model,
    profile,
    requestedEffort || (inheritEffort && recorded?.reasoning_effort) || null,
    args.allow_user_gated_effort === true,
    effectiveEffortRole,
  );

  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const recordedWorktree = recorded?.worktree ?? null;
  const worktree =
    explicitWorkdir &&
    recordedWorktree &&
    normalizeContainmentPath(workdir) !== normalizeContainmentPath(recordedWorktree)
      ? null
      : recordedWorktree;
  const requestedSandbox = optionString(args, "sandbox");
  const allowWindowsPiWorkspaceWrite =
    harness.type === "pi" &&
    platform === "win32" &&
    harness.mapWorkspaceWriteToFullAccess === true &&
    !isAdvisorSandbox;
  let resolvedSandbox: SandboxMode;
  if (isAdvisorSandbox && !requestedSandbox) {
    resolvedSandbox = "read-only";
  } else {
    resolvedSandbox = (
      requestedSandbox ||
      recorded?.sandbox ||
      profile?.defaultSandbox ||
      (isAdvisorSandbox ? "read-only" : undefined) ||
      config.defaultSandbox ||
      (isAdvisorSandbox ? "read-only" : "workspace-write")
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
  assertAuditOnlyAllows(config, effectiveEffortRole, sandbox, harness.type);
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    ...collaboration,
    backend: harness.type,
    harness_id: harness.id,
    profile_id: profile?.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args) ?? recorded?.agent_name ?? null,
    ...(isAdvisorSandbox || profile?.roleEfforts || profile?.role === "advisor" ? { role: effectiveEffortRole } : {}),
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
      const piOptions = { model, effort, sandbox, resume: true, sessionId, extraArgs };
      const piArgs = buildPiArgs(piOptions);
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        piCap?.protocol === "pi-rpc"
          ? createPiBidirectionalSpec(piCommand, piOptions, allowOneShotFallbackFor(harness))
          : null;
      return makePreparedRun({ ...base, bidirectional }, (_self, _outFile, binding) => [
        ...piCommand,
        ...(binding ? buildPiArgs({ ...piOptions, collabExtensionPath: resolveCollabScriptPath("pi-ext") }) : piArgs),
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
              createCommand: binding => [
                ...codexCommand,
                ...(codexCap.modeArgs ?? []),
                ...(extraArgs ?? []),
                ...(binding ? codexCollabArgs(binding, resolveEnv) : []),
              ],
              resolvedPath: resolveCommandResolvedPath(codexCommand),
              allowOneShotFallback: allowOneShotFallbackFor(harness),
            }
          : null;
      return makePreparedRun({ ...base, bidirectional }, (_self, outFile, binding) => {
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
            collabArgs: binding ? codexCollabArgs(binding, resolveEnv) : undefined,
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
      const claudeOptions = { model, effort, sandbox: claudeSandbox, resume: true, sessionId, extraArgs };
      const claudeArgs = buildClaudeArgs(claudeOptions);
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
        (_self, _outFile, binding) => [
          ...claudeCommand,
          ...(binding ? buildClaudeArgs({ ...claudeOptions, ...claudeCollabOptions(binding) }) : claudeArgs),
        ],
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
      return makePreparedRun({ ...base, bidirectional }, (self, _outFile, binding) => {
        assertGeminiSandbox(sandbox);
        const args =
          (binding || self.prompt !== prompt ? null : geminiOneShotArgs) ??
          buildGeminiArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            extraArgs,
            prompt: promptMode === "arg" ? self.prompt : undefined,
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
        (self, _outFile, binding) => {
          assertCopilotSandbox(sandbox);
          const args =
            (binding || self.prompt !== prompt ? null : copilotOneShotArgs) ??
            buildCopilotArgs({
              model,
              effort,
              sandbox,
              resume: true,
              sessionId,
              prompt: self.prompt,
              collabMcpConfigPath: binding?.mcpConfigPath,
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
      let bidirectional: BidirectionalSpec | null =
        cursorCap?.protocol === "acp"
          ? createAcpBidirectionalSpec({
              harness,
              command: cursorCommand,
              capability: cursorCap,
              extraArgs,
            })
          : null;
      if (collaboration) bidirectional = requireCollabAcp(harness, bidirectional);
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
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
      const qwenOptions = {
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : undefined,
      };
      const qwenArgs = buildQwenArgs(qwenOptions);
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
          : qwenCap?.protocol === "acp"
            ? createAcpBidirectionalSpec({ harness, command: qwenCommand, capability: qwenCap, extraArgs })
            : null;
      return makePreparedRun({ ...base, bidirectional }, (self, _outFile, binding) => [
        ...qwenCommand,
        ...(binding || self.prompt !== prompt
          ? buildQwenArgs({ ...qwenOptions, prompt: promptMode === "arg" ? self.prompt : undefined })
          : qwenArgs),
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
        (self, _outFile, binding) => {
          assertKimiSandbox(sandbox);
          const args =
            (binding || self.prompt !== prompt ? null : kimiOneShotArgs) ??
            buildKimiArgs({
              model,
              effort,
              sandbox,
              resume: true,
              sessionId,
              prompt: self.prompt,
              collabMcpConfigPath: binding?.mcpConfigPath,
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
        preferAcp: !!collaboration,
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv,
      });
      let bidirectional: BidirectionalSpec | null =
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
          : droidCap?.protocol === "acp"
            ? createAcpBidirectionalSpec({ harness, command: droidCommand, capability: droidCap, extraArgs })
            : null;
      if (collaboration) bidirectional = requireCollabAcp(harness, bidirectional);
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      });
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs,
      ]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampOptions = {
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
      };
      const ampArgs = buildAmpArgs(ampOptions);
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv,
      });
      const bidirectional: BidirectionalSpec | null =
        ampCap?.protocol === "amp-stream-json"
          ? createAmpBidirectionalSpec({
              resolveEnv,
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
      return makePreparedRun({ ...base, bidirectional }, (_self, _outFile, binding) => [
        ...ampCommand,
        ...(binding
          ? buildAmpArgs({ ...ampOptions, collabMcpConfigJson: ampCollabConfig(binding, resolveEnv) })
          : ampArgs),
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
      return makePreparedRun(gooseBase, (_self, _outFile, binding) => {
        assertGooseSandbox(sandbox);
        const args =
          (binding ? null : gooseOneShotArgs) ??
          buildGooseArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            extraArgs,
            collabExtension: binding
              ? buildGooseCollabExtensionArg(resolveCollabNodeExecutable(resolveEnv), resolveCollabScriptPath("mcp"), binding.bootstrapPath)
              : undefined,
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
