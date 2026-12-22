import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { VALID_REASONING_EFFORTS } from "./effort.ts";
import type { HarnessType, ReasoningEffort } from "./types.ts";
import {
  getEffectiveHomeDir,
  type HarnessConfig,
  type UserConfig,
} from "./user-config.ts";
import { resolveHarnessCommand } from "./backends/registry.ts";
import { spawnProcess, terminateChild } from "./process-utils.ts";
import { errorMessage } from "./util.ts";

export interface DiscoveredModel {
  harness: string;
  harnessType: HarnessType;
  model: string;
  label: string;
  suggestedId: string;
  supportedEfforts: string[];
  defaultEffort: string | null;
  source: string;
  alreadyConfigured: boolean;
}

export interface HarnessDiscoverySummary {
  harness: string;
  harnessType: HarnessType;
  displayName: string;
  enabled: boolean;
  count: number;
  sources: string[];
  error: string | null;
  authoritativeCatalog?: boolean;
}

export interface ModelDiscoveryResult {
  models: DiscoveredModel[];
  harnesses: HarnessDiscoverySummary[];
}

export interface DiscoverModelsOptions {
  harnessIds?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface ParsedDiscoveryModel {
  model: string;
  label: string;
  supportedEfforts: string[];
  defaultEffort: string | null;
  source: string;
}

interface HarnessDiscoveryResult {
  models: ParsedDiscoveryModel[];
  sources: string[];
  errors: string[];
  authoritativeCatalog?: boolean;
}

const DISCOVERY_COMMAND_TIMEOUT_MS = 5000;
const DISCOVERY_STDOUT_LIMIT_CHARS = 256 * 1024;
const DISCOVERY_STDERR_LIMIT_CHARS = 32 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strip line comments (`//`), block comments, and trailing commas outside
 * string literals so JSONC config files can be parsed with JSON.parse.
 */
export function stripJsonc(text: string): string {
  // Pass 1: remove comments (string-aware, preserving newlines/offsets).
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      withoutComments += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) withoutComments += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (
        i < text.length &&
        !(text[i] === "*" && text[i + 1] === "/")
      ) {
        if (text[i] === "\n") withoutComments += "\n";
        i += 1;
      }
      if (i < text.length) i += 1; // skip closing "*/"
      continue;
    }
    withoutComments += ch;
  }

  // Pass 2: drop trailing commas before `}` or `]` outside strings.
  let result = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i]!;
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j]!)) {
        j += 1;
      }
      const next = withoutComments[j];
      if (next === "}" || next === "]") continue;
    }
    result += ch;
  }
  return result;
}

function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === "string" &&
    (VALID_REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

/** Filter arbitrary values down to unique, valid reasoning effort names. */
export function filterReasoningEfforts(values: readonly unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!isReasoningEffort(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Normalize a candidate default effort so it is always valid and always
 * contained in supportedEfforts when any efforts are supported.
 */
export function normalizeDefaultEffort(
  candidate: unknown,
  supportedEfforts: readonly string[],
): string | null {
  const supported = filterReasoningEfforts(supportedEfforts);
  const validCandidate =
    typeof candidate === "string" && isReasoningEffort(candidate.trim())
      ? candidate.trim()
      : null;

  if (supported.length > 0) {
    if (validCandidate && supported.includes(validCandidate)) {
      return validCandidate;
    }
    const preferred = ["medium", "high", "low", "xhigh", "max", "ultra", "persistent"];
    for (const effort of preferred) {
      if (supported.includes(effort)) return effort;
    }
    return supported[0] ?? null;
  }

  return validCandidate;
}

/** Create a URL/ID-safe lowercase slug fragment. */
export function slugifyModelIdPart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function sourceFromOption(
  options: { source?: string } | string | undefined,
  fallback: string,
): string {
  if (typeof options === "string") return options.trim() || fallback;
  return options?.source?.trim() || fallback;
}

const SECRET_LIKE_TOKEN_RE =
  /^(?:sk-|pk-|rk-|ghp_|gho_|ghu_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|eyJ[A-Za-z0-9_-]{8,}\.|bearer\b)/i;
const SAFE_PROVIDER_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_MODEL_TOKEN_RE = /^[a-z0-9][a-z0-9._:@/-]{0,160}$/i;

function isSafeProviderToken(value: string): boolean {
  if (!SAFE_PROVIDER_TOKEN_RE.test(value)) return false;
  if (SECRET_LIKE_TOKEN_RE.test(value)) return false;
  return true;
}

function isSafeModelToken(value: string): boolean {
  if (!SAFE_MODEL_TOKEN_RE.test(value)) return false;
  if (value.includes("://") || value.includes("..")) return false;
  if (SECRET_LIKE_TOKEN_RE.test(value)) return false;
  return true;
}

function containsAnySecret(
  candidate: ParsedDiscoveryModel,
  secrets: readonly string[],
): boolean {
  if (secrets.length === 0) return false;
  const hay = `${candidate.model}\n${candidate.label}`;
  for (const secret of secrets) {
    if (secret.length >= 6 && hay.includes(secret)) return true;
  }
  return false;
}

function displayPath(filePath: string, home: string): string {
  const resolvedFile = path.resolve(filePath);
  const resolvedHome = path.resolve(home);
  const relative = path.relative(resolvedHome, resolvedFile);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return `~/${relative.split(path.sep).join("/")}`;
  }
  if (!relative) return "~";
  return path.basename(resolvedFile) || "config";
}

function expandHomePath(raw: string, home: string): string {
  const value = raw.trim();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function resolveDirectorySetting(
  raw: string | undefined,
  home: string,
  fallback: string,
): string {
  const value = raw?.trim();
  if (!value) return fallback;
  return path.resolve(expandHomePath(value, home));
}

function readTextFile(
  filePath: string,
): { text: string | null; exists: boolean; error: string | null } {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return { text: null, exists: false, error: null };
    }
  } catch {
    return { text: null, exists: false, error: null };
  }
  try {
    return { text: fs.readFileSync(filePath, "utf8"), exists: true, error: null };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : "read_error";
    return { text: null, exists: true, error: code };
  }
}

// ---------------------------------------------------------------------------
// Bounded, shell-free command capture for CLI model listing
// ---------------------------------------------------------------------------

interface CommandCapture {
  stdout: string;
  stderr: string;
  code: number | null;
  error: string | null;
  timedOut: boolean;
}

function runDiscoveryCommand(
  command: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number = DISCOVERY_COMMAND_TIMEOUT_MS,
): Promise<CommandCapture> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const finish = (result: CommandCapture): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
        // ignore stream teardown errors
      }
      resolve(result);
    };

    try {
      child = spawnProcess(command, {
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      finish({
        stdout: "",
        stderr: "",
        code: null,
        error: errorMessage(error),
        timedOut: false,
      });
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length >= DISCOVERY_STDOUT_LIMIT_CHARS) return;
      const remaining = DISCOVERY_STDOUT_LIMIT_CHARS - stdout.length;
      stdout += chunk.slice(0, remaining);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length >= DISCOVERY_STDERR_LIMIT_CHARS) return;
      const remaining = DISCOVERY_STDERR_LIMIT_CHARS - stderr.length;
      stderr += chunk.slice(0, remaining);
    });
    child.once("error", (error) => {
      finish({
        stdout,
        stderr,
        code: null,
        error: errorMessage(error),
        timedOut,
      });
    });
    child.once("close", (code) => {
      finish({
        stdout,
        stderr,
        code,
        error: null,
        timedOut,
      });
    });

    timer = setTimeout(() => {
      timedOut = true;
      if (child) terminateChild(child);
      finish({
        stdout,
        stderr,
        code: null,
        error: `Timed out after ${Math.round(timeoutMs / 1000)}s.`,
        timedOut: true,
      });
    }, timeoutMs);
    timer.unref?.();
  });
}

function spawnEnvFor(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  resolvedEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ...env,
    ...(resolvedEnv ?? {}),
    ...(harness.env ?? {}),
  };
}

function harnessCommand(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
): { command: string[]; resolvedEnv?: Record<string, string> } | null {
  try {
    const resolved = resolveHarnessCommand(harness, env);
    return { command: resolved.command, resolvedEnv: resolved.env };
  } catch {
    return null;
  }
}

const STUB_SHIM_CONTENT_RE =
  /github copilot cli was not found|run copilot in a terminal to install/i;

function pathLooksLikeStubShim(resolvedPath: string): boolean {
  const normalized = resolvedPath.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  return segments.some((segment) =>
    /(?:^|[-_.])copilot-shim(?:$|[-_.])/.test(segment),
  );
}

function fileLooksLikeStubShim(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return false;
    const text = fs.readFileSync(filePath, "utf8");
    return STUB_SHIM_CONTENT_RE.test(text);
  } catch {
    return false;
  }
}

type HarnessInstallState = "installed" | "stub" | "missing";

function harnessInstallState(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
): HarnessInstallState {
  let resolved: { command: string[]; resolvedPath: string };
  try {
    resolved = resolveHarnessCommand(harness, env);
  } catch {
    return "missing";
  }
  for (const entry of [resolved.resolvedPath, ...resolved.command]) {
    if (entry && pathLooksLikeStubShim(entry)) return "stub";
  }
  if (fileLooksLikeStubShim(resolved.resolvedPath)) return "stub";
  for (const entry of resolved.command) {
    if (
      entry !== resolved.resolvedPath &&
      fileLooksLikeStubShim(entry)
    ) {
      return "stub";
    }
  }
  return "installed";
}

