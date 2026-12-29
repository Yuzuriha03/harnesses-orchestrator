import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type {
  HarnessType,
  SandboxMode,
} from "./types.ts";
import { getMaxWorkers, MAX_WORKERS_LIMIT } from "./config.ts";
import { VALID_REASONING_EFFORTS } from "./effort.ts";

export type PromptMode = "stdin" | "arg";
export type OutputMode = "text" | "jsonl";
export type ModelRole = "execution" | "advisor" | "both";
export type LegacyModelRole = "review";
export type AgyOrchestratorMode = "hybrid" | "external-executor" | "off";
export const AGY_ORCHESTRATOR_MODES: readonly AgyOrchestratorMode[] = [
  "hybrid",
  "external-executor",
  "off",
];
export type AdvisorReviewMode = "off" | "selective" | "always";
export type CollabMode = "off" | "on-demand" | "auto-batch";
export const COLLAB_MODES: readonly CollabMode[] = ["off", "on-demand", "auto-batch"];
export type DelegationMode = "on-demand" | "prefer-workers" | "strict-workers";

export const DELEGATION_MODES: readonly DelegationMode[] = [
  "on-demand",
  "prefer-workers",
  "strict-workers",
];

export interface DispatchPolicy {
  delegationMode: DelegationMode;
  agyOrchestratorMode: AgyOrchestratorMode;
  advisorReviewMode: AdvisorReviewMode;
  collabMode: CollabMode;
  auditOnly: boolean;
  requireAudit: boolean;
  executionMaxRetries: number;
  advisorMaxRetries: number;
  autoFallback: boolean;
  skipFrontend: boolean;
  skipPureText: boolean;
  skipTrivial: boolean;
  enableParallel: boolean;
  customNotes?: string;
}

export const DEFAULT_DISPATCH_POLICY: Readonly<DispatchPolicy> = {
  delegationMode: "on-demand",
  agyOrchestratorMode: "hybrid",
  advisorReviewMode: "selective",
  collabMode: "on-demand",
  auditOnly: false,
  requireAudit: false,
  executionMaxRetries: 1,
  advisorMaxRetries: 1,
  autoFallback: false,
  skipFrontend: true,
  skipPureText: true,
  skipTrivial: true,
  enableParallel: true,
};

export function defaultDispatchPolicy(): DispatchPolicy {
  return {
    delegationMode: DEFAULT_DISPATCH_POLICY.delegationMode,
    agyOrchestratorMode: DEFAULT_DISPATCH_POLICY.agyOrchestratorMode,
    advisorReviewMode: DEFAULT_DISPATCH_POLICY.advisorReviewMode,
    collabMode: DEFAULT_DISPATCH_POLICY.collabMode,
    auditOnly: DEFAULT_DISPATCH_POLICY.auditOnly,
    requireAudit: DEFAULT_DISPATCH_POLICY.requireAudit,
    executionMaxRetries: DEFAULT_DISPATCH_POLICY.executionMaxRetries,
    advisorMaxRetries: DEFAULT_DISPATCH_POLICY.advisorMaxRetries,
    autoFallback: DEFAULT_DISPATCH_POLICY.autoFallback,
    skipFrontend: DEFAULT_DISPATCH_POLICY.skipFrontend,
    skipPureText: DEFAULT_DISPATCH_POLICY.skipPureText,
    skipTrivial: DEFAULT_DISPATCH_POLICY.skipTrivial,
    enableParallel: DEFAULT_DISPATCH_POLICY.enableParallel,
  };
}

export interface HarnessConfig {
  id: string;
  type: HarnessType;
  displayName: string;
  enabled: boolean;
  command?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
  argsTemplate?: string[];
  resumeArgsTemplate?: string[];
  promptMode?: PromptMode;
  outputMode?: OutputMode;
  userAdded?: boolean;
  inheritLocalCredentials?: boolean;
  inheritDesktopProviders?: boolean;
  allowFullAccess?: boolean;
  mapWorkspaceWriteToFullAccess?: boolean;
  transport?: "auto" | "bidirectional" | "oneshot";
}

export type EffortRole = "execution" | "advisor";

export interface RoleEffortConfig {
  allowedEfforts?: string[];
  defaultEffort?: string;
  userGatedEfforts?: string[];
}

export interface ModelProfile extends RoleEffortConfig {
  id: string;
  label: string;
  harness: string;
  model: string;
  aliases?: string[];
  role: ModelRole;
  supportedEfforts?: string[];
  roleEfforts?: Partial<Record<EffortRole, RoleEffortConfig>>;
  defaultSandbox?: SandboxMode;
  userAdded?: boolean;
}

type EffortProfile = RoleEffortConfig & Pick<ModelProfile, "supportedEfforts" | "roleEfforts">;

function effortPolicy(profile?: EffortProfile, role?: EffortRole) {
  return (role && profile?.roleEfforts?.[role]) ?? profile;
}

export function getEffectiveModelEfforts(profile?: EffortProfile, role?: EffortRole): string[] {
  const allowed = effortPolicy(profile, role)?.allowedEfforts;
  return allowed?.length ? allowed : profile?.supportedEfforts ?? [];
}

export function getModelDefaultEffort(profile?: EffortProfile, role?: EffortRole): string | undefined {
  const policy = effortPolicy(profile, role);
  return policy?.allowedEfforts?.length === 1 ? policy.allowedEfforts[0] : policy?.defaultEffort;
}

export function getModelUserGatedEfforts(profile?: EffortProfile, role?: EffortRole): string[] {
  return effortPolicy(profile, role)?.userGatedEfforts ?? [];
}

export interface UserConfig {
  version: 1;
  maxWorkers: number;
  defaultExecutionProfile: string;
  defaultAdvisorProfile: string;
  fallbackExecutionProfile?: string;
  fallbackAdvisorProfile?: string;
  persistHistory: boolean;
  persistThinking?: boolean;
  defaultSandbox?: SandboxMode;
  /** Optional manual UI language override; undefined means Auto (follow Antigravity host locale). */
  uiLocale?: string;
  policy: DispatchPolicy;
  harnesses: Record<string, HarnessConfig>;
  models: ModelProfile[];
}

export const MASKED_ENV_VALUE = "••••••••";

export interface ResolvedConfigPaths {
  configPath: string;
  dataDir: string;
  homeDir: string;
}

export const HARNESS_TYPES: readonly HarnessType[] = [
  "pi",
  "codex",
  "claude",
  "gemini",
  "opencode",
  "dsh",
  "copilot",
  "cursor",
  "qwen",
  "kimi",
  "droid",
  "amp",
  "goose",
  "acp",
  "custom",
];

export const MODEL_ROLES: readonly ModelRole[] = ["execution", "advisor", "both"];

