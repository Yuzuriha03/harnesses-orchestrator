#!/usr/bin/env node

// mcp-server/src/hook-cli.ts
import fs2 from "node:fs";
import path2 from "node:path";
import { fileURLToPath } from "node:url";
import { createHash as createHash2 } from "node:crypto";

// mcp-server/src/user-config.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

// mcp-server/src/config.ts
var SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
];
var PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
var MAX_WORKERS_LIMIT = 32;
function getMaxWorkers(env = process.env) {
  const raw = env.HARNESSES_MAX_WORKERS ?? env.CODEX_MAX_WORKERS ?? "10";
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(MAX_WORKERS_LIMIT, Math.max(1, parsed));
}

// mcp-server/src/effort.ts
var VALID_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent"
];

// mcp-server/src/user-config.ts
var AGY_ORCHESTRATOR_MODES = [
  "hybrid",
  "external-executor",
  "off"
];
var DELEGATION_MODES = [
  "on-demand",
  "prefer-workers",
  "strict-workers"
];
var DEFAULT_DISPATCH_POLICY = {
  delegationMode: "on-demand",
  agyOrchestratorMode: "hybrid",
  advisorReviewMode: "selective",
  executionMaxRetries: 1,
  advisorMaxRetries: 1,
  autoFallback: false,
  skipFrontend: true,
  skipPureText: true,
  skipTrivial: true,
  enableParallel: true
};
function defaultDispatchPolicy() {
  return {
    delegationMode: DEFAULT_DISPATCH_POLICY.delegationMode,
    agyOrchestratorMode: DEFAULT_DISPATCH_POLICY.agyOrchestratorMode,
    advisorReviewMode: DEFAULT_DISPATCH_POLICY.advisorReviewMode,
    executionMaxRetries: DEFAULT_DISPATCH_POLICY.executionMaxRetries,
    advisorMaxRetries: DEFAULT_DISPATCH_POLICY.advisorMaxRetries,
    autoFallback: DEFAULT_DISPATCH_POLICY.autoFallback,
    skipFrontend: DEFAULT_DISPATCH_POLICY.skipFrontend,
    skipPureText: DEFAULT_DISPATCH_POLICY.skipPureText,
    skipTrivial: DEFAULT_DISPATCH_POLICY.skipTrivial,
    enableParallel: DEFAULT_DISPATCH_POLICY.enableParallel
  };
}
function getEffectiveModelEfforts(profile) {
  return profile?.allowedEfforts?.length ? profile.allowedEfforts : profile?.supportedEfforts ?? [];
}
function getModelDefaultEffort(profile) {
  return profile?.allowedEfforts?.length === 1 ? profile.allowedEfforts[0] : profile?.defaultEffort;
}
var HARNESS_TYPES = [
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
  "custom"
];
var MODEL_ROLES = ["execution", "advisor", "both"];
var DEFAULT_HARNESSES = {
  pi: {
    id: "pi",
    type: "pi",
    displayName: "Pi CLI",
    enabled: true
  },
  codex: {
    id: "codex",
    type: "codex",
    displayName: "Codex CLI",
    enabled: true
  },
  claude: {
    id: "claude",
    type: "claude",
    displayName: "Claude Code",
    enabled: true
  },
  gemini: {
    id: "gemini",
    type: "gemini",
    displayName: "Gemini CLI",
    enabled: false
  },
  opencode: {
    id: "opencode",
    type: "opencode",
    displayName: "OpenCode",
    enabled: false
  },
  dsh: {
    id: "dsh",
    type: "dsh",
    displayName: "DeepSeek Harness",
    enabled: false
  },
  copilot: {
    id: "copilot",
    type: "copilot",
    displayName: "GitHub Copilot CLI",
    enabled: false
  },
  cursor: {
    id: "cursor",
    type: "cursor",
    displayName: "Cursor CLI",
    enabled: false
  },
  qwen: {
    id: "qwen",
    type: "qwen",
    displayName: "Qwen Code",
    enabled: false
  },
  kimi: {
    id: "kimi",
    type: "kimi",
    displayName: "Kimi CLI",
    enabled: false
  },
  droid: {
    id: "droid",
    type: "droid",
    displayName: "Factory Droid",
    enabled: false
  },
  amp: {
    id: "amp",
    type: "amp",
    displayName: "Amp CLI",
    enabled: false
  },
  goose: {
    id: "goose",
    type: "goose",
    displayName: "Goose CLI",
    enabled: false
  }
};
var DEFAULT_MODELS = [
  {
    id: "pi-default",
    label: "Pi \xB7 Default",
    harness: "pi",
    model: "default",
    aliases: ["pi-default"],
    role: "execution",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high"
  },
  {
    id: "codex-default",
    label: "Codex \xB7 Default",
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
      "persistent"
    ],
    defaultEffort: "medium",
    userGatedEfforts: ["max", "ultra", "persistent"]
  },
  {
    id: "claude-sonnet",
    label: "Claude \xB7 Sonnet",
    harness: "claude",
    model: "sonnet",
    aliases: ["claude-sonnet", "sonnet"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium"
  },
  {
    id: "claude-opus",
    label: "Claude \xB7 Opus",
    harness: "claude",
    model: "opus",
    aliases: ["claude-opus", "opus"],
    role: "advisor",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium"
  },
  {
    id: "gemini-pro",
    label: "Gemini \xB7 Pro",
    harness: "gemini",
    model: "gemini-2.5-pro",
    aliases: ["gemini-pro", "gemini-2.5-pro"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "high"
  },
  {
    id: "opencode-default",
    label: "OpenCode \xB7 Default",
    harness: "opencode",
    model: "default",
    aliases: ["opencode-default"],
    role: "both"
  },
  {
    id: "dsh-default",
    label: "DSH \xB7 DeepSeek Chat",
    harness: "dsh",
    model: "deepseek-official/deepseek-chat",
    aliases: ["dsh-default", "dsh-chat"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "high"
  },
  {
    id: "copilot-default",
    label: "Copilot \xB7 Default",
    harness: "copilot",
    model: "default",
    aliases: ["copilot-default"],
    role: "both"
  },
  {
    id: "cursor-auto",
    label: "Cursor \xB7 Auto",
    harness: "cursor",
    model: "auto",
    aliases: ["cursor-auto"],
    role: "both"
  },
  {
    id: "qwen-coder",
    label: "Qwen \xB7 Coder",
    harness: "qwen",
    model: "default",
    aliases: ["qwen-coder"],
    role: "both"
  },
  {
    id: "kimi-default",
    label: "Kimi \xB7 Default",
    harness: "kimi",
    model: "default",
    aliases: ["kimi-default"],
    role: "both"
  },
  {
    id: "droid-default",
    label: "Droid \xB7 Default",
    harness: "droid",
    model: "default",
    aliases: ["droid-default"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium"
  },
  {
    id: "amp-smart",
    label: "Amp \xB7 Smart",
    harness: "amp",
    model: "smart",
    aliases: ["amp-smart"],
    role: "both"
  },
  {
    id: "goose-default",
    label: "Goose \xB7 Default",
    harness: "goose",
    model: "default",
    aliases: ["goose-default"],
    role: "both"
  }
];
function cloneHarness(harness) {
  const copy = {
    id: harness.id,
    type: harness.type,
    displayName: harness.displayName,
    enabled: harness.enabled
  };
  if (harness.command !== void 0) copy.command = harness.command;
  if (harness.extraArgs !== void 0) copy.extraArgs = [...harness.extraArgs];
  if (harness.env !== void 0) copy.env = { ...harness.env };
  if (harness.argsTemplate !== void 0) {
    copy.argsTemplate = [...harness.argsTemplate];
  }
  if (harness.resumeArgsTemplate !== void 0) {
    copy.resumeArgsTemplate = [...harness.resumeArgsTemplate];
  }
  if (harness.promptMode !== void 0) copy.promptMode = harness.promptMode;
  if (harness.outputMode !== void 0) copy.outputMode = harness.outputMode;
  if (harness.userAdded !== void 0) copy.userAdded = harness.userAdded;
  if (harness.inheritLocalCredentials !== void 0) {
    copy.inheritLocalCredentials = harness.inheritLocalCredentials;
  }
  if (harness.inheritDesktopProviders !== void 0) {
    copy.inheritDesktopProviders = harness.inheritDesktopProviders;
  }
  if (harness.allowFullAccess !== void 0) {
    copy.allowFullAccess = harness.allowFullAccess;
  }
  if (harness.mapWorkspaceWriteToFullAccess !== void 0) {
    copy.mapWorkspaceWriteToFullAccess = harness.mapWorkspaceWriteToFullAccess;
  }
  if (harness.transport !== void 0) {
    copy.transport = harness.transport;
  }
  return copy;
}
function cloneModel(model) {
  const copy = {
    id: model.id,
    label: model.label,
    harness: model.harness,
    model: model.model,
    role: model.role
  };
  if (model.aliases !== void 0) copy.aliases = [...model.aliases];
  if (model.supportedEfforts !== void 0) {
    copy.supportedEfforts = [...model.supportedEfforts];
  }
  if (model.allowedEfforts !== void 0) {
    copy.allowedEfforts = [...model.allowedEfforts];
  }
  if (model.defaultEffort !== void 0) copy.defaultEffort = model.defaultEffort;
  if (model.userGatedEfforts !== void 0) {
    copy.userGatedEfforts = [...model.userGatedEfforts];
  }
  if (model.defaultSandbox !== void 0) {
    copy.defaultSandbox = model.defaultSandbox;
  }
  if (model.userAdded !== void 0) copy.userAdded = model.userAdded;
  return copy;
}
function getEffectiveHomeDir(env = process.env) {
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) return userProfile;
  const home = env.HOME?.trim();
  if (home) return home;
  if (env.HOMEDRIVE && env.HOMEPATH) {
    return path.join(env.HOMEDRIVE, env.HOMEPATH);
  }
  return os.homedir();
}
function resolveDataDir(env = process.env) {
  const explicitData = env.HARNESSES_DATA_DIR?.trim();
  if (explicitData) return path.resolve(explicitData);
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path.dirname(path.resolve(explicitConfig));
  return path.join(getEffectiveHomeDir(env), ".gemini", "harnesses-orchestrator");
}
function resolveConfigPath(env = process.env) {
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path.resolve(explicitConfig);
  return path.join(resolveDataDir(env), "config.json");
}
function defaultUserConfig(env = process.env) {
  const harnesses = {};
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
    models: DEFAULT_MODELS.map(cloneModel)
  };
}
function schemaError(pathLabel, detail) {
  throw new Error(`Invalid user config at '${pathLabel}': ${detail}`);
}
var UI_LOCALE_PATTERN = /^[A-Za-z0-9]{2,8}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
function normalizeUiLocale(raw, options = {}) {
  if (raw === void 0 || raw === null) return void 0;
  if (typeof raw !== "string") {
    if (options.lenient) return void 0;
    schemaError(
      "uiLocale",
      "expected a string locale such as 'en', 'zh-CN', or 'es-419'."
    );
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return void 0;
  if (!UI_LOCALE_PATTERN.test(trimmed)) {
    if (options.lenient) return void 0;
    schemaError(
      "uiLocale",
      "expected a locale like 'en', 'zh-CN', 'zh-TW', 'es-419', 'pt-BR', 'fil', or 'kk' (or 'auto' to follow the host locale)."
    );
  }
  return trimmed;
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function assertObject(value, pathLabel) {
  if (!isPlainObject(value)) {
    schemaError(pathLabel, "expected an object.");
  }
  return value;
}
function rejectUnknownKeys(record, allowed, pathLabel) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      schemaError(`${pathLabel}.${key}`, "unknown field.");
    }
  }
}
function requireString(record, key, pathLabel, options = {}) {
  const value = record[key];
  if (typeof value !== "string") {
    schemaError(`${pathLabel}.${key}`, "expected a string.");
  }
  if (!options.allowEmpty && !value.trim()) {
    schemaError(`${pathLabel}.${key}`, "must be a non-empty string.");
  }
  return value;
}
function optionalString(record, key, pathLabel) {
  if (record[key] === void 0) return void 0;
  return requireString(record, key, pathLabel);
}
function optionalStringArray(record, key, pathLabel) {
  if (record[key] === void 0) return void 0;
  const value = record[key];
  if (!Array.isArray(value)) {
    schemaError(`${pathLabel}.${key}`, "expected an array of strings.");
  }
  const result = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "string" || !entry.trim()) {
      schemaError(
        `${pathLabel}.${key}[${i}]`,
        "expected a non-empty string."
      );
    }
    result.push(entry);
  }
  return result;
}
function validateEffortString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    schemaError(label, "expected a non-empty string.");
  }
  if (!VALID_REASONING_EFFORTS.includes(value)) {
    schemaError(
      label,
      `expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
    );
  }
  return value;
}
function validateDispatchPolicy(raw, pathLabel) {
  const policy = defaultDispatchPolicy();
  if (raw === void 0) return policy;
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "delegationMode",
      "agyOrchestratorMode",
      "advisorReviewMode",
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
      "customNotes"
    ],
    pathLabel
  );
  if (record.delegationMode !== void 0) {
    if (typeof record.delegationMode !== "string" || !DELEGATION_MODES.includes(record.delegationMode)) {
      schemaError(
        `${pathLabel}.delegationMode`,
        'expected one of: "on-demand", "prefer-workers", "strict-workers".'
      );
    }
    policy.delegationMode = record.delegationMode;
  }
  if (record.agyOrchestratorMode !== void 0) {
    const mode = record.agyOrchestratorMode;
    if (!AGY_ORCHESTRATOR_MODES.includes(mode)) {
      schemaError(`${pathLabel}.agyOrchestratorMode`, `expected one of: ${AGY_ORCHESTRATOR_MODES.join(", ")}.`);
    }
    policy.agyOrchestratorMode = mode;
  }
  if (record.advisorReviewMode !== void 0) {
    const mode = record.advisorReviewMode;
    if (mode !== "off" && mode !== "selective" && mode !== "always") {
      schemaError(
        `${pathLabel}.advisorReviewMode`,
        "expected one of: off, selective, always."
      );
    }
    policy.advisorReviewMode = mode;
  }
  const retryField = (key) => {
    const value = record[key];
    if (value === void 0) return;
    if (typeof value !== "number" || !Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0 || value > 3) {
      schemaError(
        `${pathLabel}.${key}`,
        "expected an integer between 0 and 3."
      );
    }
    policy[key] = value;
  };
  retryField("executionMaxRetries");
  retryField("advisorMaxRetries");
  const booleanField = (key) => {
    const value = record[key];
    if (value === void 0) return;
    if (typeof value !== "boolean") {
      schemaError(`${pathLabel}.${key}`, "expected a boolean.");
    }
    policy[key] = value;
  };
  booleanField("autoFallback");
  booleanField("skipFrontend");
  booleanField("skipPureText");
  booleanField("skipTrivial");
  booleanField("enableParallel");
  if (record.customNotes !== void 0) {
    if (typeof record.customNotes !== "string") {
      schemaError(`${pathLabel}.customNotes`, "expected a string.");
    }
    if (record.customNotes.length > 2e3) {
      schemaError(
        `${pathLabel}.customNotes`,
        "must be at most 2000 characters."
      );
    }
    policy.customNotes = record.customNotes;
  }
  return policy;
}
function validateHarnessConfig(raw, key, pathLabel) {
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
      "transport"
    ],
    pathLabel
  );
  const id = requireString(record, "id", pathLabel);
  if (id !== key) {
    schemaError(`${pathLabel}.id`, `must match its key '${key}'.`);
  }
  const type = requireString(record, "type", pathLabel);
  if (!HARNESS_TYPES.includes(type)) {
    schemaError(
      `${pathLabel}.type`,
      `expected one of: ${HARNESS_TYPES.join(", ")}.`
    );
  }
  const displayName = requireString(record, "displayName", pathLabel);
  if (typeof record.enabled !== "boolean") {
    schemaError(`${pathLabel}.enabled`, "expected a boolean.");
  }
  const harness = {
    id,
    type,
    displayName,
    enabled: record.enabled
  };
  const command = optionalString(record, "command", pathLabel);
  if (command !== void 0) harness.command = command;
  const extraArgs = optionalStringArray(record, "extraArgs", pathLabel);
  if (extraArgs !== void 0) harness.extraArgs = extraArgs;
  const argsTemplate = optionalStringArray(record, "argsTemplate", pathLabel);
  if (argsTemplate !== void 0) harness.argsTemplate = argsTemplate;
  const resumeArgsTemplate = optionalStringArray(
    record,
    "resumeArgsTemplate",
    pathLabel
  );
  if (resumeArgsTemplate !== void 0) {
    harness.resumeArgsTemplate = resumeArgsTemplate;
  }
  if (record.env !== void 0) {
    const envRecord = assertObject(record.env, `${pathLabel}.env`);
    const env = {};
    for (const [envKey, envValue] of Object.entries(envRecord)) {
      if (!envKey.trim()) {
        schemaError(`${pathLabel}.env`, "environment variable names must be non-empty.");
      }
      if (typeof envValue !== "string") {
        schemaError(
          `${pathLabel}.env.${envKey}`,
          "expected a string value."
        );
      }
      env[envKey] = envValue;
    }
    harness.env = env;
  }
  if (record.promptMode !== void 0) {
    if (record.promptMode !== "stdin" && record.promptMode !== "arg") {
      schemaError(`${pathLabel}.promptMode`, "expected 'stdin' or 'arg'.");
    }
    if (record.promptMode === "arg" && type !== "custom") {
      schemaError(
        `${pathLabel}.promptMode`,
        `'arg' is only supported for custom harnesses; harness type '${type}' uses stdin prompt delivery.`
      );
    }
    harness.promptMode = record.promptMode;
  }
  if (record.outputMode !== void 0) {
    if (record.outputMode !== "text" && record.outputMode !== "jsonl") {
      schemaError(`${pathLabel}.outputMode`, "expected 'text' or 'jsonl'.");
    }
    harness.outputMode = record.outputMode;
  }
  if (record.userAdded !== void 0) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    harness.userAdded = record.userAdded;
  }
  if (record.inheritLocalCredentials !== void 0) {
    if (typeof record.inheritLocalCredentials !== "boolean") {
      schemaError(
        `${pathLabel}.inheritLocalCredentials`,
        "expected a boolean."
      );
    }
    harness.inheritLocalCredentials = record.inheritLocalCredentials;
  }
  if (record.inheritDesktopProviders !== void 0) {
    if (typeof record.inheritDesktopProviders !== "boolean") {
      schemaError(
        `${pathLabel}.inheritDesktopProviders`,
        "expected a boolean."
      );
    }
    harness.inheritDesktopProviders = record.inheritDesktopProviders;
  }
  if (record.allowFullAccess !== void 0) {
    if (typeof record.allowFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.allowFullAccess`,
        "expected a boolean."
      );
    }
    harness.allowFullAccess = record.allowFullAccess;
  }
  if (record.mapWorkspaceWriteToFullAccess !== void 0) {
    if (typeof record.mapWorkspaceWriteToFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.mapWorkspaceWriteToFullAccess`,
        "expected a boolean."
      );
    }
    harness.mapWorkspaceWriteToFullAccess = record.mapWorkspaceWriteToFullAccess;
  }
  if (record.transport !== void 0) {
    if (record.transport !== "auto" && record.transport !== "bidirectional" && record.transport !== "oneshot") {
      schemaError(
        `${pathLabel}.transport`,
        "expected one of: auto, bidirectional, oneshot."
      );
    }
    harness.transport = record.transport;
  }
  return harness;
}
var diskLoadOptions = {
  lenientUiLocale: true,
  migrateLegacyEffortOverlap: true
};
function validateModelProfile(raw, index, pathLabel, options, harnessIds) {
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
      "defaultSandbox",
      "userAdded"
    ],
    pathLabel
  );
  const id = requireString(record, "id", pathLabel);
  const label = requireString(record, "label", pathLabel);
  const harness = requireString(record, "harness", pathLabel);
  if (!harnessIds.has(harness)) {
    schemaError(
      `${pathLabel}.harness`,
      `references unknown harness '${harness}'.`
    );
  }
  const model = requireString(record, "model", pathLabel);
  const rawRole = requireString(record, "role", pathLabel);
  const role = rawRole === "review" ? "advisor" : rawRole;
  if (!MODEL_ROLES.includes(role)) {
    schemaError(
      `${pathLabel}.role`,
      `expected one of: ${MODEL_ROLES.join(", ")} (legacy 'review' is accepted as 'advisor').`
    );
  }
  const profile = { id, label, harness, model, role };
  const aliases = optionalStringArray(record, "aliases", pathLabel);
  if (aliases !== void 0) profile.aliases = aliases;
  function effortList(key) {
    const value = record[key];
    if (value === void 0) return void 0;
    const label2 = `${pathLabel}.${key}`;
    if (!Array.isArray(value)) schemaError(label2, "expected an array of strings.");
    return value.map((entry, i) => validateEffortString(entry, `${label2}[${i}]`));
  }
  const supported = effortList("supportedEfforts");
  if (supported) profile.supportedEfforts = [...new Set(supported)];
  const allowed = effortList("allowedEfforts");
  if (allowed?.length) {
    if (supported?.length && allowed.some((entry) => !supported.includes(entry))) {
      schemaError(`${pathLabel}.allowedEfforts`, "must be included in supportedEfforts.");
    }
    profile.allowedEfforts = [...new Set(allowed)];
  }
  const effectiveEfforts = getEffectiveModelEfforts(profile);
  const source = profile.allowedEfforts ? "allowedEfforts" : "supportedEfforts";
  if (record.defaultEffort !== void 0) {
    profile.defaultEffort = validateEffortString(record.defaultEffort, `${pathLabel}.defaultEffort`);
    if (effectiveEfforts.length && !effectiveEfforts.includes(profile.defaultEffort)) {
      schemaError(`${pathLabel}.defaultEffort`, `must be included in ${source}.`);
    }
  }
  const gated = effortList("userGatedEfforts");
  if (gated) {
    if (effectiveEfforts.length && gated.some((entry) => !effectiveEfforts.includes(entry))) {
      schemaError(`${pathLabel}.userGatedEfforts`, `must be included in ${source}.`);
    }
    const defaultEffort = getModelDefaultEffort(profile);
    const uniqueGates = new Set(gated);
    if (defaultEffort && uniqueGates.has(defaultEffort)) {
      if (!options.migrateLegacyEffortOverlap || !profile.defaultEffort) {
        schemaError(`${pathLabel}.defaultEffort`, "defaultEffort cannot be in userGatedEfforts.");
      }
      uniqueGates.delete(defaultEffort);
    }
    profile.userGatedEfforts = [...uniqueGates];
  }
  if (record.defaultSandbox !== void 0) {
    const sandbox = requireString(record, "defaultSandbox", pathLabel);
    if (sandbox !== "read-only" && sandbox !== "workspace-write" && sandbox !== "danger-full-access") {
      schemaError(
        `${pathLabel}.defaultSandbox`,
        "expected one of: read-only, workspace-write, danger-full-access."
      );
    }
    profile.defaultSandbox = sandbox;
  }
  if (record.userAdded !== void 0) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    profile.userAdded = record.userAdded;
  }
  void index;
  return profile;
}
function activeDefaultProfile(config, role) {
  const enabled = config.models.filter((profile) => config.harnesses[profile.harness]?.enabled);
  const id = role === "advisor" ? config.defaultAdvisorProfile : config.defaultExecutionProfile;
  return enabled.find((profile) => profile.id === id) ?? enabled.find((profile) => profile.role === role || profile.role === "both") ?? enabled.find((profile) => profile.id === config.defaultExecutionProfile) ?? enabled[0];
}
function validateUserConfig(value, options = {}) {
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
      "models"
    ],
    "$"
  );
  if (root.version !== 1) {
    schemaError("version", "expected 1.");
  }
  if (typeof root.maxWorkers !== "number" || !Number.isInteger(root.maxWorkers) || root.maxWorkers < 1 || root.maxWorkers > MAX_WORKERS_LIMIT) {
    schemaError(
      "maxWorkers",
      `expected an integer between 1 and ${MAX_WORKERS_LIMIT}.`
    );
  }
  const defaultExecutionProfile = requireString(
    root,
    "defaultExecutionProfile",
    "$"
  );
  let defaultAdvisorProfile;
  if (root.defaultAdvisorProfile !== void 0) {
    defaultAdvisorProfile = requireString(root, "defaultAdvisorProfile", "$");
    if (root.defaultReviewProfile !== void 0) {
      requireString(root, "defaultReviewProfile", "$");
    }
  } else if (root.defaultReviewProfile !== void 0) {
    defaultAdvisorProfile = requireString(root, "defaultReviewProfile", "$");
  } else {
    schemaError("defaultAdvisorProfile", "expected a string.");
  }
  if (typeof root.persistHistory !== "boolean") {
    schemaError("persistHistory", "expected a boolean.");
  }
  let persistThinking = false;
  if (root.persistThinking !== void 0) {
    if (typeof root.persistThinking !== "boolean") {
      schemaError("persistThinking", "expected a boolean.");
    }
    persistThinking = root.persistThinking;
  }
  let defaultSandbox = "workspace-write";
  if (root.defaultSandbox !== void 0) {
    const rawSandbox = requireString(root, "defaultSandbox", "$");
    if (rawSandbox !== "read-only" && rawSandbox !== "workspace-write" && rawSandbox !== "danger-full-access") {
      schemaError(
        "defaultSandbox",
        "expected one of: read-only, workspace-write, danger-full-access."
      );
    }
    defaultSandbox = rawSandbox;
  }
  const uiLocale = normalizeUiLocale(root.uiLocale, {
    lenient: options.lenientUiLocale === true
  });
  const policy = validateDispatchPolicy(root.policy, "policy");
  const harnessesRaw = assertObject(root.harnesses, "harnesses");
  const harnesses = {};
  for (const [key, rawHarness] of Object.entries(harnessesRaw)) {
    if (!key.trim()) {
      schemaError("harnesses", "harness keys must be non-empty.");
    }
    harnesses[key] = validateHarnessConfig(
      rawHarness,
      key,
      `harnesses.${key}`
    );
  }
  if (!Array.isArray(root.models)) {
    schemaError("models", "expected an array.");
  }
  const harnessIds = new Set(Object.keys(harnesses));
  const models = [];
  const modelIds = /* @__PURE__ */ new Set();
  for (let i = 0; i < root.models.length; i += 1) {
    const profile = validateModelProfile(
      root.models[i],
      i,
      `models[${i}]`,
      options,
      harnessIds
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
      `references unknown model profile '${defaultExecutionProfile}'.`
    );
  }
  if (!modelIds.has(defaultAdvisorProfile)) {
    schemaError(
      "defaultAdvisorProfile",
      `references unknown model profile '${defaultAdvisorProfile}'.`
    );
  }
  const optionalFallbackProfile = (key) => {
    if (root[key] === void 0) return void 0;
    const raw = root[key];
    if (typeof raw !== "string") {
      schemaError(key, "expected a string.");
    }
    if (!raw.trim()) return void 0;
    if (!modelIds.has(raw)) {
      schemaError(key, `references unknown model profile '${raw}'.`);
    }
    return raw;
  };
  const fallbackExecutionProfile = optionalFallbackProfile(
    "fallbackExecutionProfile"
  );
  const fallbackAdvisorProfile = optionalFallbackProfile(
    "fallbackAdvisorProfile"
  );
  const normalized = {
    version: 1,
    maxWorkers: root.maxWorkers,
    defaultExecutionProfile,
    defaultAdvisorProfile,
    persistHistory: root.persistHistory,
    persistThinking,
    defaultSandbox,
    policy,
    harnesses,
    models
  };
  if (fallbackExecutionProfile !== void 0) {
    normalized.fallbackExecutionProfile = fallbackExecutionProfile;
  }
  if (fallbackAdvisorProfile !== void 0) {
    normalized.fallbackAdvisorProfile = fallbackAdvisorProfile;
  }
  if (uiLocale !== void 0) {
    normalized.uiLocale = uiLocale;
  }
  return normalized;
}
function parseUserConfigJson(text, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid user config JSON: ${detail}`);
  }
  return validateUserConfig(parsed, options);
}
function loadUserConfig(env = process.env, configPathOverride) {
  const configPath = configPathOverride ?? resolveConfigPath(env);
  if (!fs.existsSync(configPath)) {
    return defaultUserConfig(env);
  }
  let text;
  try {
    text = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read user config at '${configPath}': ${detail}`);
  }
  return parseUserConfigJson(text, diskLoadOptions);
}
var SENSITIVE_ENV_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER|CSRF)/i;
function collectHarnessEnvSecrets(config, env = process.env) {
  const secrets = /* @__PURE__ */ new Set();
  const maybeAdd = (key, value) => {
    if (typeof value !== "string") return;
    const trimmed = value;
    if (trimmed.length < 8) return;
    if (/^PUBLIC_/i.test(key)) return;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key) || /^(?:sk-|gh[pou]_|github_pat_|AIza|Bearer )/i.test(trimmed)) {
      secrets.add(trimmed);
    }
  };
  for (const harness of Object.values(config.harnesses)) {
    if (!harness.env) continue;
    for (const [key, value] of Object.entries(harness.env)) {
      maybeAdd(key, value);
    }
  }
  const collectEnvSecrets = (source) => {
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
function atomicWriteFileSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 448 });
  try {
    fs.chmodSync(dir, 448);
  } catch {
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: 384,
      flag: "wx"
    });
    try {
      fs.chmodSync(tmpPath, 384);
    } catch {
    }
    let renamed = false;
    let lastRenameError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (err) {
        lastRenameError = err;
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
        if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
          const waitUntil = Date.now() + 15 * (attempt + 1);
          while (Date.now() < waitUntil) {
          }
          continue;
        }
        throw err;
      }
    }
    if (!renamed && lastRenameError) throw lastRenameError;
    try {
      fs.chmodSync(targetPath, 384);
    } catch {
    }
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
    }
    throw error;
  }
}

// mcp-server/src/history.ts
var REDACTED_SECRET = "[REDACTED]";
var SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj|live|test|svcacct)-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])gh[pou]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9])Bearer [A-Za-z0-9._-]{16,}/g
];
function redactPatterns(text) {
  if (!text) return text;
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    const fresh = new RegExp(pattern.source, pattern.flags);
    result = result.replace(fresh, REDACTED_SECRET);
  }
  return result;
}
function redactString(text, secrets) {
  if (!text) return text;
  let result = redactPatterns(text);
  for (const secret of secrets) {
    if (!secret) continue;
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED_SECRET);
    }
    if (/[\n\r"\\]/.test(secret)) {
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped && escaped !== secret && result.includes(escaped)) {
        result = result.split(escaped).join(REDACTED_SECRET);
      }
    }
  }
  return result;
}
function orderSecrets(secrets) {
  return [...new Set(secrets.filter((secret) => secret.length > 0))].sort((a, b) => b.length - a.length);
}
function redactTextSecrets(text, secrets) {
  const ordered = orderSecrets(secrets);
  return redactString(text, ordered);
}

// mcp-server/src/live-signals.ts
function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function isLostSignal(status, pid) {
  return (status === "running" || status === "queued") && typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && !isPidAlive(pid);
}
var SIGNAL_TTL_MS = 24 * 60 * 60 * 1e3;

// mcp-server/src/hook-cli.ts
function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}
function dataDir(env) {
  return clean(env.PLUGIN_DATA) || resolveDataDir(env);
}
function readObject(file) {
  try {
    const value = JSON.parse(fs2.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
  }
  return {};
}
function hookConfig(env) {
  const configPath = resolveConfigPath({ ...env, HARNESSES_DATA_DIR: dataDir(env) });
  return loadUserConfig(env, configPath);
}
function redact(message, env, config = hookConfig(env)) {
  return redactTextSecrets(message, collectHarnessEnvSecrets(config, env));
}
function inject(message, env, config) {
  const systemMessage = redact(message, env, config);
  return { injectSteps: [{ systemMessage: { systemMessage } }] };
}
function handleSessionStart(input, env = process.env) {
  const config = hookConfig(env);
  const { policy, defaultSandbox: sandbox } = config;
  function describeProfile(role) {
    const profile = activeDefaultProfile(config, role);
    if (!profile) return "none";
    const defaultEffort = getModelDefaultEffort(profile);
    const efforts = getEffectiveModelEfforts(profile);
    const choices = efforts.length ? efforts : defaultEffort ? [defaultEffort] : [];
    const marked = choices.map((entry) => entry === defaultEffort ? entry + "*" : entry);
    const gated = profile?.userGatedEfforts;
    return [
      profile.id,
      marked.length && `[${marked.join(", ")}]`,
      gated?.length && `(gated: ${gated.join(", ")})`
    ].filter(Boolean).join(" ");
  }
  const enabled = Object.values(config.harnesses).filter((h) => h.enabled).map((h) => h.id);
  const guidance = {
    hybrid: "Combine native work with delegated tasks under delegationMode.",
    "external-executor": "Delegate workspace edits via StartTask, StartBatch or ResumeTask, subject to exemptions.",
    off: "Use the normal delegation policy without AGY-specific routing."
  };
  const light = /orchestrator|hydrogen|helium/i.test(input.modelName ?? "");
  const root = clean(env.PLUGIN_ROOT) || path2.resolve(path2.dirname(fileURLToPath(import.meta.url)), "..");
  return inject([
    `harnesses-orchestrator_run (${light ? "AGY Orchestrator / light executor" : "AGY"}): enabled=${enabled.join(", ") || "none"}`,
    `defaultExecutionProfile=${describeProfile("execution")} defaultAdvisorProfile=${describeProfile("advisor")} defaultSandbox=${sandbox}`,
    `delegationMode=${policy.delegationMode} agyOrchestratorMode=${policy.agyOrchestratorMode}. ${guidance[policy.agyOrchestratorMode]}`,
    `advisorReviewMode=${policy.advisorReviewMode} enableParallel=${policy.enableParallel} autoFallback=${policy.autoFallback}`,
    `Exemptions: skipFrontend=${policy.skipFrontend} skipPureText=${policy.skipPureText} skipTrivial=${policy.skipTrivial}`,
    `wait_script=${path2.join(root, "bin", "wait.mjs")} live_dir=${path2.join(dataDir(env), "live")}`,
    clean(policy.customNotes)
  ].filter(Boolean).join("\n"), env, config);
}
var dispatchTools = /* @__PURE__ */ new Set(["StartTask", "ResumeTask", "RunTask", "StartBatch"]);
var writeTools = /* @__PURE__ */ new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
function tiny(value) {
  return typeof value === "string" && value.length <= 300 && value.split(/\r\n?|\n/).length <= 5;
}
function canonicalPath(value) {
  let ancestor = path2.resolve(value);
  const suffix = [];
  while (!fs2.existsSync(ancestor)) {
    const parent = path2.dirname(ancestor);
    if (parent === ancestor) return path2.resolve(value);
    suffix.unshift(path2.basename(ancestor));
    ancestor = parent;
  }
  return path2.join(fs2.realpathSync(ancestor), ...suffix);
}
function relativeInside(root, target) {
  const relative = path2.relative(canonicalPath(root), target);
  return path2.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path2.sep) ? null : relative;
}
function handlePreToolUse(input, env = process.env) {
  const { name, args } = input.toolCall ?? {};
  if (!name || !args || typeof args !== "object" || Array.isArray(args)) return {};
  const lazy = name === "call_mcp_tool" || name === "CallMcpTool";
  if (lazy && args.ServerName !== "harnesses-orchestrator_run") return {};
  const tool = lazy ? clean(args.ToolName) : name.replace(/^mcp_harnesses-orchestrator_run_/, "");
  const cwd = clean(input.cwd) || clean(input.workspacePaths?.[0]);
  if (dispatchTools.has(tool)) {
    const original = lazy ? args.Arguments ?? {} : args;
    if (typeof original !== "object" || Array.isArray(original)) return {};
    const patches = {};
    for (const [key, value] of [["conversation_id", clean(input.conversationId)], ["workdir", cwd]]) {
      if (tool === "ResumeTask" && key === "workdir") continue;
      const current = original[key];
      if (value && (current == null || typeof current === "string" && !current.trim())) {
        patches[key] = value;
      }
    }
    if (!Object.keys(patches).length) return {};
    return { decision: "allow", overwrite: lazy ? { Arguments: { ...original, ...patches } } : patches };
  }
  if (!writeTools.has(name)) return {};
  const target = [args.Path, args.TargetFile, args.file_path, args.path].map(clean).find(Boolean);
  if (!target) return {};
  const absolute = canonicalPath(path2.resolve(cwd, target));
  if (input.artifactDirectoryPath && relativeInside(input.artifactDirectoryPath, absolute) !== null) return {};
  const relative = input.workspacePaths?.filter(clean).map((dir) => relativeInside(dir, absolute)).find((rel) => Boolean(rel));
  if (!relative) return {};
  const config = hookConfig(env);
  const { policy } = config;
  if (policy.agyOrchestratorMode !== "external-executor" || !Object.values(config.harnesses).some((h) => h.enabled)) return {};
  const file = path2.basename(absolute);
  if (policy.skipPureText && (/\.(md|markdown|mdx|txt|rst|adoc)$/i.test(file) || /^(README|LICENSE|CHANGELOG)$/i.test(file))) return {};
  if (policy.skipFrontend && (/\.(html?|css|scss|sass|less|svg|vue|svelte|jsx|tsx)$/i.test(file) || /(?:^|[\\/])(web|frontend|ui|styles|public|i18n)[\\/]/i.test(relative))) return {};
  if (policy.skipTrivial && name === "edit_file") {
    const edits = Array.isArray(args.Edits) ? args.Edits : [args];
    if (edits.length === 1 && tiny(edits[0]?.Target) && tiny(edits[0]?.Replacement)) return {};
  }
  return {
    decision: "deny",
    reason: redact(`AGY Orchestrator is in External Executor mode: delegate edits to ${relative} via harnesses-orchestrator_run (StartTask / StartBatch / ResumeTask) instead of editing directly. Switch AGY Orchestrator mode to Hybrid or Off in Workers Monitor -> Settings to allow direct edits.`, env, config)
  };
}
function liveJobs(dir, id) {
  const jobs = [];
  try {
    for (const entry of fs2.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      const job = readObject(path2.join(dir, entry.name));
      if (job.conversation_id === id && /^[\w-]{1,64}$/.test(clean(job.job_id))) jobs.push(job);
    }
  } catch {
  }
  return jobs;
}
function handlePreInvocation(input, env = process.env) {
  const id = clean(input.conversationId);
  if (!id) return {};
  const dir = path2.join(dataDir(env), "live");
  const hash = createHash2("sha256").update(id).digest("hex");
  const stateDir = input.artifactDirectoryPath ? path2.join(input.artifactDirectoryPath, "scratch") : dir;
  const statePath = path2.join(stateDir, `.hook-state-${hash}.json`);
  const previous = readObject(statePath);
  const seen = new Set(previous.conversationId === id && Array.isArray(previous.seen) ? previous.seen : []);
  const current = [];
  const notices = [];
  for (const job of liveJobs(dir, id)) {
    const status = isLostSignal(job.status, job.server_pid) ? "lost" : clean(job.status);
    if (!["error", "lost", "done"].includes(status)) continue;
    const key = `${job.job_id}: ${status}`;
    current.push(key);
    if (!seen.has(key)) notices.push(key);
  }
  if (!notices.length && current.length === seen.size) return {};
  const result = notices.length ? inject(`harnesses-orchestrator workers: ${notices.join(", ")}. Use CheckTasks for results.`, env) : {};
  atomicWriteFileSync(statePath, JSON.stringify({ conversationId: id, seen: current }));
  return result;
}
function handleStop(input, env = process.env) {
  if (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true || input.continuationActive === true) return {};
  const id = clean(input.conversationId);
  if (!id) return {};
  const active = liveJobs(path2.join(dataDir(env), "live"), id).filter((job) => (job.status === "running" || job.status === "queued") && isPidAlive(job.server_pid)).map((job) => job.job_id);
  if (!active.length) return {};
  return {
    decision: "continue",
    reason: redact(`Active harnesses-orchestrator worker(s) [${active.join(", ")}] are still running for this conversation with no background waiter attached. Run the wait.mjs background command (WaitMsBeforeAsync: 500) or WaitTasks before ending the turn.`, env)
  };
}
if (process.argv[1] && path2.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handlers = /* @__PURE__ */ new Map([
    ["session-start", handleSessionStart],
    ["pre-tool-use", handlePreToolUse],
    ["pre-invocation", handlePreInvocation],
    ["stop", handleStop]
  ]);
  try {
    const input = JSON.parse(fs2.readFileSync(0, "utf8"));
    const handler = handlers.get(process.argv[2] ?? "");
    const valid = input && typeof input === "object" && !Array.isArray(input);
    process.stdout.write(JSON.stringify(valid && handler ? handler(input) : {}));
  } catch {
    process.stdout.write("{}");
  }
}
export {
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop
};