function isHarnessInstalled(harness: HarnessConfig, env: NodeJS.ProcessEnv): boolean {
  return harnessInstallState(harness, env) === "installed";
}

// ---------------------------------------------------------------------------
// Pi CLI discovery
// ---------------------------------------------------------------------------

function parsePiModelEfforts(model: Record<string, unknown>): string[] {
  const map = model.thinkingLevelMap;
  if (isPlainObject(map)) {
    const keys = Object.keys(map).filter(
      (key) => map[key] !== null && map[key] !== false && map[key] !== undefined,
    );
    return filterReasoningEfforts(keys);
  }
  if (model.reasoning === true) {
    return ["low", "medium", "high"];
  }
  return [];
}

/**
 * Parse `<pi agent dir>/models.json`:
 * `providers.<providerName>.models[]`.
 */
export function parsePiModelsJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "models.json");
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isPlainObject(data) || !isPlainObject(data.providers)) return [];

  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const [providerName, providerValue] of Object.entries(data.providers)) {
    if (!isPlainObject(providerValue)) continue;
    const models = providerValue.models;
    if (!Array.isArray(models)) continue;
    for (const rawModel of models) {
      if (!isPlainObject(rawModel)) continue;
      const id =
        typeof rawModel.id === "string"
          ? rawModel.id.trim()
          : typeof rawModel.model === "string"
            ? rawModel.model.trim()
            : "";
      if (!id) continue;
      const slug = `${providerName.trim()}/${id}`;
      const key = slug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const name =
        typeof rawModel.name === "string" && rawModel.name.trim()
          ? rawModel.name.trim()
          : id;
      const supportedEfforts = parsePiModelEfforts(rawModel);
      const defaultCandidate =
        typeof rawModel.defaultThinkingLevel === "string"
          ? rawModel.defaultThinkingLevel
          : typeof rawModel.defaultReasoningEffort === "string"
            ? rawModel.defaultReasoningEffort
            : typeof rawModel.defaultEffort === "string"
              ? rawModel.defaultEffort
              : null;

      results.push({
        model: slug,
        label: `Pi · ${name}`,
        supportedEfforts,
        defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
        source,
      });
    }
  }
  return results;
}

const ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}

/**
 * Parse tabular output from `pi --list-models`:
 * `provider  model  context  max-out  thinking  images`.
 */
export const parsePiModels = parsePiModelsJson;

/**
 * Parse tabular output from `pi --list-models`:
 * `provider  model  context  max-out  thinking  images`.
 */
export function parsePiListModelsOutput(
  output: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "pi --list-models");
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  const lines = stripAnsi(output).replace(/\r\n?/g, "\n").split("\n");

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=_\s]+$/.test(line)) continue;
    if (/^provider\s+model\b/i.test(line)) continue;
    if (/^provider\b/i.test(line) && /\bmodel\b/i.test(line)) continue;

    let columns = line.split(/\t+|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (columns.length < 2) {
      columns = line.split(/\s+/).filter(Boolean);
    }
    if (columns.length < 2 || columns.length > 6) continue;
    const provider = columns[0] ?? "";
    const model = columns[1] ?? "";
    if (!provider || !model) continue;
    if (/^(provider|model)$/i.test(provider) || /^model$/i.test(model)) continue;
    if (!isSafeProviderToken(provider) || !isSafeModelToken(model)) continue;

    // When tabular metadata columns are present (pi --list-models 6-column table),
    // verify the thinking column looks like yes/no/- so stray prose/env output is ignored.
    const rawThinking = (columns[4] ?? "").trim().toLowerCase();
    if (rawThinking && !/^(yes|no|-|true|false)$/.test(rawThinking)) continue;

    const slug = `${provider}/${model}`;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const thinking = rawThinking;
    const supportedEfforts = thinking === "yes" || thinking === "true" ? ["low", "medium", "high"] : [];
    results.push({
      model: slug,
      label: `Pi · ${model}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(null, supportedEfforts),
      source,
    });
  }

  return results;
}

export const parsePiListModels = parsePiListModelsOutput;

/**
 * Extract ONLY top-level provider keys from `~/.pi/agent/auth.json`.
 * Credential values (tokens/keys) are never read, stored, or returned.
 */
export function parsePiAuthProviderNames(text: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isPlainObject(data)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(data)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (isPlainObject(value) && Object.keys(value).length === 0) continue;
    const provider = key.trim();
    if (!provider || !isSafeProviderToken(provider)) continue;
    const lower = provider.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    names.push(provider);
  }
  return names;
}

export interface PiSettingsSummary {
  defaultProvider: string | null;
  defaultModel: string | null;
  enabledModels: string[];
}

/**
 * Extract ONLY non-secret Pi settings fields: defaultProvider, defaultModel,
 * and enabledModels. Credential fields are never read or returned.
 */
export function parsePiSettingsJson(text: string): PiSettingsSummary {
  const empty: PiSettingsSummary = {
    defaultProvider: null,
    defaultModel: null,
    enabledModels: [],
  };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!isPlainObject(data)) return empty;
  const defaultProvider =
    typeof data.defaultProvider === "string" && data.defaultProvider.trim()
      ? data.defaultProvider.trim()
      : null;
  const defaultModel =
    typeof data.defaultModel === "string" && data.defaultModel.trim()
      ? data.defaultModel.trim()
      : null;
  const enabledModels: string[] = [];
  if (Array.isArray(data.enabledModels)) {
    const seen = new Set<string>();
    for (const item of data.enabledModels) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      enabledModels.push(trimmed);
    }
  }
  return { defaultProvider, defaultModel, enabledModels };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function stripPiEnabledThinkingSuffix(pattern: string): string {
  const match =
    /^(.+):(?:off|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i.exec(
      pattern,
    );
  return match?.[1] ?? pattern;
}

function piEnabledModelsMatch(
  model: string,
  enabledModels: readonly string[],
): boolean {
  const full = model.trim().toLowerCase();
  const slash = full.indexOf("/");
  const modelPart = slash >= 0 ? full.slice(slash + 1) : full;
  for (const entry of enabledModels) {
    const rawPattern = entry.trim().toLowerCase();
    if (!rawPattern) continue;
    // Exact/glob match first so real colon-tagged model IDs
    // (e.g. `ollama/qwen3:32b`) are preserved.
    if (rawPattern === full || rawPattern === modelPart) return true;
    if (rawPattern.includes("*")) {
      const rawRe = globToRegExp(rawPattern);
      if (rawRe.test(full) || rawRe.test(modelPart)) return true;
    }
    const pattern = stripPiEnabledThinkingSuffix(rawPattern);
    if (!pattern) continue;
    if (pattern === full || pattern === modelPart) return true;
    if (pattern.includes("*")) {
      const re = globToRegExp(pattern);
      if (re.test(full) || re.test(modelPart)) return true;
    }
  }
  return false;
}

async function discoverPi(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  let settings: PiSettingsSummary = {
    defaultProvider: null,
    defaultModel: null,
    enabledModels: [],
  };
  let authoritativeCatalog = false;

  const agentDir = resolveDirectorySetting(
    env.PI_CODING_AGENT_DIR,
    home,
    path.join(home, ".pi", "agent"),
  );
  const modelsPath = path.join(agentDir, "models.json");
  const modelsSource = displayPath(modelsPath, home);
  const file = readTextFile(modelsPath);
  if (file.exists && file.text !== null) {
    sources.push(modelsSource);
    let parsedOk = false;
    try {
      JSON.parse(file.text);
      parsedOk = true;
    } catch (error) {
      errors.push(`Failed to parse ${modelsSource}: ${errorMessage(error)}`);
    }
    if (parsedOk) {
      const candidates = parsePiModelsJson(file.text, { source: modelsSource });
      if (candidates.length > 0) authoritativeCatalog = true;
      for (const candidate of candidates) {
        const key = candidate.model.toLowerCase();
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
    }
  } else if (file.error) {
    errors.push(`Failed to read ${modelsSource}: ${file.error}`);
  }

  const settingsPath = path.join(agentDir, "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  if (settingsFile.exists && settingsFile.text !== null) {
    try {
      JSON.parse(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    settings = parsePiSettingsJson(settingsFile.text);
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }

  const resolved = harnessCommand(harness, env);
  if (resolved) {
    const capture = await runDiscoveryCommand(
      [...resolved.command, "--list-models"],
      spawnEnvFor(harness, env, resolved.resolvedEnv),
    );
    if (capture.error) {
      errors.push(`pi --list-models failed: ${capture.error}`);
    } else if (capture.code !== 0) {
      errors.push(`pi --list-models exited with code ${capture.code ?? "unknown"}.`);
    }
    if (capture.stdout.trim()) {
      const secrets = Object.values(harness.env ?? {}).filter(Boolean);
      let acceptedFromList = 0;
      for (const candidate of parsePiListModelsOutput(capture.stdout, {
        source: "pi --list-models",
      })) {
        if (containsAnySecret(candidate, secrets)) continue;
        acceptedFromList += 1;
        const key = candidate.model.toLowerCase();
        // models.json wins (richer label + thinkingLevelMap).
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
      if (acceptedFromList > 0) {
        sources.push("pi --list-models");
        authoritativeCatalog = true;
      }
    }
  }

  let models = [...modelsByKey.values()];
  if (settings.enabledModels.length > 0) {
    const allModels = models;
    models = allModels.filter((candidate) =>
      piEnabledModelsMatch(candidate.model, settings.enabledModels),
    );
    // enabledModels is a cycling/UI scope filter, not an exhaustive catalog:
    // if it narrowed the list, models omitted from enabledModels remain valid.
    if (models.length < allModels.length) authoritativeCatalog = false;
  }

  return { models, sources, errors, authoritativeCatalog };
}

// ---------------------------------------------------------------------------
// Codex CLI discovery
// ---------------------------------------------------------------------------

export interface CodexConfigTomlSummary {
  model: string | null;
  modelReasoningEffort: string | null;
  modelCatalogJson: string | null;
}

function parseTomlStringValue(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const quote = value[0];
  if (quote === '"') {
    let out = "";
    for (let i = 1; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === '"') return out;
      if (ch === "\\") {
        const next = value[i + 1];
        if (next === undefined) break;
        if (next === "n") out += "\n";
        else if (next === "t") out += "\t";
        else if (next === "r") out += "\r";
        else out += next;
        i += 1;
        continue;
      }
      out += ch;
    }
    return out.trim() || null;
  }
  if (quote === "'") {
    const end = value.indexOf("'", 1);
    if (end === -1) return value.slice(1).trim() || null;
    return value.slice(1, end).trim() || null;
  }
  const comment = value.indexOf("#");
  const scalar = (comment === -1 ? value : value.slice(0, comment)).trim();
  return scalar || null;
}

/**
 * Safely extract only non-secret Codex settings from config.toml text.
 * Never reads or returns api_key/provider token values.
 */
export function parseCodexConfigToml(text: string): CodexConfigTomlSummary {
  const summary: CodexConfigTomlSummary = {
    model: null,
    modelReasoningEffort: null,
    modelCatalogJson: null,
  };
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let inTable = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inTable = true;
      continue;
    }
    if (inTable) continue;
    const match = /^(model|model_reasoning_effort|model_catalog_json)\s*=\s*(.*)$/.exec(
      line,
    );
    if (!match) continue;
    const key = match[1];
    const value = parseTomlStringValue(match[2] ?? "");
    if (!value) continue;
    if (key === "model") summary.model = value;
    else if (key === "model_reasoning_effort") summary.modelReasoningEffort = value;
    else if (key === "model_catalog_json") summary.modelCatalogJson = value;
  }
  return summary;
}

/**
 * Parse a Codex model catalog JSON value (or raw JSON text).
 * Supports both `{ models: [...] }` and top-level arrays.
 */
export function parseCodexModelCatalog(
  input: unknown,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "codex models catalog");
  let data: unknown = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      return [];
    }
  }
  const entries = isPlainObject(data) && Array.isArray(data.models)
    ? data.models
    : Array.isArray(data)
      ? data
      : [];
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();

  for (const rawEntry of entries) {
    if (!isPlainObject(rawEntry)) continue;
    const visibility =
      typeof rawEntry.visibility === "string"
        ? rawEntry.visibility.trim().toLowerCase()
        : "";
    if (visibility === "hide" || visibility === "hidden") continue;

    const slug =
      typeof rawEntry.slug === "string" && rawEntry.slug.trim()
        ? rawEntry.slug.trim()
        : typeof rawEntry.id === "string" && rawEntry.id.trim()
          ? rawEntry.id.trim()
          : "";
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const displayName =
      typeof rawEntry.display_name === "string" && rawEntry.display_name.trim()
        ? rawEntry.display_name.trim()
        : typeof rawEntry.name === "string" && rawEntry.name.trim()
          ? rawEntry.name.trim()
          : slug;
    const defaultCandidate =
      typeof rawEntry.default_reasoning_level === "string"
        ? rawEntry.default_reasoning_level.trim()
        : typeof rawEntry.default_effort === "string"
          ? rawEntry.default_effort.trim()
          : null;

    const rawLevels = rawEntry.supported_reasoning_levels;
    const effortValues: unknown[] = [];
    if (Array.isArray(rawLevels)) {
      for (const level of rawLevels) {
        if (typeof level === "string") {
          effortValues.push(level);
        } else if (isPlainObject(level)) {
          effortValues.push(level.effort ?? level.level ?? level.name);
        }
      }
    }
    const supportedEfforts = filterReasoningEfforts(effortValues);

    results.push({
      model: slug,
      label: `Codex · ${displayName}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
      source,
    });
  }

  return results;
}