export const DEFAULT_HARNESSES: Readonly<Record<string, HarnessConfig>> = {
  pi: {
    id: "pi",
    type: "pi",
    displayName: "Pi CLI",
    enabled: true,
  },
  codex: {
    id: "codex",
    type: "codex",
    displayName: "Codex CLI",
    enabled: true,
  },
  claude: {
    id: "claude",
    type: "claude",
    displayName: "Claude Code",
    enabled: true,
  },
  gemini: {
    id: "gemini",
    type: "gemini",
    displayName: "Gemini CLI",
    enabled: false,
  },
  opencode: {
    id: "opencode",
    type: "opencode",
    displayName: "OpenCode",
    enabled: false,
  },
  dsh: {
    id: "dsh",
    type: "dsh",
    displayName: "DeepSeek Harness",
    enabled: false,
  },
  copilot: {
    id: "copilot",
    type: "copilot",
    displayName: "GitHub Copilot CLI",
    enabled: false,
  },
  cursor: {
    id: "cursor",
    type: "cursor",
    displayName: "Cursor CLI",
    enabled: false,
  },
  qwen: {
    id: "qwen",
    type: "qwen",
    displayName: "Qwen Code",
    enabled: false,
  },
  kimi: {
    id: "kimi",
    type: "kimi",
    displayName: "Kimi CLI",
    enabled: false,
  },
  droid: {
    id: "droid",
    type: "droid",
    displayName: "Factory Droid",
    enabled: false,
  },
  amp: {
    id: "amp",
    type: "amp",
    displayName: "Amp CLI",
    enabled: false,
  },
  goose: {
    id: "goose",
    type: "goose",
    displayName: "Goose CLI",
    enabled: false,
  },
};

