import type { TokenUsage } from "./types.ts";

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readFirst(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    if (record[key] === undefined) continue;
    const value = asNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function hasAny(usage: TokenUsage): boolean {
  return (
    usage.input_tokens !== undefined ||
    usage.output_tokens !== undefined ||
    usage.cache_read_tokens !== undefined ||
    usage.cache_creation_tokens !== undefined ||
    usage.reasoning_tokens !== undefined ||
    usage.total_tokens !== undefined
  );
}

export function mergeUsage(
  current: TokenUsage | null | undefined,
  next: TokenUsage | null | undefined,
): TokenUsage | null {
  if (!next || !hasAny(next)) return current ?? null;
  const merged: TokenUsage = { ...(current ?? {}) };
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "reasoning_tokens",
    "total_tokens",
  ] as const) {
    const value = next[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export function normalizeUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const usage: TokenUsage = {};

  const input = readFirst(record, [
    "input_tokens",
    "inputTokens",
    "input",
    "prompt_tokens",
    "promptTokens",
    "promptTokenCount",
    "prompt_token_count",
    "input_token_count",
  ]);
  if (input !== undefined) usage.input_tokens = input;

  const output = readFirst(record, [
    "output_tokens",
    "outputTokens",
    "output",
    "completion_tokens",
    "completionTokens",
    "candidatesTokenCount",
    "candidates_tokens",
    "output_token_count",
  ]);
  if (output !== undefined) usage.output_tokens = output;

  let cacheRead = readFirst(record, [
    "cache_read_tokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read",
    "cacheRead",
    "cached_tokens",
    "cachedTokens",
    "cached_input_tokens",
    "cachedInputTokens",
    "cachedContentTokenCount",
    "cached_token_count",
  ]);
  if (cacheRead === undefined && record.cache && typeof record.cache === "object") {
    const cache = record.cache as Record<string, unknown>;
    cacheRead = readFirst(cache, ["read", "read_tokens", "cache_read"]);
  }
  if (cacheRead !== undefined) usage.cache_read_tokens = cacheRead;

  let cacheCreation = readFirst(record, [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_creation_tokens",
    "cacheCreationTokens",
    "cache_write_tokens",
    "cacheWriteTokens",
    "cache_write",
    "cacheWrite",
  ]);
  if (
    cacheCreation === undefined &&
    record.cache &&
    typeof record.cache === "object"
  ) {
    const cache = record.cache as Record<string, unknown>;
    cacheCreation = readFirst(cache, [
      "write",
      "creation",
      "write_tokens",
      "creation_tokens",
      "cache_write",
    ]);
  }
  if (cacheCreation !== undefined) usage.cache_creation_tokens = cacheCreation;

  const reasoning = readFirst(record, [
    "reasoning_tokens",
    "reasoningTokens",
    "reasoning_output_tokens",
    "reasoningTokensCount",
    "reasoning",
    "thoughtsTokenCount",
    "thinking_tokens",
  ]);
  if (reasoning !== undefined) usage.reasoning_tokens = reasoning;

  const total = readFirst(record, [
    "total_tokens",
    "totalTokens",
    "totalTokenCount",
    "total_token_count",
    "total",
  ]);
  if (total !== undefined) usage.total_tokens = total;

  // Merge nested token/usage/stats structures when direct fields are absent.
  for (const nestedKey of ["tokens", "usage", "stats"]) {
    const nested = record[nestedKey];
    if (nested === undefined) continue;
    const normalized = normalizeUsage(nested);
    if (!normalized) continue;
    if (usage.input_tokens === undefined && normalized.input_tokens !== undefined) {
      usage.input_tokens = normalized.input_tokens;
    }
    if (usage.output_tokens === undefined && normalized.output_tokens !== undefined) {
      usage.output_tokens = normalized.output_tokens;
    }
    if (
      usage.cache_read_tokens === undefined &&
      normalized.cache_read_tokens !== undefined
    ) {
      usage.cache_read_tokens = normalized.cache_read_tokens;
    }
    if (
      usage.cache_creation_tokens === undefined &&
      normalized.cache_creation_tokens !== undefined
    ) {
      usage.cache_creation_tokens = normalized.cache_creation_tokens;
    }
    if (
      usage.reasoning_tokens === undefined &&
      normalized.reasoning_tokens !== undefined
    ) {
      usage.reasoning_tokens = normalized.reasoning_tokens;
    }
    if (usage.total_tokens === undefined && normalized.total_tokens !== undefined) {
      usage.total_tokens = normalized.total_tokens;
    }
  }

  // Gemini stats may contain per-model token buckets under stats.models.
  const stats = record.stats;
  if (stats && typeof stats === "object" && !Array.isArray(stats)) {
    const models = (stats as Record<string, unknown>).models;
    if (models && typeof models === "object" && !Array.isArray(models)) {
      const summed: TokenUsage = {};
      let found = false;
      for (const entry of Object.values(models as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object") continue;
        const entryRecord = entry as Record<string, unknown>;
        const tokenValue = entryRecord.tokens ?? entryRecord;
        const normalized = normalizeUsage(tokenValue);
        if (!normalized) continue;
        found = true;
        summed.input_tokens =
          (summed.input_tokens ?? 0) + (normalized.input_tokens ?? 0);
        summed.output_tokens =
          (summed.output_tokens ?? 0) + (normalized.output_tokens ?? 0);
        if (normalized.cache_read_tokens !== undefined) {
          summed.cache_read_tokens =
            (summed.cache_read_tokens ?? 0) + normalized.cache_read_tokens;
        }
        if (normalized.cache_creation_tokens !== undefined) {
          summed.cache_creation_tokens =
            (summed.cache_creation_tokens ?? 0) +
            normalized.cache_creation_tokens;
        }
        if (normalized.reasoning_tokens !== undefined) {
          summed.reasoning_tokens =
            (summed.reasoning_tokens ?? 0) + normalized.reasoning_tokens;
        }
        if (normalized.total_tokens !== undefined) {
          summed.total_tokens =
            (summed.total_tokens ?? 0) + normalized.total_tokens;
        }
      }
      if (found) {
        if (usage.input_tokens === undefined && summed.input_tokens !== undefined) {
          usage.input_tokens = summed.input_tokens;
        }
        if (
          usage.output_tokens === undefined &&
          summed.output_tokens !== undefined
        ) {
          usage.output_tokens = summed.output_tokens;
        }
        if (
          usage.cache_read_tokens === undefined &&
          summed.cache_read_tokens !== undefined
        ) {
          usage.cache_read_tokens = summed.cache_read_tokens;
        }
        if (
          usage.cache_creation_tokens === undefined &&
          summed.cache_creation_tokens !== undefined
        ) {
          usage.cache_creation_tokens = summed.cache_creation_tokens;
        }
        if (
          usage.reasoning_tokens === undefined &&
          summed.reasoning_tokens !== undefined
        ) {
          usage.reasoning_tokens = summed.reasoning_tokens;
        }
        if (
          usage.total_tokens === undefined &&
          summed.total_tokens !== undefined
        ) {
          usage.total_tokens = summed.total_tokens;
        }
      }
    }
  }

  if (!hasAny(usage) && usage.total_tokens === undefined) return null;
  if (!hasAny(usage)) return null;
  return usage;
}