export const parseCodexModelsCatalog = parseCodexModelCatalog;

async function discoverCodex(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  void harness;
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();

  const codexHome = resolveDirectorySetting(
    env.CODEX_HOME,
    home,
    path.join(home, ".codex"),
  );
  const configPath = path.join(codexHome, "config.toml");
  const configSource = displayPath(configPath, home);
  let configSummary: CodexConfigTomlSummary = {
    model: null,
    modelReasoningEffort: null,
    modelCatalogJson: null,
  };
  const configFile = readTextFile(configPath);
  if (configFile.exists && configFile.text !== null) {
    sources.push(configSource);
    configSummary = parseCodexConfigToml(configFile.text);
  } else if (configFile.error) {
    errors.push(`Failed to read ${configSource}: ${configFile.error}`);
  }

  const catalogPaths: string[] = [];
  const addCatalogPath = (candidate: string | null): void => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (catalogPaths.some((existing) => path.resolve(existing) === resolved)) return;
    catalogPaths.push(resolved);
  };

  const explicitCatalogSetting = Boolean(configSummary.modelCatalogJson);
  if (explicitCatalogSetting) {
    const expanded = expandHomePath(configSummary.modelCatalogJson ?? "", home);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(codexHome, expanded);
    let isRegularFile = false;
    try {
      isRegularFile = fs.statSync(resolved).isFile();
    } catch {
      isRegularFile = false;
    }
    if (isRegularFile) {
      addCatalogPath(resolved);
    } else {
      errors.push(
        `Configured model_catalog_json not found: ${displayPath(resolved, home)}`,
      );
    }
  } else {
    addCatalogPath(path.join(codexHome, "models_cache.json"));
    addCatalogPath(path.join(codexHome, "models.json"));
  }

  const mergeCandidate = (candidate: ParsedDiscoveryModel): void => {
    const key = candidate.model.toLowerCase();
    const existing = modelsByKey.get(key);
    if (!existing) {
      modelsByKey.set(key, candidate);
      return;
    }
    const mergedEfforts = filterReasoningEfforts([
      ...existing.supportedEfforts,
      ...candidate.supportedEfforts,
    ]);
    existing.supportedEfforts = mergedEfforts;
    existing.defaultEffort = normalizeDefaultEffort(
      existing.defaultEffort ?? candidate.defaultEffort,
      mergedEfforts,
    );
    if (!existing.label || existing.label === `Codex · ${existing.model}`) {
      if (candidate.label) existing.label = candidate.label;
    }
  };

  let loadedCatalog = false;
  for (const catalogPath of catalogPaths) {
    const catalogSource = displayPath(catalogPath, home);
    const file = readTextFile(catalogPath);
    if (!file.exists || file.text === null) {
      if (file.error) {
        errors.push(`Failed to read ${catalogSource}: ${file.error}`);
      } else if (explicitCatalogSetting) {
        errors.push(`Configured model_catalog_json not found: ${catalogSource}`);
      }
      continue;
    }
    sources.push(catalogSource);
    let parsedOk = false;
    try {
      JSON.parse(file.text);
      parsedOk = true;
    } catch (error) {
      errors.push(`Failed to parse ${catalogSource}: ${errorMessage(error)}`);
    }
    if (!parsedOk) continue;
    const candidates = parseCodexModelCatalog(file.text, {
      source: catalogSource,
    });
    if (candidates.length > 0) loadedCatalog = true;
    for (const candidate of candidates) {
      mergeCandidate(candidate);
    }
  }

  const activeModel = configSummary.model?.trim() ?? "";
  if (activeModel && !modelsByKey.has(activeModel.toLowerCase())) {
    const supportedEfforts: string[] = [];
    const defaultEffort = normalizeDefaultEffort(
      configSummary.modelReasoningEffort,
      supportedEfforts,
    );
    modelsByKey.set(activeModel.toLowerCase(), {
      model: activeModel,
      label: `Codex · ${activeModel}`,
      supportedEfforts,
      defaultEffort,
      source: configFile.exists ? configSource : "codex config.toml",
    });
  }

  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: loadedCatalog,
  };
}

// ---------------------------------------------------------------------------
// DeepSeek Harness (dsh) patch YAML discovery (zero-dependency parser)
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number;
  content: string;
  raw: string;
}

function leadingIndent(raw: string): number {
  let count = 0;
  while (count < raw.length && (raw[count] === " " || raw[count] === "\t")) {
    count += 1;
  }
  return count;
}

function sanitizeYamlLines(text: string): YamlLine[] {
  const rawLines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const lines: YamlLine[] = [];
  let skipIndent: number | null = null;

  for (const raw of rawLines) {
    const indent = leadingIndent(raw);
    const trimmed = raw.trim();
    if (skipIndent !== null) {
      if (!trimmed || indent > skipIndent) continue;
      skipIndent = null;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.includes("!!js")) {
      // Never evaluate or descend into executable YAML tags.
      skipIndent = indent;
      continue;
    }
    lines.push({ indent, content: trimmed, raw });
  }
  return lines;
}