export const DEFAULT_MODELS: readonly ModelProfile[] = [
  {
    id: "pi-default",
    label: "Pi · Default",
    harness: "pi",
    model: "default",
    aliases: ["pi-default"],
    role: "execution",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  },
  {
    id: "codex-default",
    label: "Codex · Default",
    harness: "codex",
    model: "gpt-5.4",
    aliases: ["codex-default", "gpt-5.4"],
    role: "both",
    supportedEfforts: [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent",
    ],
    defaultEffort: "medium",
    userGatedEfforts: ["max", "ultra", "persistent"],
  },
  {
    id: "claude-sonnet",
    label: "Claude · Sonnet",
    harness: "claude",
    model: "sonnet",
    aliases: ["claude-sonnet", "sonnet"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  },
  {
    id: "claude-opus",
    label: "Claude · Opus",
    harness: "claude",
    model: "opus",
    aliases: ["claude-opus", "opus"],
    role: "advisor",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
  },
  {
    id: "gemini-pro",
    label: "Gemini · Pro",
    harness: "gemini",
    model: "gemini-2.5-pro",
    aliases: ["gemini-pro", "gemini-2.5-pro"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "high",
  },
  {
    id: "opencode-default",
    label: "OpenCode · Default",
    harness: "opencode",
    model: "default",
    aliases: ["opencode-default"],
    role: "both",
  },
  {
    id: "dsh-default",
    label: "DSH · DeepSeek Chat",
    harness: "dsh",
    model: "deepseek-official/deepseek-chat",
    aliases: ["dsh-default", "dsh-chat"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
  },
  {
    id: "copilot-default",
    label: "Copilot · Default",
    harness: "copilot",
    model: "default",
    aliases: ["copilot-default"],
    role: "both",
  },
  {
    id: "cursor-auto",
    label: "Cursor · Auto",
    harness: "cursor",
    model: "auto",
    aliases: ["cursor-auto"],
    role: "both",
  },
  {
    id: "qwen-coder",
    label: "Qwen · Coder",
    harness: "qwen",
    model: "default",
    aliases: ["qwen-coder"],
    role: "both",
  },
  {
    id: "kimi-default",
    label: "Kimi · Default",
    harness: "kimi",
    model: "default",
    aliases: ["kimi-default"],
    role: "both",
  },
  {
    id: "droid-default",
    label: "Droid · Default",
    harness: "droid",
    model: "default",
    aliases: ["droid-default"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  {
    id: "amp-smart",
    label: "Amp · Smart",
    harness: "amp",
    model: "smart",
    aliases: ["amp-smart"],
    role: "both",
  },
  {
    id: "goose-default",
    label: "Goose · Default",
    harness: "goose",
    model: "default",
    aliases: ["goose-default"],
    role: "both",
  },
];

function cloneHarness(harness: HarnessConfig): HarnessConfig {
  const copy: HarnessConfig = {
    id: harness.id,
    type: harness.type,
    displayName: harness.displayName,
    enabled: harness.enabled,
  };
  if (harness.command !== undefined) copy.command = harness.command;
  if (harness.extraArgs !== undefined) copy.extraArgs = [...harness.extraArgs];
  if (harness.env !== undefined) copy.env = { ...harness.env };
  if (harness.argsTemplate !== undefined) {
    copy.argsTemplate = [...harness.argsTemplate];
  }
  if (harness.resumeArgsTemplate !== undefined) {
    copy.resumeArgsTemplate = [...harness.resumeArgsTemplate];
  }
  if (harness.promptMode !== undefined) copy.promptMode = harness.promptMode;
  if (harness.outputMode !== undefined) copy.outputMode = harness.outputMode;
  if (harness.userAdded !== undefined) copy.userAdded = harness.userAdded;
  if (harness.inheritLocalCredentials !== undefined) {
    copy.inheritLocalCredentials = harness.inheritLocalCredentials;
  }
  if (harness.inheritDesktopProviders !== undefined) {
    copy.inheritDesktopProviders = harness.inheritDesktopProviders;
  }
  if (harness.allowFullAccess !== undefined) {
    copy.allowFullAccess = harness.allowFullAccess;
  }
  if (harness.mapWorkspaceWriteToFullAccess !== undefined) {
    copy.mapWorkspaceWriteToFullAccess = harness.mapWorkspaceWriteToFullAccess;
  }
  if (harness.transport !== undefined) {
    copy.transport = harness.transport;
  }
  return copy;
}

function cloneModel(model: ModelProfile): ModelProfile {
  const copy: ModelProfile = {
    id: model.id,
    label: model.label,
    harness: model.harness,
    model: model.model,
    role: model.role,
  };
  if (model.aliases !== undefined) copy.aliases = [...model.aliases];
  if (model.supportedEfforts !== undefined) {
    copy.supportedEfforts = [...model.supportedEfforts];
  }
  if (model.allowedEfforts !== undefined) {
    copy.allowedEfforts = [...model.allowedEfforts];
  }
  if (model.defaultEffort !== undefined) copy.defaultEffort = model.defaultEffort;
  if (model.userGatedEfforts !== undefined) {
    copy.userGatedEfforts = [...model.userGatedEfforts];
  }
  if (model.roleEfforts) copy.roleEfforts = structuredClone(model.roleEfforts);
  if (model.defaultSandbox !== undefined) {
    copy.defaultSandbox = model.defaultSandbox;
  }
  if (model.userAdded !== undefined) copy.userAdded = model.userAdded;
  return copy;
}

function cloneDispatchPolicy(policy: DispatchPolicy): DispatchPolicy {
  const copy: DispatchPolicy = {
    delegationMode: policy.delegationMode,
    agyOrchestratorMode: policy.agyOrchestratorMode ?? "hybrid",
    advisorReviewMode: policy.advisorReviewMode,
    collabMode: policy.collabMode ?? "on-demand",
    auditOnly: policy.auditOnly ?? false,
    requireAudit: policy.requireAudit ?? false,
    executionMaxRetries: policy.executionMaxRetries,
    advisorMaxRetries: policy.advisorMaxRetries,
    autoFallback: policy.autoFallback,
    skipFrontend: policy.skipFrontend,
    skipPureText: policy.skipPureText,
    skipTrivial: policy.skipTrivial,
    enableParallel: policy.enableParallel,
  };
  if (policy.customNotes !== undefined) {
    copy.customNotes = policy.customNotes;
  }
  return copy;
}

export function cloneUserConfig(config: UserConfig): UserConfig {
  const harnesses: Record<string, HarnessConfig> = {};
  for (const [id, harness] of Object.entries(config.harnesses)) {
    harnesses[id] = cloneHarness(harness);
  }
  const copy: UserConfig = {
    version: 1,
    maxWorkers: config.maxWorkers,
    defaultExecutionProfile: config.defaultExecutionProfile,
    defaultAdvisorProfile: config.defaultAdvisorProfile,
    persistHistory: config.persistHistory,
    policy: cloneDispatchPolicy(config.policy),
    harnesses,
    models: config.models.map(cloneModel),
  };
  if (config.persistThinking !== undefined) {
    copy.persistThinking = config.persistThinking;
  }
  if (config.defaultSandbox !== undefined) {
    copy.defaultSandbox = config.defaultSandbox;
  }
  if (config.uiLocale !== undefined) {
    copy.uiLocale = config.uiLocale;
  }
  if (config.fallbackExecutionProfile !== undefined) {
    copy.fallbackExecutionProfile = config.fallbackExecutionProfile;
  }
  if (config.fallbackAdvisorProfile !== undefined) {
    copy.fallbackAdvisorProfile = config.fallbackAdvisorProfile;
  }
  return copy;
}

export function getEffectiveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) return userProfile;
  const home = env.HOME?.trim();
  if (home) return home;
  if (env.HOMEDRIVE && env.HOMEPATH) {
    return path.join(env.HOMEDRIVE, env.HOMEPATH);
  }
  return os.homedir();
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitData = env.HARNESSES_DATA_DIR?.trim();
  if (explicitData) return path.resolve(explicitData);
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path.dirname(path.resolve(explicitConfig));
  return path.join(getEffectiveHomeDir(env), ".gemini", "harnesses-orchestrator");
}

export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path.resolve(explicitConfig);
  return path.join(resolveDataDir(env), "config.json");
}

export function resolveUserConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
): ResolvedConfigPaths {
  return {
    configPath: resolveConfigPath(env),
    dataDir: resolveDataDir(env),
    homeDir: getEffectiveHomeDir(env),
  };
}

export function defaultUserConfig(
  env: NodeJS.ProcessEnv = process.env,
): UserConfig {
  const harnesses: Record<string, HarnessConfig> = {};
  for (const [id, harness] of Object.entries(DEFAULT_HARNESSES)) {
    harnesses[id] = cloneHarness(harness);
  }
  return {
    version: 1,
    maxWorkers: getMaxWorkers(env),
    defaultExecutionProfile: "codex-default",
    defaultAdvisorProfile: "claude-opus",
    persistHistory: true,
    persistThinking: false,
    defaultSandbox: "workspace-write",
    policy: defaultDispatchPolicy(),
    harnesses,
    models: DEFAULT_MODELS.map(cloneModel),
  };
}

export const createDefaultConfig = defaultUserConfig;
export const getDefaultConfig = defaultUserConfig;

function schemaError(pathLabel: string, detail: string): never {
  throw new Error(`Invalid user config at '${pathLabel}': ${detail}`);
}

export const UI_LOCALE_PATTERN =
  /^[A-Za-z0-9]{2,8}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

/**
 * Normalize an optional uiLocale value. `undefined`, `null`, empty/whitespace
 * strings, and `'auto'` (case-insensitive) mean Auto / follow host locale.
 * Invalid values throw unless lenient mode is requested (legacy load path).
 */
function normalizeUiLocale(
  raw: unknown,
  options: { lenient?: boolean } = {},
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    if (options.lenient) return undefined;
    schemaError(
      "uiLocale",
      "expected a string locale such as 'en', 'zh-CN', or 'es-419'.",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  if (!UI_LOCALE_PATTERN.test(trimmed)) {
    if (options.lenient) return undefined;
    schemaError(
      "uiLocale",
      "expected a locale like 'en', 'zh-CN', 'zh-TW', 'es-419', 'pt-BR', 'fil', or 'kk' (or 'auto' to follow the host locale).",
    );
  }
  return trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertObject(
  value: unknown,
  pathLabel: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    schemaError(pathLabel, "expected an object.");
  }
  return value;
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  pathLabel: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      schemaError(`${pathLabel}.${key}`, "unknown field.");
    }
  }
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  pathLabel: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = record[key];
  if (typeof value !== "string") {
    schemaError(`${pathLabel}.${key}`, "expected a string.");
  }
  if (!options.allowEmpty && !value.trim()) {
    schemaError(`${pathLabel}.${key}`, "must be a non-empty string.");
  }
  return value;
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  pathLabel: string,
): string | undefined {
  if (record[key] === undefined) return undefined;
  return requireString(record, key, pathLabel);
}

function optionalStringArray(
  record: Record<string, unknown>,
  key: string,
  pathLabel: string,
): string[] | undefined {
  if (record[key] === undefined) return undefined;
  const value = record[key];
  if (!Array.isArray(value)) {
    schemaError(`${pathLabel}.${key}`, "expected an array of strings.");
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "string" || !entry.trim()) {
      schemaError(
        `${pathLabel}.${key}[${i}]`,
        "expected a non-empty string.",
      );
    }
    result.push(entry);
  }
  return result;
}

