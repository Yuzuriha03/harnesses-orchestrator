import type { Backend, ReasoningEffort } from "./types.ts";

export const VALID_REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

export function effortRank(effort: string): number {
  return VALID_REASONING_EFFORTS.indexOf(effort as ReasoningEffort);
}

export function compareEffort(a: string, b: string): number {
  const rankA = effortRank(a);
  const rankB = effortRank(b);
  if (rankA === -1 || rankB === -1) return 0;
  return rankA - rankB;
}

export const PI_MODEL_ALIASES: Readonly<Record<string, string>> = {};

export const MODEL_SUPPORTED_EFFORTS: Readonly<
  Record<string, readonly ReasoningEffort[]>
> = {};

export const MODEL_DEFAULT_EFFORT: Readonly<Record<string, ReasoningEffort>> = {};

export function getDefaultModel(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.HARNESSES_DEFAULT_MODEL?.trim() ||
    env.CODEX_DEFAULT_MODEL?.trim() ||
    ""
  );
}

export function isPiModel(model: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(PI_MODEL_ALIASES, model) ||
    model.startsWith("pi:")
  );
}

export function canonicalPiModel(model: string): string {
  const alias = PI_MODEL_ALIASES[model];
  if (alias) return alias;
  if (model.startsWith("pi:")) return model.slice(3);
  return model;
}

export function backendForModel(model: string): Backend {
  return isPiModel(model) ? "pi" : "codex";
}

export interface EffortResolution {
  effort: string | null;
  error?: string;
}

export function resolveReasoningEffort(
  model: string,
  requested: string | null | undefined,
): EffortResolution {
  const explicit = typeof requested === "string" ? requested.trim() : "";
  const resolved = explicit || MODEL_DEFAULT_EFFORT[model] || "";
  if (!resolved) {
    return { effort: null };
  }

  if (!VALID_REASONING_EFFORTS.includes(resolved as ReasoningEffort)) {
    return {
      effort: null,
      error: `Error: invalid reasoning_effort '${resolved}'. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`,
    };
  }

  const supported = MODEL_SUPPORTED_EFFORTS[model];
  if (supported) {
    if (!supported.includes(resolved as ReasoningEffort)) {
      return {
        effort: null,
        error: `Error: reasoning_effort '${resolved}' is not supported on '${model}' (supported: ${supported.join(", ")}).`,
      };
    }
    return { effort: resolved };
  }

  return { effort: resolved };
}