function stripYamlComment(value: string): string {
  let quote: string | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && value[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(value[i - 1] ?? ""))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

function parseYamlScalar(raw: string): string {
  const value = stripYamlComment(raw.trim()).trim();
  if (!value) return "";
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to manual unquote
    }
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function parseYamlKey(content: string): string {
  const colon = content.indexOf(":");
  if (colon === -1) return parseYamlScalar(content);
  return parseYamlScalar(content.slice(0, colon));
}

function extractItemBlocks(lines: YamlLine[], targetId: string): YamlLine[][] {
  const blocks: YamlLine[][] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const match = /^-\s+id:\s*(.+)$/.exec(line.content);
    if (!match) continue;
    if (parseYamlScalar(match[1] ?? "") !== targetId) continue;

    const itemIndent = line.indent;
    const prefixMatch = /^(\s*)-\s+/.exec(line.raw);
    const fieldIndent = prefixMatch ? prefixMatch[0].length : itemIndent + 2;
    const block: YamlLine[] = [
      {
        indent: fieldIndent,
        content: line.content.replace(/^-\s+/, ""),
        raw: line.raw,
      },
    ];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next || next.indent <= itemIndent) break;
      block.push(next);
    }
    blocks.push(block);
    i = j - 1;
  }
  return blocks;
}

function childrenAfter(
  lines: YamlLine[],
  index: number,
  parentIndent: number,
): YamlLine[] {
  const result: YamlLine[] = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.indent <= parentIndent) break;
    result.push(line);
  }
  return result;
}

function minIndent(lines: YamlLine[]): number {
  let min = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.indent < min) min = line.indent;
  }
  return min;
}

function findDirectField(
  lines: YamlLine[],
  fieldName: string,
): { index: number; line: YamlLine; value: string } | null {
  if (lines.length === 0) return null;
  const baseIndent = minIndent(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.indent !== baseIndent) continue;
    if (line.content.startsWith("- ")) continue;
    const match = new RegExp(`^${fieldName}\\s*:(.*)$`).exec(line.content);
    if (!match) continue;
    return { index: i, line, value: parseYamlScalar(match[1] ?? "") };
  }
  return null;
}

function findAnyField(
  lines: YamlLine[],
  fieldName: string,
): { index: number; line: YamlLine; value: string } | null {
  let best: { index: number; line: YamlLine; value: string } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.content.startsWith("- ")) continue;
    const match = new RegExp(`^${fieldName}\\s*:(.*)$`).exec(line.content);
    if (!match) continue;
    const candidate = { index: i, line, value: parseYamlScalar(match[1] ?? "") };
    if (!best || candidate.line.indent < best.line.indent) best = candidate;
  }
  return best;
}

function splitYamlSequenceItems(lines: YamlLine[]): YamlLine[][] {
  if (lines.length === 0) return [];
  let listIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.content === "-" || line.content.startsWith("- ")) {
      if (line.indent < listIndent) listIndent = line.indent;
    }
  }
  if (!Number.isFinite(listIndent)) return [];

  const items: YamlLine[][] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i += 1;
      continue;
    }
    if (line.indent < listIndent) break;
    if (line.indent !== listIndent || !(line.content === "-" || line.content.startsWith("- "))) {
      i += 1;
      continue;
    }

    const item: YamlLine[] = [];
    const afterDash = line.content.replace(/^-\s*/, "");
    if (afterDash) {
      const prefixMatch = /^(\s*)-\s+/.exec(line.raw);
      const fieldIndent = prefixMatch ? prefixMatch[0].length : listIndent + 2;
      item.push({ indent: fieldIndent, content: afterDash, raw: line.raw });
    }
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next) break;
      if (next.indent < listIndent) break;
      if (
        next.indent === listIndent &&
        (next.content === "-" || next.content.startsWith("- "))
      ) {
        break;
      }
      item.push(next);
    }
    if (item.length > 0) items.push(item);
    i = j;
  }
  return items;
}

function parseEffortKeysAfter(
  itemLines: YamlLine[],
  effortLineIndex: number,
  effortLine: YamlLine,
): string[] {
  const inline = stripYamlComment(
    effortLine.content.slice(effortLine.content.indexOf(":") + 1),
  ).trim();
  if (inline) {
    if (inline.startsWith("{")) {
      const end = inline.lastIndexOf("}");
      const inner = end > 0 ? inline.slice(1, end) : inline.slice(1);
      const keys: string[] = [];
      let depth = 0;
      let current = "";
      const parts: string[] = [];
      for (const ch of inner) {
        if (ch === "{" || ch === "[") depth += 1;
        else if (ch === "}" || ch === "]") depth -= 1;
        if (ch === "," && depth === 0) {
          parts.push(current);
          current = "";
        } else {
          current += ch;
        }
      }
      if (current.trim()) parts.push(current);
      for (const part of parts) {
        const colon = part.indexOf(":");
        const rawKey = colon === -1 ? part : part.slice(0, colon);
        const key = parseYamlScalar(rawKey);
        if (key) keys.push(key);
      }
      return keys;
    }
    if (inline.startsWith("[")) {
      const end = inline.lastIndexOf("]");
      const inner = end > 0 ? inline.slice(1, end) : inline.slice(1);
      return inner
        .split(",")
        .map((part) => parseYamlScalar(part))
        .filter((part) => part.length > 0);
    }
    // A plain scalar value is not a keyed effort set.
    return [];
  }

  const descendants: YamlLine[] = [];
  for (let i = effortLineIndex + 1; i < itemLines.length; i += 1) {
    const line = itemLines[i];
    if (!line) break;
    if (line.indent <= effortLine.indent) break;
    descendants.push(line);
  }
  if (descendants.length === 0) return [];
  const childIndent = minIndent(descendants);
  const keys: string[] = [];
  for (const line of descendants) {
    if (line.indent !== childIndent) continue;
    if (line.content.startsWith("- ")) {
      const key = parseYamlScalar(line.content.replace(/^-\s+/, ""));
      if (key) keys.push(key);
      continue;
    }
    const key = parseYamlKey(line.content);
    if (key) keys.push(key);
  }
  return keys;
}

function parseDshModelItem(itemLines: YamlLine[]): {
  id: string;
  name: string;
  efforts: string[];
} | null {
  if (itemLines.length === 0) return null;
  const fieldIndent = minIndent(itemLines);
  let id = "";
  let name = "";
  let effortLine: { index: number; line: YamlLine } | null = null;

  for (let i = 0; i < itemLines.length; i += 1) {
    const line = itemLines[i];
    if (!line || line.indent !== fieldIndent) continue;
    if (!id) {
      const idMatch = /^(?:id|model)\s*:(.*)$/.exec(line.content);
      if (idMatch) {
        id = parseYamlScalar(idMatch[1] ?? "");
        continue;
      }
    }
    if (!name) {
      const nameMatch = /^(?:name|displayName)\s*:(.*)$/.exec(line.content);
      if (nameMatch) {
        name = parseYamlScalar(nameMatch[1] ?? "");
        continue;
      }
    }
    const effortMatch = /^reasoningEfforts\s*:(.*)$/.exec(line.content);
    if (effortMatch && !effortLine) {
      effortLine = { index: i, line };
    }
  }
  if (!id) return null;
  const rawEfforts = effortLine
    ? parseEffortKeysAfter(itemLines, effortLine.index, effortLine.line)
    : [];
  return {
    id,
    name,
    efforts: filterReasoningEfforts(rawEfforts),
  };
}

function parseDshModelsInSequence(
  lines: YamlLine[],
): Array<{ id: string; name: string; efforts: string[] }> {
  const models: Array<{ id: string; name: string; efforts: string[] }> = [];
  for (const item of splitYamlSequenceItems(lines)) {
    const parsed = parseDshModelItem(item);
    if (parsed) models.push(parsed);
  }
  return models;
}

function parseDshModelsFromProviderLines(
  providerLines: YamlLine[],
): Array<{ id: string; name: string; efforts: string[] }> {
  let modelsLineIndex = -1;
  for (let i = 0; i < providerLines.length; i += 1) {
    const line = providerLines[i];
    if (!line || line.content.startsWith("- ")) continue;
    if (/^models\s*:/.test(line.content)) {
      modelsLineIndex = i;
      break;
    }
  }
  if (modelsLineIndex === -1) return [];
  const modelsLine = providerLines[modelsLineIndex];
  if (!modelsLine) return [];
  const inline = stripYamlComment(
    modelsLine.content.slice(modelsLine.content.indexOf(":") + 1),
  ).trim();
  if (inline && !inline.startsWith("[")) return [];
  const region = childrenAfter(providerLines, modelsLineIndex, modelsLine.indent);
  return parseDshModelsInSequence(region);
}