function validateEffortString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    schemaError(label, "expected a non-empty string.");
  }
  if (!(VALID_REASONING_EFFORTS as readonly string[]).includes(value)) {
    schemaError(
      label,
      `expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
    );
  }
  return value;
}

function validateDispatchPolicy(raw: unknown, pathLabel: string): DispatchPolicy {
  const policy = defaultDispatchPolicy();
  if (raw === undefined) return policy;
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "delegationMode",
      "agyOrchestratorMode",
      "advisorReviewMode",
      "collabMode",
      "auditOnly",
      "requireAudit",
      // Legacy Advisor effort settings are accepted and discarded.
      "advisorDefaultEffort",
      "advisorMaxProactiveEffort",
      "advisorUserGatedEfforts",
      "executionMaxRetries",
      "advisorMaxRetries",
      "autoFallback",
      "skipFrontend",
      "skipPureText",
      "skipTrivial",
      "enableParallel",
      "customNotes",
    ],
    pathLabel,
  );

  if (record.delegationMode !== undefined) {
    if (
      typeof record.delegationMode !== "string" ||
      !DELEGATION_MODES.includes(record.delegationMode as DelegationMode)
    ) {
      schemaError(
        `${pathLabel}.delegationMode`,
        'expected one of: "on-demand", "prefer-workers", "strict-workers".',
      );
    }
    policy.delegationMode = record.delegationMode as DelegationMode;
  }
  if (record.agyOrchestratorMode !== undefined) {
    const mode = record.agyOrchestratorMode;
    if (!AGY_ORCHESTRATOR_MODES.includes(mode as AgyOrchestratorMode)) {
      schemaError(`${pathLabel}.agyOrchestratorMode`, `expected one of: ${AGY_ORCHESTRATOR_MODES.join(", ")}.`);
    }
    policy.agyOrchestratorMode = mode as AgyOrchestratorMode;
  }
  if (record.advisorReviewMode !== undefined) {
    const mode = record.advisorReviewMode;
    if (mode !== "off" && mode !== "selective" && mode !== "always") {
      schemaError(
        `${pathLabel}.advisorReviewMode`,
        "expected one of: off, selective, always.",
      );
    }
    policy.advisorReviewMode = mode;
  }
  if (record.collabMode !== undefined) {
    const mode = record.collabMode;
    if (typeof mode !== "string" || !COLLAB_MODES.includes(mode as CollabMode)) {
      schemaError(
        `${pathLabel}.collabMode`,
        `expected one of: ${COLLAB_MODES.join(", ")}.`,
      );
    }
    policy.collabMode = mode as CollabMode;
  }
  const retryField = (
    key: "executionMaxRetries" | "advisorMaxRetries",
  ): void => {
    const value = record[key];
    if (value === undefined) return;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > 3
    ) {
      schemaError(
        `${pathLabel}.${key}`,
        "expected an integer between 0 and 3.",
      );
    }
    policy[key] = value;
  };
  retryField("executionMaxRetries");
  retryField("advisorMaxRetries");
  const booleanField = (
    key:
      | "auditOnly"
      | "requireAudit"
      | "skipFrontend"
      | "skipPureText"
      | "skipTrivial"
      | "enableParallel"
      | "autoFallback",
  ): void => {
    const value = record[key];
    if (value === undefined) return;
    if (typeof value !== "boolean") {
      schemaError(`${pathLabel}.${key}`, "expected a boolean.");
    }
    policy[key] = value;
  };
  booleanField("auditOnly");
  booleanField("requireAudit");
  booleanField("autoFallback");
  booleanField("skipFrontend");
  booleanField("skipPureText");
  booleanField("skipTrivial");
  booleanField("enableParallel");
  if (record.customNotes !== undefined) {
    if (typeof record.customNotes !== "string") {
      schemaError(`${pathLabel}.customNotes`, "expected a string.");
    }
    if (record.customNotes.length > 2000) {
      schemaError(
        `${pathLabel}.customNotes`,
        "must be at most 2000 characters.",
      );
    }
    policy.customNotes = record.customNotes;
  }
  return policy;
}

function validateHarnessConfig(
  raw: unknown,
  key: string,
  pathLabel: string,
): HarnessConfig {
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "id",
      "type",
      "displayName",
      "enabled",
      "command",
      "extraArgs",
      "env",
      "argsTemplate",
      "resumeArgsTemplate",
      "promptMode",
      "outputMode",
      "userAdded",
      "inheritLocalCredentials",
      "inheritDesktopProviders",
      "allowFullAccess",
      "mapWorkspaceWriteToFullAccess",
      "transport",
    ],
    pathLabel,
  );

  const id = requireString(record, "id", pathLabel);
  if (id !== key) {
    schemaError(`${pathLabel}.id`, `must match its key '${key}'.`);
  }
  const type = requireString(record, "type", pathLabel) as HarnessType;
  if (!HARNESS_TYPES.includes(type)) {
    schemaError(
      `${pathLabel}.type`,
      `expected one of: ${HARNESS_TYPES.join(", ")}.`,
    );
  }
  const displayName = requireString(record, "displayName", pathLabel);
  if (typeof record.enabled !== "boolean") {
    schemaError(`${pathLabel}.enabled`, "expected a boolean.");
  }
  const harness: HarnessConfig = {
    id,
    type,
    displayName,
    enabled: record.enabled,
  };

  const command = optionalString(record, "command", pathLabel);
  if (command !== undefined) harness.command = command;
  const extraArgs = optionalStringArray(record, "extraArgs", pathLabel);
  if (extraArgs !== undefined) harness.extraArgs = extraArgs;
  const argsTemplate = optionalStringArray(record, "argsTemplate", pathLabel);
  if (argsTemplate !== undefined) harness.argsTemplate = argsTemplate;
  const resumeArgsTemplate = optionalStringArray(
    record,
    "resumeArgsTemplate",
    pathLabel,
  );
  if (resumeArgsTemplate !== undefined) {
    harness.resumeArgsTemplate = resumeArgsTemplate;
  }

  if (record.env !== undefined) {
    const envRecord = assertObject(record.env, `${pathLabel}.env`);
    const env: Record<string, string> = {};
    for (const [envKey, envValue] of Object.entries(envRecord)) {
      if (!envKey.trim()) {
        schemaError(`${pathLabel}.env`, "environment variable names must be non-empty.");
      }
      if (typeof envValue !== "string") {
        schemaError(
          `${pathLabel}.env.${envKey}`,
          "expected a string value.",
        );
      }
      env[envKey] = envValue;
    }
    harness.env = env;
  }

  if (record.promptMode !== undefined) {
    if (record.promptMode !== "stdin" && record.promptMode !== "arg") {
      schemaError(`${pathLabel}.promptMode`, "expected 'stdin' or 'arg'.");
    }
    if (record.promptMode === "arg" && type !== "custom") {
      schemaError(
        `${pathLabel}.promptMode`,
        `'arg' is only supported for custom harnesses; harness type '${type}' uses stdin prompt delivery.`,
      );
    }
    harness.promptMode = record.promptMode;
  }
  if (record.outputMode !== undefined) {
    if (record.outputMode !== "text" && record.outputMode !== "jsonl") {
      schemaError(`${pathLabel}.outputMode`, "expected 'text' or 'jsonl'.");
    }
    harness.outputMode = record.outputMode;
  }
  if (record.userAdded !== undefined) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    harness.userAdded = record.userAdded;
  }
  if (record.inheritLocalCredentials !== undefined) {
    if (typeof record.inheritLocalCredentials !== "boolean") {
      schemaError(
        `${pathLabel}.inheritLocalCredentials`,
        "expected a boolean.",
      );
    }
    harness.inheritLocalCredentials = record.inheritLocalCredentials;
  }
  if (record.inheritDesktopProviders !== undefined) {
    if (typeof record.inheritDesktopProviders !== "boolean") {
      schemaError(
        `${pathLabel}.inheritDesktopProviders`,
        "expected a boolean.",
      );
    }
    harness.inheritDesktopProviders = record.inheritDesktopProviders;
  }
  if (record.allowFullAccess !== undefined) {
    if (typeof record.allowFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.allowFullAccess`,
        "expected a boolean.",
      );
    }
    harness.allowFullAccess = record.allowFullAccess;
  }
  if (record.mapWorkspaceWriteToFullAccess !== undefined) {
    if (typeof record.mapWorkspaceWriteToFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.mapWorkspaceWriteToFullAccess`,
        "expected a boolean.",
      );
    }
    harness.mapWorkspaceWriteToFullAccess = record.mapWorkspaceWriteToFullAccess;
  }
  if (record.transport !== undefined) {
    if (
      record.transport !== "auto" &&
      record.transport !== "bidirectional" &&
      record.transport !== "oneshot"
    ) {
      schemaError(
        `${pathLabel}.transport`,
        "expected one of: auto, bidirectional, oneshot.",
      );
    }
    harness.transport = record.transport;
  }

  return harness;
}

interface ValidationOptions {
  lenientUiLocale?: boolean;
  migrateLegacyEffortOverlap?: boolean;
}

const diskLoadOptions: ValidationOptions = {
  lenientUiLocale: true,
  migrateLegacyEffortOverlap: true,
};

function effortList(value: unknown, label: string) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) schemaError(label, "expected an array of strings.");
  return value.map((entry, i) => validateEffortString(entry, `${label}[${i}]`));
}

function validateEffortPolicy(
  record: Record<string, unknown>,
  pathLabel: string,
  supported: string[] | undefined,
  options: ValidationOptions,
  role?: EffortRole,
): RoleEffortConfig {
  const validated: RoleEffortConfig = {};
  const allowed = effortList(record.allowedEfforts, `${pathLabel}.allowedEfforts`);
  if (allowed?.length) {
    if (supported?.length && allowed.some((entry) => !supported.includes(entry))) {
      schemaError(`${pathLabel}.allowedEfforts`, "must be included in supportedEfforts.");
    }
    validated.allowedEfforts = [...new Set(allowed)];
  }

  const effectiveEfforts = getEffectiveModelEfforts({ ...validated, supportedEfforts: supported });
  const source = validated.allowedEfforts ? "allowedEfforts" : "supportedEfforts";
  if (record.defaultEffort !== undefined) {
    validated.defaultEffort = validateEffortString(record.defaultEffort, `${pathLabel}.defaultEffort`);
    if (effectiveEfforts.length && !effectiveEfforts.includes(validated.defaultEffort)) {
      schemaError(`${pathLabel}.defaultEffort`, `must be included in ${source}.`);
    }
  }
  const gated = effortList(record.userGatedEfforts, `${pathLabel}.userGatedEfforts`);
  if (gated) {
    if (effectiveEfforts.length && gated.some((entry) => !effectiveEfforts.includes(entry))) {
      schemaError(`${pathLabel}.userGatedEfforts`, `must be included in ${source}.`);
    }
    const defaultEffort = getModelDefaultEffort(validated);
    const uniqueGates = new Set(gated);
    if (defaultEffort && uniqueGates.has(defaultEffort)) {
      const lockedRole = role && validated.allowedEfforts?.length === 1;
      if (!options.migrateLegacyEffortOverlap || !validated.defaultEffort || lockedRole) {
        schemaError(`${pathLabel}.defaultEffort`, "defaultEffort cannot be in userGatedEfforts.");
      }
      uniqueGates.delete(defaultEffort);
    }
    validated.userGatedEfforts = [...uniqueGates];
  }
  return validated;
}

function validateModelProfile(
  raw: unknown,
  index: number,
  pathLabel: string,
  options: ValidationOptions,
  harnessIds: ReadonlySet<string>,
): ModelProfile {
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "id",
      "label",
      "harness",
      "model",
      "aliases",
      "role",
      "supportedEfforts",
      "allowedEfforts",
      "defaultEffort",
      "userGatedEfforts",
      "roleEfforts",
      "defaultSandbox",
      "userAdded",
    ],
    pathLabel,
  );

  const id = requireString(record, "id", pathLabel);
  const label = requireString(record, "label", pathLabel);
  const harness = requireString(record, "harness", pathLabel);
  if (!harnessIds.has(harness)) {
    schemaError(
      `${pathLabel}.harness`,
      `references unknown harness '${harness}'.`,
    );
  }
  const model = requireString(record, "model", pathLabel);
  const rawRole = requireString(record, "role", pathLabel);
  // Legacy configs used "review"; normalize it to the canonical "advisor".
  const role = (rawRole === "review" ? "advisor" : rawRole) as ModelRole;
  if (!MODEL_ROLES.includes(role)) {
    schemaError(
      `${pathLabel}.role`,
      `expected one of: ${MODEL_ROLES.join(", ")} (legacy 'review' is accepted as 'advisor').`,
    );
  }

  const profile: ModelProfile = { id, label, harness, model, role };
  const aliases = optionalStringArray(record, "aliases", pathLabel);
  if (aliases !== undefined) profile.aliases = aliases;

  const supported = effortList(record.supportedEfforts, `${pathLabel}.supportedEfforts`);
  if (supported) profile.supportedEfforts = [...new Set(supported)];
  Object.assign(profile, validateEffortPolicy(record, pathLabel, supported, options));
  if (record.roleEfforts !== undefined) {
    const label = `${pathLabel}.roleEfforts`;
    const roles = assertObject(record.roleEfforts, label);
    rejectUnknownKeys(roles, ["execution", "advisor"], label);
    for (const roleKey of ["execution", "advisor"] as const) {
      if (!Object.hasOwn(roles, roleKey)) continue;
      const roleLabel = `${label}.${roleKey}`;
      const entry = assertObject(roles[roleKey], roleLabel);
      rejectUnknownKeys(entry, ["allowedEfforts", "defaultEffort", "userGatedEfforts"], roleLabel);
      profile.roleEfforts ??= {};
      profile.roleEfforts[roleKey] = validateEffortPolicy(entry, roleLabel, supported, options, roleKey);
    }
  }
  if (record.defaultSandbox !== undefined) {
    const sandbox = requireString(record, "defaultSandbox", pathLabel);
    if (
      sandbox !== "read-only" &&
      sandbox !== "workspace-write" &&
      sandbox !== "danger-full-access"
    ) {
      schemaError(
        `${pathLabel}.defaultSandbox`,
        "expected one of: read-only, workspace-write, danger-full-access.",
      );
    }
    profile.defaultSandbox = sandbox;
  }
  if (record.userAdded !== undefined) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    profile.userAdded = record.userAdded;
  }

  void index;
  return profile;
}

export function activeDefaultProfile(
  config: UserConfig,
  role: "execution" | "advisor",
): ModelProfile | undefined {
  const enabled = config.models.filter((profile) => config.harnesses[profile.harness]?.enabled);
  const id = role === "advisor" ? config.defaultAdvisorProfile : config.defaultExecutionProfile;
  return enabled.find((profile) => profile.id === id)
    ?? enabled.find((profile) => profile.role === role || profile.role === "both")
    ?? enabled.find((profile) => profile.id === config.defaultExecutionProfile)
    ?? enabled[0];
}

/** Strict by default. Only file readers opt into legacy migrations. */
export function validateUserConfig(
  value: unknown,
  options: ValidationOptions = {},
): UserConfig {
  const root = assertObject(value, "$");
  rejectUnknownKeys(
    root,
    [
      "version",
      "maxWorkers",
      "defaultTimeoutSeconds",
      "persistentTimeoutSeconds",
      "defaultIdleTimeoutSeconds",
      "defaultExecutionProfile",
      "defaultAdvisorProfile",
      "fallbackExecutionProfile",
      "fallbackAdvisorProfile",
      "defaultReviewProfile",
      "persistHistory",
      "persistThinking",
      "defaultSandbox",
      "uiLocale",
      "policy",
      "harnesses",
      "models",
    ],
    "$",
  );

  if (root.version !== 1) {
    schemaError("version", "expected 1.");
  }
  if (
    typeof root.maxWorkers !== "number" ||
    !Number.isInteger(root.maxWorkers) ||
    root.maxWorkers < 1 ||
    root.maxWorkers > MAX_WORKERS_LIMIT
  ) {
    schemaError(
      "maxWorkers",
      `expected an integer between 1 and ${MAX_WORKERS_LIMIT}.`,
    );
  }
  // Legacy timeout keys (defaultTimeoutSeconds, persistentTimeoutSeconds,
  // defaultIdleTimeoutSeconds) are tolerated on read and stripped during
  // normalization because workers no longer have automatic timeout kills.
  const defaultExecutionProfile = requireString(
    root,
    "defaultExecutionProfile",
    "$",
  );
  let defaultAdvisorProfile: string;
  if (root.defaultAdvisorProfile !== undefined) {
    defaultAdvisorProfile = requireString(root, "defaultAdvisorProfile", "$");
    // Accept and validate legacy defaultReviewProfile when both are present.
    if (root.defaultReviewProfile !== undefined) {
      requireString(root, "defaultReviewProfile", "$");
    }
  } else if (root.defaultReviewProfile !== undefined) {
    // Migrate legacy v1 configs that only had defaultReviewProfile.
    defaultAdvisorProfile = requireString(root, "defaultReviewProfile", "$");
  } else {
    schemaError("defaultAdvisorProfile", "expected a string.");
  }
  if (typeof root.persistHistory !== "boolean") {
    schemaError("persistHistory", "expected a boolean.");
  }
  let persistThinking = false;
  if (root.persistThinking !== undefined) {
    if (typeof root.persistThinking !== "boolean") {
      schemaError("persistThinking", "expected a boolean.");
    }
    persistThinking = root.persistThinking;
  }
  let defaultSandbox: SandboxMode = "workspace-write";
  if (root.defaultSandbox !== undefined) {
    const rawSandbox = requireString(root, "defaultSandbox", "$");
    if (
      rawSandbox !== "read-only" &&
      rawSandbox !== "workspace-write" &&
      rawSandbox !== "danger-full-access"
    ) {
      schemaError(
        "defaultSandbox",
        "expected one of: read-only, workspace-write, danger-full-access.",
      );
    }
    defaultSandbox = rawSandbox;
  }
  const uiLocale = normalizeUiLocale(root.uiLocale, {
    lenient: options.lenientUiLocale === true,
  });
  const policy = validateDispatchPolicy(root.policy, "policy");

  const harnessesRaw = assertObject(root.harnesses, "harnesses");
  const harnesses: Record<string, HarnessConfig> = {};
  for (const [key, rawHarness] of Object.entries(harnessesRaw)) {
    if (!key.trim()) {
      schemaError("harnesses", "harness keys must be non-empty.");
    }
    harnesses[key] = validateHarnessConfig(
      rawHarness,
      key,
      `harnesses.${key}`,
    );
  }

  if (!Array.isArray(root.models)) {
    schemaError("models", "expected an array.");
  }
  const harnessIds = new Set(Object.keys(harnesses));
  const models: ModelProfile[] = [];
  const modelIds = new Set<string>();
  for (let i = 0; i < root.models.length; i += 1) {
    const profile = validateModelProfile(
      root.models[i],
      i,
      `models[${i}]`,
      options,
      harnessIds,
    );
    if (modelIds.has(profile.id)) {
      schemaError(`models[${i}].id`, `duplicate model id '${profile.id}'.`);
    }
    modelIds.add(profile.id);
    models.push(profile);
  }

  if (!modelIds.has(defaultExecutionProfile)) {
    schemaError(
      "defaultExecutionProfile",
      `references unknown model profile '${defaultExecutionProfile}'.`,
    );
  }
  if (!modelIds.has(defaultAdvisorProfile)) {
    schemaError(
      "defaultAdvisorProfile",
      `references unknown model profile '${defaultAdvisorProfile}'.`,
    );
  }

  const optionalFallbackProfile = (key: string): string | undefined => {
    if (root[key] === undefined) return undefined;
    const raw = root[key];
    if (typeof raw !== "string") {
      schemaError(key, "expected a string.");
    }
    if (!raw.trim()) return undefined;
    if (!modelIds.has(raw)) {
      schemaError(key, `references unknown model profile '${raw}'.`);
    }
    return raw;
  };
  const fallbackExecutionProfile = optionalFallbackProfile(
    "fallbackExecutionProfile",
  );
  const fallbackAdvisorProfile = optionalFallbackProfile(
    "fallbackAdvisorProfile",
  );

  const normalized: UserConfig = {
    version: 1,
    maxWorkers: root.maxWorkers,
    defaultExecutionProfile,
    defaultAdvisorProfile,
    persistHistory: root.persistHistory,
    persistThinking,
    defaultSandbox,
    policy,
    harnesses,
    models,
  };
  if (fallbackExecutionProfile !== undefined) {
    normalized.fallbackExecutionProfile = fallbackExecutionProfile;
  }
  if (fallbackAdvisorProfile !== undefined) {
    normalized.fallbackAdvisorProfile = fallbackAdvisorProfile;
  }
  if (uiLocale !== undefined) {
    normalized.uiLocale = uiLocale;
  }
  return normalized;
}

export function parseUserConfigJson(
  text: string,
  options: ValidationOptions = {},
): UserConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid user config JSON: ${detail}`);
  }
  return validateUserConfig(parsed, options);
}

