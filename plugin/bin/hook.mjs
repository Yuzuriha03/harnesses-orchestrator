#!/usr/bin/env node

// mcp-server/src/hook-cli.ts
import fs4 from "node:fs";
import path4 from "node:path";
import { fileURLToPath } from "node:url";
import { createHash as createHash3 } from "node:crypto";

// mcp-server/src/collab-grants.ts
import fs3 from "node:fs";
import path3 from "node:path";
import { createHash as createHash2, randomBytes as randomBytes2, timingSafeEqual } from "node:crypto";

// mcp-server/src/plan-grants.ts
import fs2 from "node:fs";
import path2 from "node:path";
import { randomBytes } from "node:crypto";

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
var COLLAB_MODES = ["off", "on-demand", "auto-batch"];
var DELEGATION_MODES = [
  "on-demand",
  "prefer-workers",
  "strict-workers"
];
var DEFAULT_DISPATCH_POLICY = {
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
  enableParallel: true
};
function defaultDispatchPolicy() {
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
    enableParallel: DEFAULT_DISPATCH_POLICY.enableParallel
  };
}
function effortPolicy(profile, role) {
  return (role && profile?.roleEfforts?.[role]) ?? profile;
}
function getEffectiveModelEfforts(profile, role) {
  const allowed = effortPolicy(profile, role)?.allowedEfforts;
  return allowed?.length ? allowed : profile?.supportedEfforts ?? [];
}
function getModelDefaultEffort(profile, role) {
  const policy = effortPolicy(profile, role);
  return policy?.allowedEfforts?.length === 1 ? policy.allowedEfforts[0] : policy?.defaultEffort;
}
function getModelUserGatedEfforts(profile, role) {
  return effortPolicy(profile, role)?.userGatedEfforts ?? [];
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
  if (model.roleEfforts) copy.roleEfforts = structuredClone(model.roleEfforts);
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
  if (record.collabMode !== void 0) {
    const mode = record.collabMode;
    if (typeof mode !== "string" || !COLLAB_MODES.includes(mode)) {
      schemaError(
        `${pathLabel}.collabMode`,
        `expected one of: ${COLLAB_MODES.join(", ")}.`
      );
    }
    policy.collabMode = mode;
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
  booleanField("auditOnly");
  booleanField("requireAudit");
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
function effortList(value, label) {
  if (value === void 0) return void 0;
  if (!Array.isArray(value)) schemaError(label, "expected an array of strings.");
  return value.map((entry, i) => validateEffortString(entry, `${label}[${i}]`));
}
function validateEffortPolicy(record, pathLabel, supported, options, role) {
  const validated = {};
  const allowed = effortList(record.allowedEfforts, `${pathLabel}.allowedEfforts`);
  if (allowed?.length) {
    if (supported?.length && allowed.some((entry) => !supported.includes(entry))) {
      schemaError(`${pathLabel}.allowedEfforts`, "must be included in supportedEfforts.");
    }
    validated.allowedEfforts = [...new Set(allowed)];
  }
  const effectiveEfforts = getEffectiveModelEfforts({ ...validated, supportedEfforts: supported });
  const source = validated.allowedEfforts ? "allowedEfforts" : "supportedEfforts";
  if (record.defaultEffort !== void 0) {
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
      "roleEfforts",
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
  const supported = effortList(record.supportedEfforts, `${pathLabel}.supportedEfforts`);
  if (supported) profile.supportedEfforts = [...new Set(supported)];
  Object.assign(profile, validateEffortPolicy(record, pathLabel, supported, options));
  if (record.roleEfforts !== void 0) {
    const label2 = `${pathLabel}.roleEfforts`;
    const roles = assertObject(record.roleEfforts, label2);
    rejectUnknownKeys(roles, ["execution", "advisor"], label2);
    for (const roleKey of ["execution", "advisor"]) {
      if (!Object.hasOwn(roles, roleKey)) continue;
      const roleLabel = `${label2}.${roleKey}`;
      const entry = assertObject(roles[roleKey], roleLabel);
      rejectUnknownKeys(entry, ["allowedEfforts", "defaultEffort", "userGatedEfforts"], roleLabel);
      profile.roleEfforts ??= {};
      profile.roleEfforts[roleKey] = validateEffortPolicy(entry, roleLabel, supported, options, roleKey);
    }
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

// mcp-server/src/plan-grants.ts
var PLAN_GRANT_TTL_MS = 3e4;
var SENSITIVE_PLAN_NAME = /^\.env|secret|token|credential|password|id_(?:rsa|dsa|ecdsa|ed25519)|(?:^|[._-])(?:auth|private[-_]?key|api[-_]?key|netrc|npmrc|pypirc|pem|key)(?:[._-]|$)/i;
var GRANT_TOOLS = ["StartTask", "RunTask", "StartBatch"];
function isGrantTool(value) {
  return GRANT_TOOLS.some((tool) => value === tool);
}
function isSupportedPlanName(name) {
  return !SENSITIVE_PLAN_NAME.test(name) && /\.(?:md|markdown|txt|json|ya?ml)$/i.test(name) && !/[:\r\n]/.test(name);
}
function isValidConversationId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && !id.includes("..") && id !== ".";
}
function normalizeContainmentPath(value) {
  const resolved = path2.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isStrictlyInsidePath(root, target) {
  const rel = path2.relative(normalizeContainmentPath(root), normalizeContainmentPath(target));
  return !!rel && rel !== ".." && !rel.startsWith(".." + path2.sep) && !path2.isAbsolute(rel);
}
function planDataDir(env) {
  return env.PLUGIN_DATA?.trim() || resolveDataDir(env);
}
function resolvePlanGrantsDir(env = process.env) {
  return path2.join(planDataDir(env), "plan-grants");
}
function validGrants(dir, now) {
  const grants = [];
  for (const name of fs2.readdirSync(dir)) {
    const temporary = name.startsWith("grant-") && name.endsWith(".tmp");
    if (!temporary && !name.endsWith(".json")) continue;
    const file = path2.join(dir, name);
    try {
      const stat = fs2.lstatSync(file);
      if (!stat.isFile()) continue;
      if (temporary) {
        if (now - stat.mtimeMs > PLAN_GRANT_TTL_MS) fs2.unlinkSync(file);
        continue;
      }
      const data = fs2.readFileSync(file, "utf8");
      let grant;
      try {
        grant = JSON.parse(data);
      } catch {
        grant = null;
      }
      if (grant?.v !== 1 || typeof grant.target !== "string" || !grant.target || typeof grant.conversationId !== "string" || !isValidConversationId(grant.conversationId) || !isGrantTool(grant.tool) || typeof grant.expiresAt !== "number" || !Number.isFinite(grant.expiresAt) || grant.expiresAt < now) {
        fs2.unlinkSync(file);
        continue;
      }
      grants.push({ file, target: grant.target, conversationId: grant.conversationId, tool: grant.tool });
    } catch {
    }
  }
  return grants;
}
function issuePlanGrant({
  target,
  conversationId,
  tool,
  count = 1,
  env,
  now = Date.now()
}) {
  if (!isValidConversationId(conversationId) || !isGrantTool(tool)) return [];
  const dir = resolvePlanGrantsDir(env);
  fs2.mkdirSync(dir, { recursive: true, mode: 448 });
  if (!fs2.lstatSync(dir).isDirectory()) return [];
  validGrants(dir, now);
  const data = JSON.stringify({ v: 1, target, conversationId, tool, expiresAt: now + PLAN_GRANT_TTL_MS });
  const files = [];
  const limit = Math.max(1, Math.min(10, Math.trunc(count) || 1));
  for (let i = 0; i < limit; i++) {
    const id = `${now}-${randomBytes(12).toString("hex")}`;
    const tmp = path2.join(dir, `grant-${id}.tmp`);
    const file = path2.join(dir, `grant-${id}.json`);
    try {
      fs2.writeFileSync(tmp, data, { flag: "wx", mode: 384 });
      fs2.renameSync(tmp, file);
      files.push(file);
    } catch (error) {
      try {
        fs2.unlinkSync(tmp);
      } catch {
      }
      throw error;
    }
  }
  return files;
}

// mcp-server/src/collab-grants.ts
function resolveTrustedEnvConversationId(env = process.env) {
  return env.ANTIGRAVITY_CONVERSATION_ID?.trim() || env.AGY_CONVERSATION_ID?.trim() || null;
}
var COLLAB_GRANT_TTL_MS = 3e4;
var COLLAB_GRANT_NONCE_KEY = "_collab_grant";
var COLLAB_GRANT_TOOLS = [
  "CollabBus",
  "StartTask",
  "StartBatch",
  "ResumeTask",
  "RunTask",
  "CheckTasks",
  "WaitTasks",
  "CancelTask",
  "SteerTask",
  "RewindSession",
  "ForkSession",
  "DeleteSession"
];
function isCollabGrantTool(value) {
  return COLLAB_GRANT_TOOLS.some((tool) => value === tool);
}
function isPlainInitialDispatch(tool, args) {
  const usesPeer = (task) => task.collab === true || task.group_id !== void 0 || task.peer_handle !== void 0 || task.owned_paths !== void 0 || task.standby === true || task.wake_on !== void 0 || task.max_wake_rounds !== void 0;
  if (tool === "StartTask" || tool === "RunTask") return !usesPeer(args);
  if (tool !== "StartBatch" || args.collab === true || args.group_id !== void 0) return false;
  return !Array.isArray(args.tasks) || !args.tasks.some((task) => task && typeof task === "object" && !Array.isArray(task) && usesPeer(task));
}
function canonicalizeArgs(value) {
  function encode(item, root = false) {
    if (Array.isArray(item)) {
      return "[" + Array.from(item, (entry) => encode(entry ?? null)).join(",") + "]";
    }
    if (item && typeof item === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(item))) {
      const obj = item;
      return "{" + Object.keys(obj).sort().filter((key) => !(root && key === COLLAB_GRANT_NONCE_KEY) && obj[key] !== void 0).map((key) => JSON.stringify(key) + ":" + encode(obj[key])).join(",") + "}";
    }
    return JSON.stringify(item);
  }
  return encode(value, true);
}
function hashCanonicalArgs(args) {
  return createHash2("sha256").update(canonicalizeArgs(args)).digest("hex");
}
function resolveCollabGrantsDir(env = process.env) {
  return path3.join(planDataDir(env), "collab-grants");
}
function validNonce(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}
function validGrants2(dir, now) {
  const entries = [];
  for (const name of fs3.readdirSync(dir)) {
    if (!name.endsWith(".json") && !/^grant-.*\.tmp$/.test(name)) continue;
    const file = path3.join(dir, name);
    try {
      const stat = fs3.lstatSync(file);
      if (!stat.isFile()) continue;
      if (name.endsWith(".tmp")) {
        if (now - stat.mtimeMs > COLLAB_GRANT_TTL_MS) fs3.unlinkSync(file);
        continue;
      }
      const raw = fs3.readFileSync(file, "utf8");
      let grant;
      try {
        grant = JSON.parse(raw);
      } catch {
        grant = null;
      }
      if (grant?.v !== 1 || !validNonce(grant.nonce) || !isValidConversationId(grant.conversationId) || !isCollabGrantTool(grant.tool) || typeof grant.argsHash !== "string" || !/^[a-f0-9]{64}$/.test(grant.argsHash) || !Number.isFinite(grant.expiresAt) || grant.expiresAt <= now) {
        fs3.unlinkSync(file);
        continue;
      }
      entries.push({ file, grant });
    } catch {
    }
  }
  return entries;
}
function issueCollabGrant({
  conversationId,
  tool,
  args,
  env,
  now = Date.now()
}) {
  if (!isValidConversationId(conversationId) || !isCollabGrantTool(tool)) return null;
  const dir = resolveCollabGrantsDir(env);
  fs3.mkdirSync(dir, { recursive: true, mode: 448 });
  if (!fs3.lstatSync(dir).isDirectory()) return null;
  validGrants2(dir, now);
  const nonce = randomBytes2(16).toString("hex");
  const data = JSON.stringify({
    v: 1,
    nonce,
    conversationId,
    tool,
    argsHash: hashCanonicalArgs(args),
    expiresAt: now + COLLAB_GRANT_TTL_MS
  });
  const prefix = path3.join(dir, `grant-${randomBytes2(16).toString("hex")}`);
  try {
    fs3.writeFileSync(prefix + ".tmp", data, { flag: "wx", mode: 384 });
    fs3.renameSync(prefix + ".tmp", prefix + ".json");
    return nonce;
  } catch (error) {
    try {
      fs3.unlinkSync(prefix + ".tmp");
    } catch {
    }
    throw error;
  }
}

// mcp-server/src/history.ts
var REDACTED_SECRET = "[REDACTED]";
var SECRET_PATTERNS = [
  /(?<=^[-+]|^|[^A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/gm,
  /(?<=^[-+]|^|[^A-Za-z0-9_-])sk-(?:proj|live|test|svcacct)-[A-Za-z0-9_-]{16,}/gm,
  /(?<=^[-+]|^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/gm,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])gh[pou]_[A-Za-z0-9]{20,}/g,
  /(?<=^[-+]|^|[^A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/gm,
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
function readObject(file) {
  try {
    const value = JSON.parse(fs4.readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
  }
  return {};
}
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function samePath(a, b) {
  return normalizeContainmentPath(a) === normalizeContainmentPath(b);
}
function checkedDirectory(root, dir) {
  if (!fs4.lstatSync(dir).isDirectory()) return false;
  const real = fs4.realpathSync(dir);
  return samePath(real, dir) && isStrictlyInsidePath(root, real);
}
function readSwarmFile(root, file, limit, options = {}) {
  const before = fs4.lstatSync(file, { bigint: true });
  if (!before.isFile()) throw new Error("Expected a regular swarm file");
  const real = fs4.realpathSync(file);
  if (!samePath(real, file) || !isStrictlyInsidePath(root, real)) throw new Error("Redirected swarm file");
  const fd = fs4.openSync(real, fs4.constants.O_RDONLY | fs4.constants.O_NONBLOCK);
  try {
    const opened = fs4.fstatSync(fd, { bigint: true });
    const current = fs4.lstatSync(file, { bigint: true });
    if (!opened.isFile() || !current.isFile() || !samePath(fs4.realpathSync(file), real) || [before, current].some((stat) => stat.dev !== opened.dev || stat.ino !== opened.ino)) {
      throw new Error("Swarm file changed while opening");
    }
    if (!options.prefix && opened.size > limit) throw new Error("Oversized swarm file");
    if (options.budget) {
      if (opened.size > options.budget.remaining) throw new Error("Swarm read budget exceeded");
      options.budget.remaining -= Number(opened.size);
    }
    const buffer = Buffer.alloc(Number(opened.size > limit ? limit : opened.size));
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs4.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (!count) throw new Error("Short swarm read");
      bytes += count;
    }
    if (!options.prefix && fs4.fstatSync(fd, { bigint: true }).size !== opened.size) throw new Error("Swarm file changed");
    return { buffer, oversized: opened.size > bytes };
  } finally {
    fs4.closeSync(fd);
  }
}
var assignmentHeader = /^You have just started\. Your assignment \(recorded on the board as #\d+ for @([^)]+)\):/;
var systemPreamble = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n";
function parseOversizedStep(prefix) {
  let inString = false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] === '"') {
      inString = !inString;
    } else if (inString && prefix[i] === "\\") {
      const escape = prefix.slice(i, i + 6);
      if (escape === "\\" || /^\\u[\da-fA-F]{0,3}$/.test(escape)) {
        prefix = prefix.slice(0, i);
        break;
      }
      i++;
    }
  }
  return JSON.parse(inString ? prefix + '"}' : prefix);
}
function transcriptAssignment(input, artifactDir) {
  try {
    const file = clean(input.transcriptPath) || path4.join(artifactDir, ".system_generated", "logs", "transcript.jsonl");
    const { buffer, oversized } = readSwarmFile(artifactDir, file, 4096, { prefix: true });
    const newline = buffer.indexOf(10);
    const partial = oversized && newline < 0;
    const line = new TextDecoder("utf-8", { fatal: true }).decode(
      newline < 0 ? buffer : buffer.subarray(0, newline),
      { stream: partial }
    );
    const step = partial ? parseOversizedStep(line) : JSON.parse(line);
    if (step.step_index !== 0 || step.source !== "SYSTEM" || step.type !== "SYSTEM_MESSAGE" || typeof step.content !== "string") return null;
    const content = step.content.startsWith(systemPreamble) ? step.content.slice(systemPreamble.length) : step.content;
    const message = /^\[Message\] timestamp=\S+ sender=(\S+) priority=\S+ content=/.exec(content);
    if (!message) return null;
    const sender = message[1];
    const assignedName = assignmentHeader.exec(content.slice(message[0].length))?.[1];
    return assignedName && isValidConversationId(sender) && sender !== clean(input.conversationId) ? { swarmId: sender, sender, assignedName } : null;
  } catch {
    return null;
  }
}
function messageAssignment(msg, id) {
  const meta = msg.sourceMetadata;
  if (clean(msg.recipient) !== id || !isRecord(meta) || !isRecord(meta.tool) || !isRecord(meta.tool.toolCall) || clean(meta.tool.toolCall.name) !== "swarm") return null;
  const assignedName = assignmentHeader.exec(clean(msg.content))?.[1];
  const sender = clean(msg.sender);
  const root = clean(meta.rootConversationId);
  const swarmId = isValidConversationId(root) ? root : sender;
  if (!assignedName || !isValidConversationId(sender) || sender === id || swarmId === id) return null;
  return { swarmId, sender, assignedName };
}
function findMessageAssignment(artifactDir, id) {
  const messages = path4.join(artifactDir, ".system_generated", "messages");
  const budget = { remaining: 256 * 1024 };
  let candidates = 0;
  let found = null;
  for (const dir of [path4.join(messages, "undelivered"), messages]) {
    if (!fs4.existsSync(dir) || !checkedDirectory(artifactDir, dir)) continue;
    const entries = fs4.opendirSync(dir, { bufferSize: 1 });
    try {
      for (let i = 0; i < 32 && candidates < 8 && budget.remaining > 0; i++) {
        const entry = entries.readSync();
        if (!entry) break;
        if (!entry.isFile() || entry.name === "read.json" || !entry.name.endsWith(".json")) continue;
        candidates++;
        try {
          const { buffer } = readSwarmFile(artifactDir, path4.join(dir, entry.name), 64 * 1024, { budget });
          const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
          const assignment = isRecord(msg) && messageAssignment(msg, id);
          if (!assignment) continue;
          if (found && (found.swarmId !== assignment.swarmId || found.assignedName !== assignment.assignedName || found.sender !== assignment.sender)) return null;
          found = assignment;
        } catch {
        }
      }
    } finally {
      entries.closeSync();
    }
  }
  return found;
}
function isSwarmObserver(name) {
  return /^(?:monitor|narrator)(?:-\d+)?$/.test(name);
}
function isActiveWorkAgent(name, member) {
  return isRecord(member) && clean(member.role) === "worker" && member.killed === false && !isSwarmObserver(name);
}
function swarmText(value, env, config) {
  return redact(value, env, config).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 80);
}
function detectSwarmContext(input) {
  const id = clean(input.conversationId);
  const dir = clean(input.artifactDirectoryPath);
  if (!isValidConversationId(id) || !dir) return null;
  try {
    const artifactDir = fs4.realpathSync(dir);
    const brainRoot = path4.dirname(artifactDir);
    if (!fs4.statSync(artifactDir).isDirectory() || !samePath(artifactDir, path4.join(brainRoot, id))) return null;
    const roster = path4.join(".system_generated", "swarm", "members.json");
    const coordinator = fs4.existsSync(path4.join(artifactDir, roster));
    let assignment = null;
    if (!coordinator) {
      assignment = transcriptAssignment(input, artifactDir);
      if (!assignment || !fs4.existsSync(path4.join(brainRoot, assignment.sender, roster))) {
        const message = findMessageAssignment(artifactDir, id);
        if (!message || assignment && (assignment.sender !== message.sender || assignment.assignedName !== message.assignedName)) return null;
        assignment = message;
      }
    }
    const swarmId = assignment?.swarmId ?? id;
    const coordDir = assignment ? path4.join(brainRoot, swarmId) : artifactDir;
    if (!checkedDirectory(brainRoot, coordDir)) return null;
    const { buffer } = readSwarmFile(coordDir, path4.join(coordDir, roster), 256 * 1024);
    const { title, members } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    if (!isRecord(members)) return null;
    const entries = Object.entries(members);
    const coordinators = entries.filter(([, m]) => isRecord(m) && clean(m.role) === "coordinator");
    const leader = coordinators[0]?.[1];
    if (coordinators.length !== 1 || !isRecord(leader) || leader.killed !== false || clean(leader.conversation_id) !== swarmId) return null;
    const byId = (target) => entries.filter(([, m]) => isRecord(m) && clean(m.conversation_id) === target);
    if (assignment && byId(swarmId).length !== 1) return null;
    const matches = byId(id);
    if (matches.length !== 1) return null;
    const [name, member] = matches[0];
    if (assignment) {
      if (name !== assignment.assignedName || !isActiveWorkAgent(name, member)) return null;
      if (assignment.sender !== swarmId) {
        const senders = byId(assignment.sender);
        if (senders.length !== 1 || !isActiveWorkAgent(...senders[0])) return null;
      }
    }
    const activeWorkers = entries.filter(([key, m]) => isActiveWorkAgent(key, m)).length;
    return {
      role: assignment ? "worker" : "coordinator",
      swarmId,
      activeWorkers,
      title: clean(title),
      memberName: name
    };
  } catch {
    return null;
  }
}
function hookConfig(env) {
  const configPath = resolveConfigPath({ ...env, HARNESSES_DATA_DIR: planDataDir(env) });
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
    const defaultEffort = getModelDefaultEffort(profile, role);
    const efforts = getEffectiveModelEfforts(profile, role);
    const choices = efforts.length ? efforts : defaultEffort ? [defaultEffort] : [];
    const marked = choices.map((entry) => entry === defaultEffort ? entry + "*" : entry);
    const gated = getModelUserGatedEfforts(profile, role);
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
  const auditOnly = policy.auditOnly === true;
  const requireAudit = policy.requireAudit === true;
  const modeGuidance = auditOnly ? "Audit-only mode is ON: perform all coding, edits, and tests directly in Antigravity; only invoke harnesses-orchestrator_run for read-only Advisor audits (role='advisor', sandbox='read-only'). Execution and write-enabled worker dispatches are blocked." : guidance[policy.agyOrchestratorMode];
  const requireAuditGuidance = requireAudit ? "Mandatory audit mode is ON (policy.requireAudit=true): before ending any turn that modified non-exempt workspace code, run a read-only Advisor audit (role='advisor', sandbox='read-only') via harnesses-orchestrator_run. The Stop hook enforces this." : "";
  const light = /orchestrator|hydrogen|helium/i.test(input.modelName ?? "");
  const root = clean(env.PLUGIN_ROOT) || path4.resolve(path4.dirname(fileURLToPath(import.meta.url)), "..");
  const swarm = detectSwarmContext(input);
  const title = swarm ? swarmText(swarm.title, env, config) : "";
  let briefing = "";
  if (swarm?.role === "worker") {
    const memberName = swarmText(swarm.memberName, env, config);
    briefing = auditOnly ? `Swarm worker (@${memberName}${title ? ` in "${title}"` : ""}): audit-only mode is ON \u2014 direct workspace edits are allowed for your assigned slice; only read-only Advisor audits may use harnesses-orchestrator_run.` : `Swarm worker (@${memberName}${title ? ` in "${title}"` : ""}): direct workspace edits are allowed for your assigned slice; use harnesses-orchestrator_run only when your brief requests an external CLI or cross-model audit.`;
  } else if (swarm && swarm.activeWorkers > 0) {
    briefing = auditOnly ? `Active swarm (${title ? `"${title}", ` : ""}${swarm.activeWorkers} active worker(s)): coordinate via swarm tools; audit-only mode is ON so external CLIs are restricted to read-only Advisor review.` : `Active swarm (${title ? `"${title}", ` : ""}${swarm.activeWorkers} active worker(s)): coordinate via swarm tools; external CLIs remain available for cross-model execution or Advisor review.`;
  }
  return inject([
    `harnesses-orchestrator_run (${light ? "AGY Orchestrator / light executor" : "AGY"}): enabled=${enabled.join(", ") || "none"}`,
    `defaultExecutionProfile=${describeProfile("execution")} defaultAdvisorProfile=${describeProfile("advisor")} defaultSandbox=${sandbox}`,
    `delegationMode=${policy.delegationMode} agyOrchestratorMode=${policy.agyOrchestratorMode}. ${modeGuidance}`,
    `advisorReviewMode=${policy.advisorReviewMode} collabMode=${policy.collabMode ?? "on-demand"} auditOnly=${auditOnly} requireAudit=${requireAudit} enableParallel=${policy.enableParallel} autoFallback=${policy.autoFallback}`,
    `Exemptions: skipFrontend=${policy.skipFrontend} skipPureText=${policy.skipPureText} skipTrivial=${policy.skipTrivial}`,
    `wait_script=${path4.join(root, "bin", "wait.mjs")} live_dir=${path4.join(planDataDir(env), "live")}`,
    requireAuditGuidance,
    clean(policy.customNotes),
    briefing
  ].filter(Boolean).join("\n"), env, config);
}
var dispatchTools = /* @__PURE__ */ new Set(["StartTask", "ResumeTask", "RunTask", "StartBatch"]);
var writeTools = /* @__PURE__ */ new Set(["edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content"]);
function tiny(value) {
  return typeof value === "string" && value.length <= 300 && value.split(/\r\n?|\n/).length <= 5;
}
function canonicalPath(value) {
  let ancestor = path4.resolve(value);
  const suffix = [];
  while (!fs4.existsSync(ancestor)) {
    const parent = path4.dirname(ancestor);
    if (parent === ancestor) return path4.resolve(value);
    suffix.unshift(path4.basename(ancestor));
    ancestor = parent;
  }
  return path4.join(fs4.realpathSync(ancestor), ...suffix);
}
function relativeInside(root, target) {
  const relative = path4.relative(canonicalPath(root), target);
  return path4.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path4.sep) ? null : relative;
}
function grantArtifactPlans(input, original, tool, cwd, env) {
  const conversationId = clean(input.conversationId);
  const artifactDir = clean(input.artifactDirectoryPath);
  if (!isValidConversationId(conversationId) || !artifactDir) return;
  let root;
  try {
    root = fs4.realpathSync(artifactDir);
    if (!fs4.statSync(root).isDirectory()) return;
  } catch {
    return;
  }
  const tasks = tool === "StartBatch" ? Array.isArray(original.tasks) ? original.tasks.slice(0, 10) : [] : [original];
  const plans = /* @__PURE__ */ new Map();
  for (const task of tasks) {
    if (!task || typeof task !== "object" || Array.isArray(task)) continue;
    const file = clean(task.plan_file) || clean(original.plan_file);
    if (!file || !isSupportedPlanName(path4.basename(file))) continue;
    const workdir = clean(task.workdir) || clean(original.workdir) || cwd;
    try {
      const target = fs4.realpathSync(path4.resolve(workdir, file));
      if (!isStrictlyInsidePath(root, target) || !isSupportedPlanName(path4.basename(target)) || !fs4.statSync(target).isFile()) continue;
      const key = normalizeContainmentPath(target);
      const plan = plans.get(key) ?? { target, count: 0 };
      plan.count++;
      plans.set(key, plan);
    } catch {
    }
  }
  for (const { target, count } of plans.values()) {
    try {
      issuePlanGrant({ target, conversationId, tool, count, env });
    } catch {
    }
  }
}
function isExemptWrite(name, args, absolute, relative, policy) {
  const file = path4.basename(absolute);
  if (policy.skipPureText && (/\.(md|markdown|mdx|txt|rst|adoc)$/i.test(file) || /^(README|LICENSE|CHANGELOG)$/i.test(file))) return true;
  if (policy.skipFrontend && (/\.(html?|css|scss|sass|less|svg|vue|svelte|jsx|tsx)$/i.test(file) || /(?:^|[\\/])(web|frontend|ui|styles|public|i18n)[\\/]/i.test(relative))) return true;
  if (policy.skipTrivial && name === "edit_file") {
    const edits = Array.isArray(args.Edits) ? args.Edits : [args];
    if (edits.length === 1 && tiny(edits[0]?.Target) && tiny(edits[0]?.Replacement)) return true;
  }
  return false;
}
function hookStatePath(input, env) {
  const id = clean(input.conversationId);
  if (!id) return null;
  const dir = path4.join(planDataDir(env), "live");
  const hash = createHash3("sha256").update(id).digest("hex");
  const stateDir = input.artifactDirectoryPath ? path4.join(input.artifactDirectoryPath, "scratch") : dir;
  return path4.join(stateDir, `.hook-state-${hash}.json`);
}
function readHookState(input, env) {
  const id = clean(input.conversationId);
  const statePath = hookStatePath(input, env);
  if (!statePath) return { path: null, id, state: {} };
  const raw = readObject(statePath);
  return { path: statePath, id, state: raw.conversationId === id ? raw : {} };
}
function writeHookState(statePath, id, state) {
  atomicWriteFileSync(statePath, JSON.stringify({ ...state, conversationId: id }));
}
function markAuditPending(input, env) {
  const { path: statePath, id, state } = readHookState(input, env);
  if (!statePath) return;
  try {
    writeHookState(statePath, id, {
      ...state,
      auditLastEditAtMs: Date.now(),
      auditBlocks: 0
    });
  } catch {
  }
}
function isReadOnlyAdvisorTask(task, defaults = {}) {
  const role = clean(task.role) || clean(defaults.role);
  if (role !== "advisor") return false;
  const sandbox = clean(task.sandbox) || clean(defaults.sandbox) || "read-only";
  return sandbox === "read-only";
}
function dispatchMayEditWorkspace(tool, original) {
  if (!dispatchTools.has(tool)) return false;
  if (tool === "StartBatch" && Array.isArray(original.tasks)) {
    return original.tasks.some((task) => isRecord(task) && !isReadOnlyAdvisorTask(task, original));
  }
  return !isReadOnlyAdvisorTask(original);
}
function isCompletedReadOnlyAdvisorJob(job) {
  if (job.status !== "done") return false;
  return job.role === "advisor" && job.sandbox === "read-only";
}
function isActiveReadOnlyAdvisorJob(job) {
  return (job.status === "running" || job.status === "queued") && isPidAlive(job.server_pid) && job.role === "advisor" && job.sandbox === "read-only";
}
function handlePreToolUse(input, env = process.env) {
  const { name, args } = input.toolCall ?? {};
  if (!name || !args || typeof args !== "object" || Array.isArray(args)) return {};
  const lazy = name === "call_mcp_tool" || name === "CallMcpTool";
  if (lazy && args.ServerName !== "harnesses-orchestrator_run") return {};
  const tool = lazy ? clean(args.ToolName) : name.replace(/^mcp_harnesses-orchestrator_run_/, "");
  const cwd = clean(input.cwd) || clean(input.workspacePaths?.[0]);
  if (isCollabGrantTool(tool)) {
    const original = lazy ? args.Arguments ?? {} : args;
    if (!isRecord(original) || ![Object.prototype, null].includes(Object.getPrototypeOf(original))) return {};
    const hookConvId = clean(input.conversationId);
    const { conversation_title: title, conversation_id: owner, workdir } = original;
    if (owner != null && typeof owner !== "string") {
      return { decision: "deny", reason: "Invalid conversation_id parameter." };
    }
    if (hookConvId && clean(owner) && clean(owner) !== hookConvId) {
      return {
        decision: "deny",
        reason: "Conflicting conversation_id: caller attempted to target a different conversation than the active Antigravity session."
      };
    }
    const patches = {};
    const validSession = isValidConversationId(hookConvId);
    if (validSession && !clean(owner)) patches.conversation_id = hookConvId;
    const initialDispatch = dispatchTools.has(tool) && tool !== "ResumeTask";
    const owned = owner === void 0 || typeof owner === "string" && (!owner.trim() || owner.trim() === hookConvId);
    if (owned && (tool === "StartTask" || tool === "RunTask" || tool === "StartBatch")) {
      grantArtifactPlans(input, original, tool, cwd, env);
    }
    if (initialDispatch && cwd && (workdir == null || typeof workdir === "string" && !workdir.trim())) {
      patches.workdir = cwd;
    }
    if (initialDispatch && owned && (title == null || typeof title === "string" && !title.trim())) {
      const swarm = detectSwarmContext(input);
      if (swarm?.role === "worker") {
        const config2 = hookConfig(env);
        const label = swarmText(swarm.title, env, config2) || "Swarm";
        const memberName = swarmText(swarm.memberName, env, config2);
        patches.conversation_title = redact(`${label} \xB7 @${memberName}`, env, config2).slice(0, 120);
      }
    }
    const postPatchArgs = { ...original, ...patches };
    delete postPatchArgs[COLLAB_GRANT_NONCE_KEY];
    let nonce = null;
    const trusted = resolveTrustedEnvConversationId(env) === hookConvId;
    const autoBatchCollab = tool === "StartBatch" && original.collab !== false && Array.isArray(original.tasks) && original.tasks.length >= 2 && hookConfig(env).policy.collabMode === "auto-batch";
    if (validSession && !trusted && (autoBatchCollab || !isPlainInitialDispatch(tool, original))) {
      try {
        nonce = issueCollabGrant({ conversationId: hookConvId, tool, args: postPatchArgs, env });
      } catch {
      }
    }
    if (nonce) {
      patches[COLLAB_GRANT_NONCE_KEY] = nonce;
      postPatchArgs[COLLAB_GRANT_NONCE_KEY] = nonce;
    } else if (Object.hasOwn(original, COLLAB_GRANT_NONCE_KEY)) {
      patches[COLLAB_GRANT_NONCE_KEY] = null;
    }
    if (dispatchMayEditWorkspace(tool, original) && hookConfig(env).policy.requireAudit === true) {
      markAuditPending(input, env);
    }
    if (!Object.keys(patches).length) return {};
    return { decision: "allow", overwrite: lazy ? { Arguments: postPatchArgs } : patches };
  }
  if (!writeTools.has(name)) return {};
  const target = [args.Path, args.TargetFile, args.file_path, args.path].map(clean).find(Boolean);
  if (!target) return {};
  const absolute = canonicalPath(path4.resolve(cwd, target));
  if (input.artifactDirectoryPath && relativeInside(input.artifactDirectoryPath, absolute) !== null) return {};
  const relative = input.workspacePaths?.filter(clean).map((dir) => relativeInside(dir, absolute)).find((rel) => Boolean(rel));
  if (!relative) return {};
  const config = hookConfig(env);
  const { policy } = config;
  const exempt = isExemptWrite(name, args, absolute, relative, policy);
  const externalGuardApplies = policy.auditOnly !== true && policy.agyOrchestratorMode === "external-executor" && Object.values(config.harnesses).some((h) => h.enabled) && detectSwarmContext(input)?.role !== "worker";
  if (externalGuardApplies && !exempt) {
    return {
      decision: "deny",
      reason: redact(`AGY Orchestrator is in External Executor mode: delegate edits to ${relative} via harnesses-orchestrator_run (StartTask / StartBatch / ResumeTask) instead of editing directly. Switch AGY Orchestrator mode to Hybrid or Off in Workers Monitor -> Settings to allow direct edits.`, env, config)
    };
  }
  if (policy.requireAudit === true && !exempt) {
    markAuditPending(input, env);
  }
  return {};
}
function liveJobs(dir, id) {
  const jobs = [];
  try {
    for (const entry of fs4.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".json")) continue;
      const job = readObject(path4.join(dir, entry.name));
      if (job.conversation_id === id && /^[\w-]{1,64}$/.test(clean(job.job_id))) jobs.push(job);
    }
  } catch {
  }
  return jobs;
}
function handlePreInvocation(input, env = process.env) {
  const { path: statePath, id, state: previous } = readHookState(input, env);
  if (!statePath) return {};
  const dir = path4.join(planDataDir(env), "live");
  const seen = new Set(Array.isArray(previous.seen) ? previous.seen : []);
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
  writeHookState(statePath, id, { ...previous, seen: current });
  return result;
}
var MAX_FORCED_AUDIT_BLOCKS = 2;
function handleStop(input, env = process.env) {
  if (input.terminationReason !== "NO_TOOL_CALL" || input.fullyIdle !== true || input.continuationActive === true) return {};
  const id = clean(input.conversationId);
  if (!id) return {};
  const jobs = liveJobs(path4.join(planDataDir(env), "live"), id);
  const active = jobs.filter((job) => (job.status === "running" || job.status === "queued") && isPidAlive(job.server_pid)).map((job) => job.job_id);
  if (active.length) {
    return {
      decision: "continue",
      reason: redact(`Active harnesses-orchestrator worker(s) [${active.join(", ")}] are still running for this conversation with no background waiter attached. Run the wait.mjs background command (WaitMsBeforeAsync: 500) or WaitTasks before ending the turn.`, env)
    };
  }
  const config = hookConfig(env);
  if (config.policy.requireAudit !== true || !Object.values(config.harnesses).some((h) => h.enabled)) return {};
  const { path: statePath, state } = readHookState(input, env);
  if (!statePath) return {};
  const lastEditAtMs = typeof state.auditLastEditAtMs === "number" && Number.isFinite(state.auditLastEditAtMs) ? state.auditLastEditAtMs : 0;
  if (lastEditAtMs <= 0) return {};
  const completedAudit = jobs.some((job) => {
    if (!isCompletedReadOnlyAdvisorJob(job)) return false;
    const finishedAt = Number(job.finished_at_ms ?? job.updated_at_ms ?? 0);
    return Number.isFinite(finishedAt) && finishedAt >= lastEditAtMs;
  });
  if (completedAudit) {
    const nextState = { ...state };
    delete nextState.auditLastEditAtMs;
    delete nextState.auditBlocks;
    try {
      writeHookState(statePath, id, nextState);
    } catch {
    }
    return {};
  }
  if (jobs.some(isActiveReadOnlyAdvisorJob)) return {};
  const blocks = typeof state.auditBlocks === "number" && Number.isFinite(state.auditBlocks) ? state.auditBlocks : 0;
  if (blocks >= MAX_FORCED_AUDIT_BLOCKS) return {};
  try {
    writeHookState(statePath, id, { ...state, auditBlocks: blocks + 1 });
  } catch {
    return {};
  }
  return {
    decision: "continue",
    reason: redact("Mandatory audit mode is ON (policy.requireAudit=true): non-exempt workspace code was modified since the last completed read-only Advisor audit. Run a read-only Advisor audit (StartTask with role='advisor', sandbox='read-only') via harnesses-orchestrator_run and address any real findings before ending the turn. Disable Require audit in Workers Monitor -> Settings to bypass.", env, config)
  };
}
if (process.argv[1] && path4.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const handlers = /* @__PURE__ */ new Map([
    ["session-start", handleSessionStart],
    ["pre-tool-use", handlePreToolUse],
    ["pre-invocation", handlePreInvocation],
    ["stop", handleStop]
  ]);
  try {
    const input = JSON.parse(fs4.readFileSync(0, "utf8"));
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