function parseDshProviderBlocks(block: YamlLine[]): ParsedDshModelCandidate[] {
  const configField = findDirectField(block, "config");
  if (!configField) return [];
  const configChildren = childrenAfter(block, configField.index, configField.line.indent);
  if (configChildren.length === 0) return [];
  const configChildIndent = minIndent(configChildren);
  let providersIndex = -1;
  for (let i = 0; i < configChildren.length; i += 1) {
    const line = configChildren[i];
    if (!line || line.indent !== configChildIndent) continue;
    if (/^providers\s*:/.test(line.content)) {
      providersIndex = i;
      break;
    }
  }
  if (providersIndex === -1) return [];
  const providersLine = configChildren[providersIndex];
  if (!providersLine) return [];
  const providerRegion = childrenAfter(
    configChildren,
    providersIndex,
    providersLine.indent,
  );
  if (providerRegion.length === 0) return [];

  const rawModels: Array<{
    providerId: string;
    models: Array<{ id: string; name: string; efforts: string[] }>;
  }> = [];

  const firstLine = providerRegion[0];
  if (firstLine && (firstLine.content === "-" || firstLine.content.startsWith("- "))) {
    // providers as a YAML sequence of `- id: <providerId>` items.
    for (const item of splitYamlSequenceItems(providerRegion)) {
      const idField = findAnyField(item, "id");
      const providerId = idField?.value.trim() ?? "";
      if (!providerId) continue;
      rawModels.push({
        providerId,
        models: parseDshModelsFromProviderLines(item),
      });
    }
  } else {
    // providers as a mapping `<providerId>: { ... }`.
    const keyIndent = minIndent(providerRegion);
    for (let i = 0; i < providerRegion.length; i += 1) {
      const line = providerRegion[i];
      if (!line || line.indent !== keyIndent) continue;
      if (line.content.startsWith("- ")) continue;
      const providerId = parseYamlKey(line.content);
      if (!providerId) continue;
      const providerLines: YamlLine[] = [];
      for (let j = i + 1; j < providerRegion.length; j += 1) {
        const next = providerRegion[j];
        if (!next || next.indent <= keyIndent) break;
        providerLines.push(next);
      }
      rawModels.push({
        providerId,
        models: parseDshModelsFromProviderLines(providerLines),
      });
    }
  }

  const candidates: ParsedDshModelCandidate[] = [];
  for (const provider of rawModels) {
    for (const model of provider.models) {
      const supportedEfforts = filterReasoningEfforts(model.efforts);
      candidates.push({
        model: `${provider.providerId}/${model.id}`,
        label: `DSH · ${model.name || model.id}`,
        supportedEfforts,
        defaultEffort: normalizeDefaultEffort(null, supportedEfforts),
        source: "",
        reasoningEffort: null,
      });
    }
  }
  return candidates;
}

interface ParsedDshModelCandidate extends ParsedDiscoveryModel {
  reasoningEffort: string | null;
}

function parseDshAgentDefaultBlock(
  block: YamlLine[],
): { provider: string; model: string; reasoningEffort: string } | null {
  const configField = findDirectField(block, "config");
  if (!configField) return null;
  const configChildren = childrenAfter(block, configField.index, configField.line.indent);
  const provider = findDirectField(configChildren, "provider")?.value.trim() ?? "";
  const model = findDirectField(configChildren, "model")?.value.trim() ?? "";
  if (!provider || !model) return null;
  const reasoningEffort =
    findDirectField(configChildren, "reasoningEffort")?.value.trim() ?? "";
  return { provider, model, reasoningEffort };
}

/**
 * Parse a dsh profile `cordis.patch.yml`:
 * - `llm-pi-ai` providers/models (supports mapping and sequence providers)
 * - `agent-default-model`
 * Executable `!!js` YAML tags are ignored without evaluation.
 */