export function loadUserConfig(
  env: NodeJS.ProcessEnv = process.env,
  configPathOverride?: string,
): UserConfig {
  const configPath = configPathOverride ?? resolveConfigPath(env);
  if (!fs.existsSync(configPath)) {
    return defaultUserConfig(env);
  }
  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read user config at '${configPath}': ${detail}`);
  }
  // Legacy configs may carry an invalid uiLocale; drop it on load instead of
  // rejecting the whole configuration.
  return parseUserConfigJson(text, diskLoadOptions);
}

const SENSITIVE_ENV_KEY_PATTERN =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER|CSRF)/i;

export function collectHarnessEnvSecrets(
  config: UserConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const secrets = new Set<string>();
  const maybeAdd = (key: string, value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value;
    if (trimmed.length < 8) return;
    if (/^PUBLIC_/i.test(key)) return;
    if (
      SENSITIVE_ENV_KEY_PATTERN.test(key) ||
      /^(?:sk-|gh[pou]_|github_pat_|AIza|Bearer )/i.test(trimmed)
    ) {
      secrets.add(trimmed);
    }
  };
  for (const harness of Object.values(config.harnesses)) {
    if (!harness.env) continue;
    for (const [key, value] of Object.entries(harness.env)) {
      maybeAdd(key, value);
    }
  }
  const collectEnvSecrets = (source: NodeJS.ProcessEnv): void => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== "string" || value.length < 8) continue;
      if (/^PUBLIC_/i.test(key)) continue;
      if (SENSITIVE_ENV_KEY_PATTERN.test(key)) {
        secrets.add(value);
      }
    }
  };
  collectEnvSecrets(process.env);
  if (env !== process.env) collectEnvSecrets(env);
  return [...secrets].sort((a, b) => b.length - a.length);
}

const EXTRA_ARG_SECRET_PATTERN =
  /(?:sk-|gh[pousr]_|github_pat_|AIza|Bearer )/i;

function containsExtraArgSecret(value: string): boolean {
  return EXTRA_ARG_SECRET_PATTERN.test(value);
}

export function maskConfigEnvSecrets(config: UserConfig): UserConfig {
  const copy = cloneUserConfig(config);
  for (const harness of Object.values(copy.harnesses)) {
    if (harness.env) {
      for (const key of Object.keys(harness.env)) {
        const value = harness.env[key];
        if (typeof value === "string" && value.length > 0) {
          harness.env[key] = MASKED_ENV_VALUE;
        }
      }
    }
    if (Array.isArray(harness.extraArgs)) {
      harness.extraArgs = harness.extraArgs.map((arg, index) =>
        typeof arg === "string" && containsExtraArgSecret(arg)
          ? `${MASKED_ENV_VALUE}#${index}`
          : arg,
      );
    }
  }
  return copy;
}

export function restoreMaskedEnvSecrets(
  rawConfig: unknown,
  existingConfig: UserConfig,
): unknown {
  if (!isPlainObject(rawConfig)) return rawConfig;
  const copy = structuredClone(rawConfig) as Record<string, unknown>;
  const harnesses = copy.harnesses;
  if (!isPlainObject(harnesses)) return copy;
  for (const [harnessId, rawHarness] of Object.entries(harnesses)) {
    if (!isPlainObject(rawHarness)) continue;
    const existingHarness = existingConfig.harnesses[harnessId];
    const env = rawHarness.env;
    if (isPlainObject(env)) {
      const existingEnv = existingHarness?.env;
      for (const [key, value] of Object.entries(env)) {
        if (value !== MASKED_ENV_VALUE) continue;
        const existingValue = existingEnv?.[key];
        if (typeof existingValue === "string") {
          env[key] = existingValue;
        } else {
          throw new Error(
            `Cannot save unresolved masked placeholder for harnesses.${harnessId}.env.${key}. Re-enter the actual value or remove the key.`,
          );
        }
      }
    }
    const extraArgs = rawHarness.extraArgs;
    if (Array.isArray(extraArgs)) {
      const escapedMask = MASKED_ENV_VALUE.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      );
      const indexedPlaceholderRe = new RegExp(`^${escapedMask}#(\\d+)$`);
      const knownSecrets = collectHarnessEnvSecrets(existingConfig);
      for (let i = 0; i < extraArgs.length; i += 1) {
        const value = extraArgs[i];
        if (typeof value !== "string") continue;
        const indexedMatch = indexedPlaceholderRe.exec(value);
        if (indexedMatch) {
          const sourceIndex = Number(indexedMatch[1]);
          const sourceValue = existingHarness?.extraArgs?.[sourceIndex];
          if (typeof sourceValue === "string") {
            extraArgs[i] = sourceValue;
          } else {
            throw new Error(
              `Cannot save unresolved masked placeholder for harnesses.${harnessId}.extraArgs.${i}. Re-enter the actual value or remove the argument.`,
            );
          }
          continue;
        }
        if (value !== MASKED_ENV_VALUE) continue;
        const existingValue = existingHarness?.extraArgs?.[i];
        const isSecretArg =
          typeof existingValue === "string" &&
          (containsExtraArgSecret(existingValue) ||
            knownSecrets.some(
              (secret) => secret.length > 0 && existingValue.includes(secret),
            ));
        if (isSecretArg) {
          extraArgs[i] = existingValue as string;
        } else {
          throw new Error(
            `Cannot save unresolved masked placeholder for harnesses.${harnessId}.extraArgs.${i}. Re-enter the actual value or remove the argument.`,
          );
        }
      }
    }
  }
  return copy;
}