export function parseDshPatchYaml(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "cordis.patch.yml");
  const lines = sanitizeYamlLines(text);
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();

  for (const block of extractItemBlocks(lines, "llm-pi-ai")) {
    for (const candidate of parseDshProviderBlocks(block)) {
      candidate.source = source;
      const key = candidate.model.toLowerCase();
      if (!modelsByKey.has(key)) {
        modelsByKey.set(key, {
          model: candidate.model,
          label: candidate.label,
          supportedEfforts: candidate.supportedEfforts,
          defaultEffort: candidate.defaultEffort,
          source,
        });
      }
    }
  }

  for (const block of extractItemBlocks(lines, "agent-default-model")) {
    const fallback = parseDshAgentDefaultBlock(block);
    if (!fallback) continue;
    const slug = `${fallback.provider}/${fallback.model}`;
    const key = slug.toLowerCase();
    const validEffort = isReasoningEffort(fallback.reasoningEffort)
      ? fallback.reasoningEffort
      : null;

    const existing = modelsByKey.get(key);
    if (existing) {
      if (validEffort) {
        existing.defaultEffort = normalizeDefaultEffort(
          validEffort,
          existing.supportedEfforts,
        );
      }
      continue;
    }

    const supportedEfforts: string[] = [];
    modelsByKey.set(key, {
      model: slug,
      label: `DSH · ${fallback.model}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(validEffort, supportedEfforts),
      source,
    });
  }

  return [...modelsByKey.values()];
}

export const parseDshPatch = parseDshPatchYaml;

function mergeParsedModels(target: Map<string, ParsedDiscoveryModel>, incoming: ParsedDiscoveryModel[]): void {
  for (const candidate of incoming) {
    const key = candidate.model.toLowerCase();
    const existing = target.get(key);
    if (!existing) {
      target.set(key, candidate);
      continue;
    }
    const mergedEfforts = filterReasoningEfforts([
      ...existing.supportedEfforts,
      ...candidate.supportedEfforts,
    ]);
    existing.supportedEfforts = mergedEfforts;
    existing.defaultEffort = normalizeDefaultEffort(
      existing.defaultEffort ?? candidate.defaultEffort,
      mergedEfforts,
    );
  }
}

async function discoverDsh(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  let authoritativeCatalog = false;

  const dshHome = resolveDirectorySetting(
    env.DSH_HOME,
    home,
    path.join(home, ".dsh"),
  );
  const inheritDesktop =
    harness.inheritDesktopProviders === true ||
    env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS === "1" ||
    env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS?.toLowerCase() === "true";
  const patchFiles = [
    ...(inheritDesktop
      ? [path.join(dshHome, "profiles", "desktop", "cordis.patch.yml")]
      : []),
    path.join(dshHome, "profiles", "headless", "cordis.patch.yml"),
  ];

  for (const patchFile of patchFiles) {
    const source = displayPath(patchFile, home);
    const file = readTextFile(patchFile);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    sources.push(source);
    authoritativeCatalog = true;
    mergeParsedModels(
      modelsByKey,
      parseDshPatchYaml(file.text, { source }),
    );
  }

  if (modelsByKey.size === 0) {
    modelsByKey.set("deepseek-official/deepseek-chat", {
      model: "deepseek-official/deepseek-chat",
      label: "DSH · DeepSeek Chat",
      supportedEfforts: ["low", "high", "max"],
      defaultEffort: "high",
      source: "dsh default",
    });
    sources.push("dsh default");
    authoritativeCatalog = false;
  }

  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog,
  };
}

// ---------------------------------------------------------------------------
// Claude Code discovery
// ---------------------------------------------------------------------------

const CLAUDE_STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_ALIASES = ["opus", "sonnet", "haiku"] as const;
const CLAUDE_ALIAS_LABELS: Readonly<Record<string, string>> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

function claudeLabel(model: string): string {
  const friendly = CLAUDE_ALIAS_LABELS[model.toLowerCase()];
  return `Claude · ${friendly ?? model}`;
}

function claudeCandidate(
  model: string,
  source: string,
  defaultCandidate: unknown = "medium",
  labelOverride?: string,
): ParsedDiscoveryModel {
  const supportedEfforts = [...CLAUDE_STANDARD_EFFORTS];
  return {
    model,
    label: labelOverride ?? claudeLabel(model),
    supportedEfforts,
    defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
    source,
  };
}

interface ClaudeSettingsDetail {
  models: ParsedDiscoveryModel[];
  hasExplicitAvailableModels: boolean;
  hasModelPickerOptions: boolean;
}

function parseClaudeSettingsDetail(
  text: string,
  source: string,
): ClaudeSettingsDetail {
  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch {
    return {
      models: [],
      hasExplicitAvailableModels: false,
      hasModelPickerOptions: false,
    };
  }
  if (!isPlainObject(data)) {
    return {
      models: [],
      hasExplicitAvailableModels: false,
      hasModelPickerOptions: false,
    };
  }

  const entries: Array<{ model: string; label?: string }> = [];
  const seen = new Set<string>();
  const addEntry = (value: unknown, label?: string): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ model: trimmed, label });
  };

  const modelPicker = isPlainObject(data.modelPicker) ? data.modelPicker : null;
  const rawPickerOptions =
    modelPicker && Array.isArray(modelPicker.options)
      ? modelPicker.options
      : null;
  const replaceBuiltInOptions = modelPicker?.replaceBuiltInOptions === true;
  const pickerEntries: Array<{ model: string; label?: string }> = [];
  const pickerSeen = new Set<string>();
  if (rawPickerOptions) {
    for (const option of rawPickerOptions) {
      if (!isPlainObject(option)) continue;
      if (typeof option.model !== "string") continue;
      const model = option.model.trim();
      if (!model) continue;
      const key = model.toLowerCase();
      if (pickerSeen.has(key)) continue;
      pickerSeen.add(key);
      const label =
        typeof option.label === "string" && option.label.trim()
          ? option.label.trim()
          : undefined;
      pickerEntries.push({ model, label });
    }
  }
  const hasValidPickerOptions = pickerEntries.length > 0;
  const hasModelPickerOptions = hasValidPickerOptions;
  for (const entry of pickerEntries) addEntry(entry.model, entry.label);

  const availableModels = Array.isArray(data.availableModels)
    ? data.availableModels
    : null;
  const hasExplicitAvailableModels =
    availableModels !== null && availableModels.length > 0;

  const explicitAliasExempt = new Set<string>();
  if (replaceBuiltInOptions && hasValidPickerOptions) {
    for (const entry of pickerEntries) {
      explicitAliasExempt.add(entry.model.toLowerCase());
    }
    if (availableModels) {
      for (const item of availableModels) {
        if (typeof item === "string" && item.trim()) {
          explicitAliasExempt.add(item.trim().toLowerCase());
        }
      }
    }
  }
  const skipBareModel = (value: unknown): boolean => {
    if (!replaceBuiltInOptions || !hasValidPickerOptions) return false;
    if (typeof value !== "string") return false;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return false;
    return (
      (CLAUDE_ALIASES as readonly string[]).includes(trimmed) &&
      !explicitAliasExempt.has(trimmed)
    );
  };

  if (!skipBareModel(data.model)) addEntry(data.model);
  if (availableModels) {
    for (const item of availableModels) addEntry(item);
  }
  if (isPlainObject(data.env)) {
    // Explicitly read only non-secret model env fields; never touch API keys/tokens.
    addEntry(data.env.ANTHROPIC_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_OPUS_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_HAIKU_MODEL);
  }

  const modelSettings = isPlainObject(data.modelSettings)
    ? data.modelSettings
    : null;
  const effortForModel = (slug: string): unknown => {
    if (!modelSettings) return undefined;
    let entry: unknown = modelSettings[slug];
    if (entry === undefined) {
      const target = slug.toLowerCase();
      for (const [key, value] of Object.entries(modelSettings)) {
        if (key.toLowerCase() === target) {
          entry = value;
          break;
        }
      }
    }
    if (!isPlainObject(entry)) return undefined;
    const effort = entry.effortLevel;
    return typeof effort === "string" && effort.trim()
      ? effort.trim()
      : undefined;
  };

  const results: ParsedDiscoveryModel[] = [];
  for (const entry of entries) {
    let labelOverride: string | undefined;
    if (entry.label) {
      const cleaned = entry.label.replace(/^Claude\s+/i, "").trim();
      if (cleaned) labelOverride = `Claude · ${cleaned}`;
    }
    results.push(
      claudeCandidate(
        entry.model,
        source,
        effortForModel(entry.model),
        labelOverride,
      ),
    );
  }
  return { models: results, hasExplicitAvailableModels, hasModelPickerOptions };
}

/**
 * Parse `~/.claude/settings.json`. Reads ONLY `model`, `availableModels`,
 * `modelPicker.options`, `modelSettings.*.effortLevel`, and the model env
 * fields `env.ANTHROPIC_MODEL` / `env.ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`
 * (no other fields are inspected or returned).
 */
export function parseClaudeSettingsJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.claude/settings.json");
  return parseClaudeSettingsDetail(text, source).models;
}

export const parseClaudeSettings = parseClaudeSettingsJson;

export function claudeAliasModels(
  source: string = "claude aliases",
): ParsedDiscoveryModel[] {
  return CLAUDE_ALIASES.map((alias) => claudeCandidate(alias, source));
}

async function discoverClaude(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  let hasExplicitAvailableModels = false;
  let hasModelPickerOptions = false;

  const claudeHome = resolveDirectorySetting(
    env.CLAUDE_CONFIG_DIR,
    home,
    path.join(home, ".claude"),
  );
  const settingsPath = path.join(claudeHome, "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  const settingsExists = settingsFile.exists;
  if (settingsFile.exists && settingsFile.text !== null) {
    sources.push(settingsSource);
    try {
      parseJsonc(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    const detail = parseClaudeSettingsDetail(settingsFile.text, settingsSource);
    hasExplicitAvailableModels = detail.hasExplicitAvailableModels;
    hasModelPickerOptions = detail.hasModelPickerOptions;
    mergeParsedModels(modelsByKey, detail.models);
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }

  if (
    modelsByKey.size === 0 &&
    !hasModelPickerOptions &&
    (settingsExists || isHarnessInstalled(harness, env))
  ) {
    const aliasSource = "claude aliases";
    const aliases = claudeAliasModels(aliasSource);
    for (const alias of aliases) {
      if (!modelsByKey.has(alias.model.toLowerCase())) {
        modelsByKey.set(alias.model.toLowerCase(), alias);
      }
    }
    if (aliases.length > 0) sources.push(aliasSource);
  }

  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: hasExplicitAvailableModels || hasModelPickerOptions,
  };
}

// ---------------------------------------------------------------------------
// Gemini CLI discovery
// ---------------------------------------------------------------------------

const GEMINI_STANDARD_EFFORTS = ["low", "medium", "high"];
const GEMINI_PRESETS: ReadonlyArray<{
  model: string;
  label: string;
  defaultEffort: string;
}> = [
  { model: "gemini-2.5-pro", label: "Gemini · Pro", defaultEffort: "high" },
  { model: "gemini-2.5-flash", label: "Gemini · Flash", defaultEffort: "medium" },
];

function geminiLabel(model: string): string {
  const preset = GEMINI_PRESETS.find((entry) => entry.model === model);
  return preset ? preset.label : `Gemini · ${model}`;
}

function geminiCandidate(
  model: string,
  source: string,
  defaultCandidate: unknown = "high",
): ParsedDiscoveryModel {
  const supportedEfforts = [...GEMINI_STANDARD_EFFORTS];
  return {
    model,
    label: geminiLabel(model),
    supportedEfforts,
    defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
    source,
  };
}

/**
 * Parse `~/.gemini/settings.json` for `model` (string or `{ name: string }`).
 */
export function parseGeminiSettingsJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.gemini/settings.json");
  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  if (!isPlainObject(data)) return [];

  let modelName = "";
  if (typeof data.model === "string" && data.model.trim()) {
    modelName = data.model.trim();
  } else if (isPlainObject(data.model)) {
    const nested =
      typeof data.model.name === "string"
        ? data.model.name
        : typeof data.model.model === "string"
          ? data.model.model
          : "";
    modelName = nested.trim();
  }
  if (!modelName) return [];
  return [geminiCandidate(modelName, source)];
}

export const parseGeminiSettings = parseGeminiSettingsJson;

export function geminiPresetModels(
  source: string = "gemini presets",
): ParsedDiscoveryModel[] {
  return GEMINI_PRESETS.map((preset) =>
    geminiCandidate(preset.model, source, preset.defaultEffort),
  );
}

async function discoverGemini(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();

  const settingsPath = path.join(home, ".gemini", "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  const settingsExists = settingsFile.exists;
  if (settingsFile.exists && settingsFile.text !== null) {
    sources.push(settingsSource);
    try {
      parseJsonc(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    mergeParsedModels(
      modelsByKey,
      parseGeminiSettingsJson(settingsFile.text, { source: settingsSource }),
    );
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }

  if (
    modelsByKey.size === 0 &&
    (settingsExists || isHarnessInstalled(harness, env))
  ) {
    const presetSource = "gemini presets";
    const presets = geminiPresetModels(presetSource);
    for (const preset of presets) {
      if (!modelsByKey.has(preset.model.toLowerCase())) {
        modelsByKey.set(preset.model.toLowerCase(), preset);
      }
    }
    if (presets.length > 0) sources.push(presetSource);
  }

  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: false,
  };
}

// ---------------------------------------------------------------------------
// OpenCode discovery
// ---------------------------------------------------------------------------

const OPENCODE_STANDARD_EFFORTS: string[] = [];

function opencodeCandidate(model: string, source: string): ParsedDiscoveryModel {
  return {
    model,
    label: `OpenCode · ${model}`,
    supportedEfforts: [...OPENCODE_STANDARD_EFFORTS],
    defaultEffort: null,
    source,
  };
}

/**
 * Parse an opencode.json config for `model`, `small_model`, and
 * `provider.<id>.models` keys.
 */
export function parseOpenCodeConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.config/opencode/opencode.json");
  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  if (!isPlainObject(data)) return [];

  const slugs: string[] = [];
  const addSlug = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed) slugs.push(trimmed);
  };
  addSlug(data.model);
  addSlug(data.small_model);

  if (isPlainObject(data.provider)) {
    for (const [providerId, providerValue] of Object.entries(data.provider)) {
      if (!isPlainObject(providerValue)) continue;
      const provider = providerId.trim();
      if (!provider) continue;
      const models = providerValue.models;
      if (isPlainObject(models)) {
        for (const modelKey of Object.keys(models)) {
          const id = modelKey.trim();
          if (id) slugs.push(`${provider}/${id}`);
        }
      } else if (Array.isArray(models)) {
        for (const item of models) {
          if (typeof item === "string" && item.trim()) {
            slugs.push(`${provider}/${item.trim()}`);
          } else if (isPlainObject(item)) {
            const id =
              typeof item.id === "string"
                ? item.id.trim()
                : typeof item.name === "string"
                  ? item.name.trim()
                  : "";
            if (id) slugs.push(`${provider}/${id}`);
          }
        }
      }
    }
  }

  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const slug of slugs) {
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(opencodeCandidate(slug, source));
  }
  return results;
}

export const parseOpenCodeConfig = parseOpenCodeConfigJson;

/** Parse non-empty `provider/model` lines from `opencode models`. */
export function parseOpenCodeModelsOutput(
  output: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "opencode models");
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stripAnsi(output).replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/\s/.test(line)) continue;
    if (line.startsWith("#") || line.startsWith("-")) continue;
    if (line.includes("://") || line.includes("=")) continue;
    const slash = line.indexOf("/");
    if (slash <= 0 || slash >= line.length - 1) continue;
    const provider = line.slice(0, slash);
    const model = line.slice(slash + 1);
    if (!isSafeProviderToken(provider) || !isSafeModelToken(model)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(opencodeCandidate(line, source));
  }
  return results;
}

export const parseOpenCodeModels = parseOpenCodeModelsOutput;

async function discoverOpencode(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  let authoritativeCatalog = false;

  const configPaths: string[] = [path.join(home, ".config", "opencode", "opencode.json")];
  if (process.platform === "win32" && env.APPDATA?.trim()) {
    const appDataConfig = path.join(env.APPDATA.trim(), "opencode", "opencode.json");
    if (!configPaths.some((existing) => path.resolve(existing) === path.resolve(appDataConfig))) {
      configPaths.push(appDataConfig);
    }
  }

  for (const configPath of configPaths) {
    const source = displayPath(configPath, home);
    const file = readTextFile(configPath);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    sources.push(source);
    try {
      parseJsonc(file.text);
    } catch (error) {
      errors.push(`Failed to parse ${source}: ${errorMessage(error)}`);
    }
    mergeParsedModels(
      modelsByKey,
      parseOpenCodeConfigJson(file.text, { source }),
    );
    if (modelsByKey.size > 0) authoritativeCatalog = true;
  }

  const resolved = harnessCommand(harness, env);
  if (resolved) {
    const capture = await runDiscoveryCommand(
      [...resolved.command, "models"],
      spawnEnvFor(harness, env, resolved.resolvedEnv),
    );
    if (capture.error) {
      errors.push(`opencode models failed: ${capture.error}`);
    } else if (capture.code !== 0) {
      errors.push(`opencode models exited with code ${capture.code ?? "unknown"}.`);
    }
    if (capture.stdout.trim()) {
      const secrets = Object.values(harness.env ?? {}).filter(Boolean);
      sources.push("opencode models");
      for (const candidate of parseOpenCodeModelsOutput(capture.stdout, {
        source: "opencode models",
      })) {
        if (containsAnySecret(candidate, secrets)) continue;
        authoritativeCatalog = true;
        const key = candidate.model.toLowerCase();
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
    }
  }

  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog,
  };
}

// ---------------------------------------------------------------------------
// New native CLI discovery (safe model-only local config parsers)
// ---------------------------------------------------------------------------

const JSON_MODEL_KEYS = [
  "model",
  "defaultModel",
  "default_model",
  "modelName",
  "model_name",
  "modelId",
  "model_id",
  "selectedModel",
  "selected_model",
  "GOOSE_MODEL",
  "amp.model",
  "amp.mode",
  "amp.defaultMode",
] as const;

const JSON_MODEL_ARRAY_KEYS = [
  "models",
  "availableModels",
  "available_models",
  "customModels",
  "custom_models",
] as const;

function modelNameFromValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!isPlainObject(value)) return "";
  for (const key of ["id", "model", "modelId", "model_id", "slug", "name"]) {
    const inner = value[key];
    if (typeof inner === "string" && inner.trim()) return inner.trim();
  }
  return "";
}

/**
 * Extract ONLY explicit non-secret model identifiers from a JSON config.
 * API keys, tokens, auth blocks, and arbitrary env fields are never read.
 */
function collectJsonModelNames(data: unknown): string[] {
  if (!isPlainObject(data)) return [];
  const names: string[] = [];
  const add = (value: unknown): void => {
    const name = modelNameFromValue(value);
    if (name) names.push(name);
  };
  for (const key of JSON_MODEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) add(data[key]);
  }
  for (const key of JSON_MODEL_ARRAY_KEYS) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) add(entry);
  }
  if (isPlainObject(data.llm)) {
    for (const key of ["model", "defaultModel", "modelName"]) {
      if (Object.prototype.hasOwnProperty.call(data.llm, key)) {
        add(data.llm[key]);
      }
    }
  }
  return names;
}

function simpleModelCandidate(
  harnessLabel: string,
  model: string,
  source: string,
  supportedEfforts: readonly string[] = [],
  defaultEffort: unknown = null,
): ParsedDiscoveryModel {
  const efforts = filterReasoningEfforts(supportedEfforts);
  return {
    model,
    label: `${harnessLabel} · ${model}`,
    supportedEfforts: efforts,
    defaultEffort: normalizeDefaultEffort(defaultEffort, efforts),
    source,
  };
}

function presetCandidate(
  label: string,
  model: string,
  source: string,
  supportedEfforts: readonly string[] = [],
  defaultEffort: unknown = null,
): ParsedDiscoveryModel {
  const efforts = filterReasoningEfforts(supportedEfforts);
  return {
    model,
    label,
    supportedEfforts: efforts,
    defaultEffort: normalizeDefaultEffort(defaultEffort, efforts),
    source,
  };
}

function modelsFromJsonText(
  text: string,
  source: string,
  harnessLabel: string,
  supportedEfforts: readonly string[] = [],
  defaultEffort: unknown = null,
): ParsedDiscoveryModel[] {
  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  const names = collectJsonModelNames(data);
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(
      simpleModelCandidate(
        harnessLabel,
        name,
        source,
        supportedEfforts,
        defaultEffort,
      ),
    );
  }
  return results;
}

interface LocalConfigSpec {
  filePath: string;
  parse: (text: string, source: string) => ParsedDiscoveryModel[];
}

function jsonConfigHasModelCatalogList(text: string): boolean {
  let data: unknown;
  try {
    data = parseJsonc(text);
  } catch {
    return false;
  }
  if (!isPlainObject(data)) return false;
  for (const key of JSON_MODEL_ARRAY_KEYS) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (modelNameFromValue(entry)) return true;
    }
  }
  return false;
}

function readLocalConfigModels(
  specs: readonly LocalConfigSpec[],
  home: string,
  sources: string[],
  errors: string[],
  modelsByKey: Map<string, ParsedDiscoveryModel>,
): { found: boolean; parsedCount: number; hasCatalogList: boolean } {
  let foundAny = false;
  let parsedCount = 0;
  let hasCatalogList = false;
  for (const spec of specs) {
    const source = displayPath(spec.filePath, home);
    const file = readTextFile(spec.filePath);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    foundAny = true;
    sources.push(source);
    try {
      parseJsonc(file.text);
    } catch (error) {
      // Parsers may accept non-JSON formats (e.g. TOML/YAML); only report
      // JSON parse errors for JSON-looking files.
      if (spec.filePath.toLowerCase().endsWith(".json")) {
        errors.push(`Failed to parse ${source}: ${errorMessage(error)}`);
      }
    }
    if (!hasCatalogList && jsonConfigHasModelCatalogList(file.text)) {
      hasCatalogList = true;
    }
    const parsed = spec.parse(file.text, source);
    parsedCount += parsed.length;
    mergeParsedModels(modelsByKey, parsed);
  }
  return { found: foundAny, parsedCount, hasCatalogList };
}

function addDefaultPresets(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  configFound: boolean,
  presetSource: string,
  presets: readonly ParsedDiscoveryModel[],
  sources: string[],
  modelsByKey: Map<string, ParsedDiscoveryModel>,
): void {
  const installState = harnessInstallState(harness, env);
  if (installState === "stub") return;
  if (installState === "missing") {
    // Only fall back to presets for a local config that already yielded real
    // models; an empty config file alone must not create phantom presets.
    if (!configFound || modelsByKey.size === 0) return;
  }
  for (const preset of presets) {
    const key = preset.model.toLowerCase();
    if (!modelsByKey.has(key)) modelsByKey.set(key, preset);
  }
  if (presets.length > 0) sources.push(presetSource);
}

export function parseCopilotConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.copilot/config.json");
  return modelsFromJsonText(text, source, "Copilot");
}

export function parseCursorConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.cursor/cli-config.json");
  return modelsFromJsonText(text, source, "Cursor");
}

export function parseQwenSettingsJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.qwen/settings.json");
  return modelsFromJsonText(text, source, "Qwen");
}

export function parseKimiConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.kimi/config.json");
  return modelsFromJsonText(text, source, "Kimi");
}

export function parseKimiConfigToml(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.kimi/config.toml");
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match =
      /^(?:model|default_model|model_name|defaultModel|modelName)\s*=\s*["']([^"']+)["']/.exec(
        line,
      );
    const model = match?.[1]?.trim() ?? "";
    if (!model) continue;
    const key = model.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(simpleModelCandidate("Kimi", model, source));
  }
  return results;
}

export function parseDroidConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.factory/config.json");
  return modelsFromJsonText(
    text,
    source,
    "Droid",
    ["low", "medium", "high"],
    "medium",
  );
}

export function parseAmpConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.amp/config.json");
  return modelsFromJsonText(text, source, "Amp");
}

export function parseGooseConfigJson(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.config/goose/config.json");
  return modelsFromJsonText(text, source, "Goose");
}

export function parseGooseConfigYaml(
  text: string,
  options: { source?: string } | string = {},
): ParsedDiscoveryModel[] {
  const source = sourceFromOption(options, "~/.config/goose/config.yaml");
  const results: ParsedDiscoveryModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const match =
      /^\s*(?:GOOSE_MODEL|model|default_model|model_name)\s*:\s*(.*)$/.exec(
        rawLine,
      );
    if (!match) continue;
    let value = (match[1] ?? "").replace(/\s+#.*$/, "").trim();
    if (!value || value.startsWith("!")) continue;
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(simpleModelCandidate("Goose", value, source));
  }
  return results;
}

async function discoverCopilot(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".copilot", "config.json"),
        parse: parseCopilotConfigJson,
      },
      {
        filePath: path.join(home, ".copilot", "settings.json"),
        parse: parseCopilotConfigJson,
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "copilot presets",
    [presetCandidate("Copilot · Default", "default", "copilot presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverCursor(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".cursor", "cli-config.json"),
        parse: parseCursorConfigJson,
      },
      {
        filePath: path.join(home, ".cursor", "config.json"),
        parse: parseCursorConfigJson,
      },
      {
        filePath: path.join(home, ".cursor", "agent", "config.json"),
        parse: parseCursorConfigJson,
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "cursor presets",
    [presetCandidate("Cursor · Auto", "auto", "cursor presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverQwen(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".qwen", "settings.json"),
        parse: parseQwenSettingsJson,
      },
      {
        filePath: path.join(home, ".qwen", "config.json"),
        parse: parseQwenSettingsJson,
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "qwen presets",
    [presetCandidate("Qwen · Coder", "default", "qwen presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverKimi(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".kimi", "config.json"),
        parse: parseKimiConfigJson,
      },
      {
        filePath: path.join(home, ".kimi", "config.toml"),
        parse: (text, source) => parseKimiConfigToml(text, { source }),
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "kimi presets",
    [presetCandidate("Kimi · Default", "default", "kimi presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverDroid(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".factory", "config.json"),
        parse: parseDroidConfigJson,
      },
      {
        filePath: path.join(home, ".factory", "settings.json"),
        parse: parseDroidConfigJson,
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "droid presets",
    [
      presetCandidate(
        "Droid · Default",
        "default",
        "droid presets",
        ["low", "medium", "high"],
        "medium",
      ),
    ],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverAmp(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path.join(home, ".amp", "config.json"),
        parse: parseAmpConfigJson,
      },
      {
        filePath: path.join(home, ".amp", "settings.json"),
        parse: parseAmpConfigJson,
      },
      {
        filePath: path.join(home, ".config", "amp", "settings.json"),
        parse: parseAmpConfigJson,
      },
      {
        filePath: path.join(home, ".config", "amp", "config.json"),
        parse: parseAmpConfigJson,
      },
    ],
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "amp presets",
    [presetCandidate("Amp · Smart", "smart", "amp presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

async function discoverGoose(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryResult> {
  const sources: string[] = [];
  const errors: string[] = [];
  const modelsByKey = new Map<string, ParsedDiscoveryModel>();
  const specs: LocalConfigSpec[] = [
    {
      filePath: path.join(home, ".config", "goose", "config.yaml"),
      parse: (text, source) => parseGooseConfigYaml(text, { source }),
    },
    {
      filePath: path.join(home, ".config", "goose", "config.json"),
      parse: parseGooseConfigJson,
    },
  ];
  if (env.APPDATA?.trim()) {
    specs.push({
      filePath: path.join(
        env.APPDATA.trim(),
        "Block",
        "goose",
        "config",
        "config.yaml",
      ),
      parse: (text, source) => parseGooseConfigYaml(text, { source }),
    });
  }
  const configFile = readLocalConfigModels(
    specs,
    home,
    sources,
    errors,
    modelsByKey,
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "goose presets",
    [presetCandidate("Goose · Default", "default", "goose presets")],
    sources,
    modelsByKey,
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList,
  };
}

// ---------------------------------------------------------------------------
// Discovery orchestration
// ---------------------------------------------------------------------------

interface HarnessDiscoveryInternal {
  rawModels: ParsedDiscoveryModel[];
  sources: string[];
  error: string | null;
  authoritativeCatalog?: boolean;
}

function isAlreadyConfigured(
  config: UserConfig,
  harnessId: string,
  model: string,
): boolean {
  const target = model.trim().toLowerCase();
  const harnessTarget = harnessId.trim().toLowerCase();
  return config.models.some((profile) => {
    if (profile.harness.trim().toLowerCase() !== harnessTarget) return false;
    return profile.model.trim().toLowerCase() === target;
  });
}

function uniqueSources(sources: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const trimmed = source.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

async function discoverHarness(
  harness: HarnessConfig,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<HarnessDiscoveryInternal> {
  const errors: string[] = [];
  try {
    switch (harness.type) {
      case "pi": {
        const result = await discoverPi(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "codex": {
        const result = await discoverCodex(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "dsh": {
        const result = await discoverDsh(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "claude": {
        const result = await discoverClaude(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "gemini": {
        const result = await discoverGemini(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "opencode": {
        const result = await discoverOpencode(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "copilot": {
        const result = await discoverCopilot(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "cursor": {
        const result = await discoverCursor(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "qwen": {
        const result = await discoverQwen(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "kimi": {
        const result = await discoverKimi(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "droid": {
        const result = await discoverDroid(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "amp": {
        const result = await discoverAmp(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "goose": {
        const result = await discoverGoose(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false,
        };
      }
      case "acp":
        return { rawModels: [], sources: [], error: null };
      case "custom":
        return { rawModels: [], sources: [], error: null };
      default:
        return {
          rawModels: [],
          sources: [],
          error: `Unsupported harness type '${String(harness.type)}'.`,
        };
    }
  } catch (error) {
    return {
      rawModels: [],
      sources: [],
      error: errorMessage(error),
    };
  }
}

function makeSuggestedId(
  harnessId: string,
  model: string,
  usedIds: Set<string>,
): string {
  const harnessPart = slugifyModelIdPart(harnessId);
  const modelPart = slugifyModelIdPart(model);
  const avoidDoublePrefix =
    harnessPart.length > 0 &&
    modelPart.length > 0 &&
    (modelPart === harnessPart || modelPart.startsWith(`${harnessPart}-`));
  const base =
    (avoidDoublePrefix
      ? modelPart
      : slugifyModelIdPart(`${harnessId}-${model}`)) ||
    modelPart ||
    harnessPart ||
    "model";
  let candidate = base;
  let counter = 2;
  while (usedIds.has(candidate.toLowerCase())) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  usedIds.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Discover locally available models from CLI config/catalog files and
 * read-only CLI listing commands. Never reads or returns credentials.
 */
export async function discoverModels(
  config: UserConfig,
  options: DiscoverModelsOptions = {},
): Promise<ModelDiscoveryResult> {
  const env = options.env ?? process.env;
  const requested =
    options.harnessIds && options.harnessIds.length > 0
      ? options.harnessIds
      : null;

  const harnessList: Array<{ id: string; harness: HarnessConfig | null }> = [];
  if (requested) {
    for (const id of requested) {
      harnessList.push({ id, harness: config.harnesses[id] ?? null });
    }
  } else {
    for (const harness of Object.values(config.harnesses)) {
      harnessList.push({ id: harness.id, harness });
    }
  }

  const discovered = await Promise.all(
    harnessList.map(async (entry) => {
      if (!entry.harness) {
        return {
          entry,
          internal: {
            rawModels: [],
            sources: [],
            error: `Unknown harness id '${entry.id}'.`,
          } as HarnessDiscoveryInternal,
        };
      }
      const harnessEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(entry.harness.env ?? {}),
      };
      const harnessHome = getEffectiveHomeDir(harnessEnv);
      const internal = await discoverHarness(entry.harness, harnessEnv, harnessHome);
      return { entry, internal };
    }),
  );

  const usedIds = new Set<string>();
  for (const profile of config.models) {
    const id = profile.id.trim().toLowerCase();
    if (id) usedIds.add(id);
  }

  const models: DiscoveredModel[] = [];
  const summaries: HarnessDiscoverySummary[] = [];

  for (const { entry, internal } of discovered) {
    const harness = entry.harness;
    const harnessId = harness?.id ?? entry.id;
    const harnessType: HarnessType = harness?.type ?? "custom";
    const displayName = harness?.displayName ?? entry.id;
    const enabled = harness?.enabled ?? false;
    const cleanedModels: ParsedDiscoveryModel[] = [];
    const seenModelKeys = new Set<string>();

    for (const raw of internal.rawModels) {
      const model = raw.model.trim();
      if (!model) continue;
      const modelKey = model.toLowerCase();
      if (seenModelKeys.has(modelKey)) continue;
      seenModelKeys.add(modelKey);
      const supportedEfforts = filterReasoningEfforts(raw.supportedEfforts ?? []);
      const defaultEffort = normalizeDefaultEffort(
        raw.defaultEffort,
        supportedEfforts,
      );
      const label = raw.label.trim() || `${harnessType} · ${model}`;
      const source = raw.source.trim() || "unknown";
      cleanedModels.push({
        model,
        label,
        supportedEfforts,
        defaultEffort,
        source,
      });
    }

    for (const candidate of cleanedModels) {
      const suggestedId = makeSuggestedId(harnessId, candidate.model, usedIds);
      models.push({
        harness: harnessId,
        harnessType,
        model: candidate.model,
        label: candidate.label,
        suggestedId,
        supportedEfforts: candidate.supportedEfforts,
        defaultEffort: candidate.defaultEffort,
        source: candidate.source,
        alreadyConfigured: isAlreadyConfigured(
          config,
          harnessId,
          candidate.model,
        ),
      });
    }

    const sources = uniqueSources([
      ...internal.sources,
      ...cleanedModels.map((candidate) => candidate.source),
    ]);

    summaries.push({
      harness: harnessId,
      harnessType,
      displayName,
      enabled,
      count: cleanedModels.length,
      sources,
      error: internal.error,
      authoritativeCatalog: internal.authoritativeCatalog ?? false,
    });
  }

  return { models, harnesses: summaries };
}

export type { ModelDiscoveryResult as ModelDiscoveryResultType };