/**
 * Atomically write JSON using a unique exclusive temp file next to the target,
 * creating the data directory privately (0o700) and writing files 0o600.
 */
export function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms without POSIX permission bits.
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on platforms without POSIX permission bits.
    }
    // On Windows, concurrent readers or antivirus can transiently raise EPERM/EBUSY
    // during rename; retry briefly before failing.
    let renamed = false;
    let lastRenameError: unknown = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (err) {
        lastRenameError = err;
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        if (
          process.platform === "win32" &&
          (code === "EPERM" || code === "EBUSY" || code === "EACCES") &&
          attempt < 4
        ) {
          const waitUntil = Date.now() + 15 * (attempt + 1);
          while (Date.now() < waitUntil) {
            // brief synchronous backoff for atomic rename
          }
          continue;
        }
        throw err;
      }
    }
    if (!renamed && lastRenameError) throw lastRenameError;
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Best-effort on platforms without POSIX permission bits.
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function saveUserConfig(
  config: unknown,
  options: {
    env?: NodeJS.ProcessEnv;
    configPath?: string;
  } = {},
): { config: UserConfig; configPath: string } {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? resolveConfigPath(env);
  const validated = validateUserConfig(config);
  atomicWriteFileSync(configPath, `${JSON.stringify(validated, null, 2)}\n`);
  return { config: cloneUserConfig(validated), configPath };
}

export interface ConfigStoreOptions {
  env?: NodeJS.ProcessEnv;
  configPath?: string;
  dataDir?: string;
}

/**
 * Persistent config store that validates loads/saves and automatically
 * reloads when config.json's mtime changes on disk.
 */
export class ConfigStore {
  readonly env: NodeJS.ProcessEnv;
  readonly configPath: string;
  readonly dataDir: string;
  private current: UserConfig;
  private lastStamp: string | null = null;
  private loadedFromFile = false;
  private lastError: string | null = null;

  constructor(options: ConfigStoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.configPath = options.configPath ?? resolveConfigPath(this.env);
    this.dataDir =
      options.dataDir ?? resolveDataDir(this.env);
    this.current = defaultUserConfig(this.env);
    this.reloadFromDisk(false);
  }

  getConfig(): UserConfig {
    this.reloadIfChanged();
    return cloneUserConfig(this.current);
  }

  getRevision(): string {
    return createHash("sha256")
      .update(JSON.stringify(this.getConfig()))
      .digest("hex")
      .slice(0, 16);
  }

  get(): UserConfig {
    return this.getConfig();
  }

  getLastError(): string | null {
    return this.lastError;
  }

  hasConfigFile(): boolean {
    return this.loadedFromFile;
  }

  exists(): boolean {
    return fs.existsSync(this.configPath);
  }

  reloadIfChanged(): boolean {
    return this.reloadFromDisk(false);
  }

  save(config: unknown): UserConfig {
    const validated = validateUserConfig(config);
    // Preserve a backup if overwriting a file that previously failed to parse/validate (Opus M7).
    if (this.lastError && fs.existsSync(this.configPath)) {
      try {
        const broken = fs.readFileSync(this.configPath, "utf8");
        atomicWriteFileSync(`${this.configPath}.bak`, broken);
      } catch {
        // Best-effort backup; never block explicit save.
      }
    }
    atomicWriteFileSync(
      this.configPath,
      `${JSON.stringify(validated, null, 2)}\n`,
    );
    // Re-read content and stat from the same opened file snapshot so the cached
    // config always matches the recorded mtime/size stamp even under races.
    const snapshot = this.readSnapshot();
    if (snapshot.status !== "ok") {
      this.current = cloneUserConfig(validated);
      this.loadedFromFile = true;
      this.lastError = snapshot.status === "error" ? snapshot.error : null;
      const stampResult = this.readStamp();
      this.lastStamp = stampResult.status === "ok" ? stampResult.stamp : null;
      return cloneUserConfig(this.current);
    }
    const parsed = parseUserConfigJson(snapshot.text, diskLoadOptions);
    this.current = parsed;
    this.loadedFromFile = true;
    this.lastError = null;
    this.lastStamp = snapshot.stamp;
    return cloneUserConfig(this.current);
  }

  reset(): { config: UserConfig; backupPath: string | null } {
    let backupPath: string | null = null;
    if (fs.existsSync(this.configPath)) {
      try {
        const existingRaw = fs.readFileSync(this.configPath, "utf8");
        const target = `${this.configPath}.bak`;
        atomicWriteFileSync(target, existingRaw);
        backupPath = target;
      } catch {
        backupPath = null;
      }
    }
    const config = this.save(defaultUserConfig(this.env));
    return { config, backupPath };
  }

  private reloadFromDisk(throwOnError: boolean): boolean {
    const stampResult = this.readStamp();
    if (stampResult.status === "error") {
      this.lastError = stampResult.error;
      if (throwOnError) throw new Error(stampResult.error);
      return false;
    }
    const quickStamp =
      stampResult.status === "ok" ? stampResult.stamp : "missing";
    if (quickStamp === this.lastStamp) return false;
    const snapshotResult = this.readSnapshot();
    if (snapshotResult.status === "error") {
      this.lastError = snapshotResult.error;
      if (throwOnError) throw new Error(snapshotResult.error);
      return false;
    }
    const snapshot = snapshotResult.status === "ok" ? snapshotResult : null;
    const stamp = snapshot ? snapshot.stamp : "missing";
    if (stamp === this.lastStamp) return false;
    this.lastStamp = stamp;

    if (!snapshot) {
      if (this.loadedFromFile) {
        this.current = defaultUserConfig(this.env);
        this.loadedFromFile = false;
        this.lastError = null;
        return true;
      }
      return false;
    }

    try {
      const parsed = parseUserConfigJson(snapshot.text, diskLoadOptions);
      this.current = parsed;
      this.loadedFromFile = true;
      this.lastError = null;
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.lastError = detail;
      if (throwOnError) throw error;
      // Keep the last known-good configuration during live reload failures.
      return false;
    }
  }

  private static isMissingError(error: unknown): boolean {
    return Boolean(
      error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: unknown }).code === "ENOENT",
    );
  }

  private readSnapshot():
    | { status: "ok"; stamp: string; text: string }
    | { status: "missing" }
    | { status: "error"; error: string } {
    let fd: number | null = null;
    try {
      fd = fs.openSync(this.configPath, "r");
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return { status: "missing" };
      const text = fs.readFileSync(fd, "utf8");
      return { status: "ok", stamp: `${stat.mtimeMs}:${stat.size}`, text };
    } catch (error) {
      if (ConfigStore.isMissingError(error)) return { status: "missing" };
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        error: `Failed to read config at '${this.configPath}': ${message}`,
      };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }
  }

  private readStamp():
    | { status: "ok"; stamp: string }
    | { status: "missing" }
    | { status: "error"; error: string } {
    try {
      const stat = fs.statSync(this.configPath);
      if (!stat.isFile()) return { status: "missing" };
      return { status: "ok", stamp: `${stat.mtimeMs}:${stat.size}` };
    } catch (error) {
      if (ConfigStore.isMissingError(error)) return { status: "missing" };
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        error: `Failed to inspect config at '${this.configPath}': ${message}`,
      };
    }
  }
}
