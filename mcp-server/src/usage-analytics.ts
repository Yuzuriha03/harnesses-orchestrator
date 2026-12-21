import type {
  Backend,
  JobStatus,
  StreamEvent,
  TokenUsage,
} from "./types.ts";

export type UsageRange = "all" | "24h" | "7d" | "30d";

const VALID_RANGES = new Set<UsageRange>(["all", "24h", "7d", "30d"]);

/** Backends whose input_tokens typically already include cached tokens. */
const INCLUSIVE_CACHE_BACKENDS = new Set<string>([
  "codex",
  "gemini",
  "copilot",
]);

const SUBSTANTIVE_EVENT_KINDS = new Set<string>([
  "thinking",
  "message",
  "tool_call",
]);

const MIN_TPS_WINDOW_SECONDS = 0.25;
const MAX_LEGACY_TTFT_MS = 24 * 60 * 60 * 1000;
const LEGACY_FINISH_SKEW_MS = 1000;
const RECENT_RUNS_LIMIT = 50;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function nonNegative(value: unknown): number {
  const n = finiteNumber(value);
  return n !== undefined && n > 0 ? n : 0;
}

export function isSubstantiveEventKind(kind: unknown): boolean {
  return typeof kind === "string" && SUBSTANTIVE_EVENT_KINDS.has(kind);
}

/**
 * Provider-aware prompt token total.
 *
 * - Codex / Gemini / Copilot report input_tokens inclusive of cache reads, so
 *   prompt tokens are `Math.max(input_tokens, cache_read_tokens)` unless
 *   cache_read_tokens exceeds input_tokens (which signals an additive report).
 * - Claude / Pi / DSH / others report prompt tokens additively.
 */
export function computePromptTokens(
  backend: string | undefined,
  usage: TokenUsage | null | undefined,
): number | null {
  if (!usage) return null;
  const inputRaw = finiteNumber(usage.input_tokens);
  const cacheReadRaw = finiteNumber(usage.cache_read_tokens);
  const cacheCreationRaw = finiteNumber(usage.cache_creation_tokens);
  if (
    inputRaw === undefined &&
    cacheReadRaw === undefined &&
    cacheCreationRaw === undefined
  ) {
    return null;
  }
  const input = inputRaw ?? 0;
  const cacheRead = cacheReadRaw ?? 0;
  const cacheCreation = cacheCreationRaw ?? 0;
  const inclusive =
    typeof backend === "string" &&
    INCLUSIVE_CACHE_BACKENDS.has(backend.toLowerCase());
  if (cacheRead > input) return input + cacheRead + cacheCreation;
  if (inclusive) return Math.max(input, cacheRead) + cacheCreation;
  return input + cacheRead + cacheCreation;
}

export function computeJobTotalTokens(
  backend: string | undefined,
  usage: TokenUsage | null | undefined,
): number {
  if (!usage) return 0;
  const explicitTotal = finiteNumber(usage.total_tokens);
  if (explicitTotal !== undefined) return Math.max(0, explicitTotal);
  const prompt = computePromptTokens(backend, usage) ?? 0;
  const output = nonNegative(usage.output_tokens);
  return prompt + output;
}

export function computeCacheHitPct(
  backend: string | undefined,
  usage: TokenUsage | null | undefined,
): number | null {
  if (!usage) return null;
  const cacheRead = finiteNumber(usage.cache_read_tokens);
  if (cacheRead === undefined || cacheRead <= 0) return null;
  const denominator = computePromptTokens(backend, usage);
  if (denominator === null || denominator <= 0) return null;
  const pct = (cacheRead / denominator) * 100;
  return round1(Math.min(100, Math.max(0, pct)));
}

export interface JobTelemetryInput {
  backend?: string;
  harness_id?: string;
  status?: string;
  started_at_ms: number;
  run_started_at_ms?: number | null;
  first_token_at_ms?: number | null;
  generation_ms?: number | null;
  finished_at_ms?: number | null;
  last_event_at_ms?: number | null;
  event_count?: number;
  events?: readonly StreamEvent[] | null;
  usage?: TokenUsage | null;
  /** Output tokens from the final attempt only, so retry/fallback TPS never divides cumulative tokens by final-attempt timing. */
  tps_output_tokens?: number | null;
  now_ms?: number;
  now?: number;
}

export interface JobTelemetry {
  ttft_ms: number | null;
  output_tps: number | null;
  output_window_seconds?: number | null;
  cache_hit_pct: number | null;
}

function isHeadTruncatedEvents(
  events: readonly StreamEvent[] | null | undefined,
  eventCount: number | undefined,
): boolean {
  if (!Array.isArray(events) || events.length === 0) return false;
  if (
    eventCount !== undefined &&
    Number.isFinite(eventCount) &&
    eventCount > events.length
  ) {
    return true;
  }
  const firstSeq = finiteNumber(events[0]?.seq);
  if (firstSeq !== undefined && firstSeq > 2) {
    return true;
  }
  return false;
}

function findFirstSubstantiveEvent(
  events: readonly StreamEvent[] | null | undefined,
): StreamEvent | null {
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (!isSubstantiveEventKind(event.kind)) continue;
    if (finiteNumber(event.ts_ms) === undefined) continue;
    return event;
  }
  return null;
}

export function computeJobTelemetry(
  input: JobTelemetryInput,
  nowMs?: number,
): JobTelemetry {
  const startedAt = finiteNumber(input.started_at_ms) ?? 0;
  const runStarted = finiteNumber(input.run_started_at_ms);
  const rawFirstToken = finiteNumber(input.first_token_at_ms);
  const finishedAt = finiteNumber(input.finished_at_ms);

  let effectiveFirstToken: number | null = rawFirstToken ?? null;
  let ttftMs: number | null = null;

  if (rawFirstToken !== undefined) {
    const base = runStarted ?? startedAt;
    ttftMs = Math.max(0, Math.round(rawFirstToken - base));
  } else if (!isHeadTruncatedEvents(input.events, input.event_count)) {
    // Legacy history snapshots lack first_token_at_ms; fall back to the first
    // substantive event timestamp ONLY when events were not head-truncated.
    const event = findFirstSubstantiveEvent(input.events);
    if (event) {
      const eventTs = event.ts_ms;
      const candidate = eventTs - startedAt;
      const reasonable =
        candidate >= 0 &&
        candidate <= MAX_LEGACY_TTFT_MS &&
        (finishedAt === undefined ||
          eventTs <= finishedAt + LEGACY_FINISH_SKEW_MS);
      if (reasonable) {
        ttftMs = Math.round(candidate);
        effectiveFirstToken = eventTs;
      }
    }
  }

  const resolvedNow =
    finiteNumber(nowMs) ??
    finiteNumber(input.now_ms) ??
    finiteNumber(input.now);
  const endMs = finishedAt ?? resolvedNow ?? startedAt;

  const outputTokens =
    finiteNumber(input.tps_output_tokens) ??
    finiteNumber(input.usage?.output_tokens);
  const rawGenMs = finiteNumber(input.generation_ms);
  const effectiveEventCount = Math.max(
    finiteNumber(input.event_count) ?? 0,
    Array.isArray(input.events) ? input.events.length : 0,
  );
  // Pre-fix legacy multi-step Pi snapshots only recorded the final summary turn's
  // output_tokens over the full multi-minute job duration; skip TPS so they do not
  // poison model/global averages with bogus 0.5-4 tok/s samples.
  const isLegacyMultiTurnPi =
    typeof input.backend === "string" &&
    input.backend.toLowerCase() === "pi" &&
    rawGenMs === undefined &&
    effectiveEventCount > 6;

  let outputTps: number | null = null;
  let outputWindowSeconds: number | null = null;
  if (!isLegacyMultiTurnPi && outputTokens !== undefined && outputTokens > 0) {
    let windowSeconds: number | null = null;
    if (rawGenMs !== undefined) {
      // Never substitute wall-clock duration when measured generation_ms is
      // present but too short to produce a meaningful TPS sample.
      if (rawGenMs >= MIN_TPS_WINDOW_SECONDS * 1000) {
        windowSeconds = rawGenMs / 1000;
      }
    } else {
      const generationStart =
        effectiveFirstToken ?? runStarted ?? startedAt;
      windowSeconds = (endMs - generationStart) / 1000;
    }
    if (windowSeconds !== null && windowSeconds >= MIN_TPS_WINDOW_SECONDS) {
      outputTps = round1(outputTokens / windowSeconds);
      outputWindowSeconds = windowSeconds;
    }
  }

  const cacheHitPct = computeCacheHitPct(input.backend, input.usage);

  return {
    ttft_ms: ttftMs,
    output_tps: outputTps,
    output_window_seconds: outputWindowSeconds,
    cache_hit_pct: cacheHitPct,
  };
}

export interface UsageAnalyticsJob {
  job_id: string;
  label?: string | null;
  backend: Backend | string;
  harness_id?: string | null;
  model?: string | null;
  status?: JobStatus | string;
  started_at_ms: number;
  finished_at_ms?: number | null;
  run_started_at_ms?: number | null;
  first_token_at_ms?: number | null;
  generation_ms?: number | null;
  last_event_at_ms?: number | null;
  event_count?: number;
  lastSeq?: number;
  events?: readonly StreamEvent[] | null;
  usage?: TokenUsage | null;
  final_attempt_usage?: TokenUsage | null;
  prior_attempts?: ReadonlyArray<{
    backend: Backend | string;
    harness_id: string;
    model: string;
    usage: TokenUsage;
  }> | null;
  elapsed_seconds?: number;
  workdir?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  role?: "execution" | "advisor" | null;
  agent_name?: string | null;
  ttft_ms?: number | null;
  output_tps?: number | null;
  cache_hit_pct?: number | null;
}

export interface UsageAnalyticsOptions {
  range?: UsageRange | string;
  conversation_id?: string | null;
  now?: number;
  now_ms?: number;
}

interface UsageAggregate {
  job_count: number;
  input_tokens: number;
  uncached_input_tokens: number;
  prompt_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  cache_numerator: number;
  prompt_denominator: number;
  ttft_sum: number;
  ttft_count: number;
  ttft_values: number[];
  tps_sum: number;
  tps_output_tokens_sum: number;
  tps_window_seconds_sum: number;
  tps_count: number;
  total_elapsed_seconds: number;
}

function createAggregate(): UsageAggregate {
  return {
    job_count: 0,
    input_tokens: 0,
    uncached_input_tokens: 0,
    prompt_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    reasoning_tokens: 0,
    total_tokens: 0,
    cache_numerator: 0,
    prompt_denominator: 0,
    ttft_sum: 0,
    ttft_count: 0,
    ttft_values: [],
    tps_sum: 0,
    tps_output_tokens_sum: 0,
    tps_window_seconds_sum: 0,
    tps_count: 0,
    total_elapsed_seconds: 0,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round1(sorted[mid]!);
  return round1((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function aggregateCacheHitPct(agg: UsageAggregate): number | null {
  if (agg.cache_numerator <= 0 || agg.prompt_denominator <= 0) return null;
  const pct = (agg.cache_numerator / agg.prompt_denominator) * 100;
  return round1(Math.min(100, Math.max(0, pct)));
}

interface JobRollup {
  job: UsageAnalyticsJob;
  jobId: string;
  label: string | null;
  agentName: string | null;
  role: "execution" | "advisor" | null;
  backend: string;
  harnessId: string;
  model: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  workdir: string | null;
  conversationId: string | null;
  conversationTitle: string | null;
  lastActivityMs: number;
  elapsedSeconds: number;
  usage: TokenUsage | null;
  ttftMs: number | null;
  outputTps: number | null;
  outputWindowSeconds: number | null;
  cacheHitPct: number | null;
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  tpsOutputTokens: number;
  cacheReadTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  promptTokens: number;
}

function normalizeRange(range: unknown): UsageRange {
  if (typeof range === "string" && VALID_RANGES.has(range as UsageRange)) {
    return range as UsageRange;
  }
  return "all";
}

function rangeCutoff(range: UsageRange, now: number): number | null {
  switch (range) {
    case "24h":
      return now - 24 * 60 * 60 * 1000;
    case "7d":
      return now - 7 * 24 * 60 * 60 * 1000;
    case "30d":
      return now - 30 * 24 * 60 * 60 * 1000;
    case "all":
    default:
      return null;
  }
}

function normalizeWorkdirForGroup(workdir: string | null): string | null {
  if (!workdir) return null;
  const cleaned = workdir.trim();
  if (!cleaned) return null;
  return cleaned.replace(/\\/g, "/").toLowerCase();
}

function buildJobRollup(
  job: UsageAnalyticsJob,
  now: number,
): JobRollup {
  const usage = job.usage ?? null;
  const effectiveEventCount = Math.max(
    finiteNumber(job.event_count) ?? 0,
    finiteNumber(job.lastSeq) ?? 0,
    Array.isArray(job.events) ? job.events.length : 0,
  );
  const liveGenMs =
    typeof (job as { effectiveGenerationMs?: (nowMs?: number) => number | null }).effectiveGenerationMs === "function"
      ? (job as { effectiveGenerationMs: (nowMs?: number) => number | null }).effectiveGenerationMs(now)
      : job.generation_ms;
  const finalAttemptOutputTokens =
    finiteNumber(job.final_attempt_usage?.output_tokens) ??
    finiteNumber(usage?.output_tokens);
  const telemetry = computeJobTelemetry(
    {
      backend: job.backend,
      started_at_ms: job.started_at_ms,
      run_started_at_ms: job.run_started_at_ms,
      first_token_at_ms: job.first_token_at_ms,
      generation_ms: liveGenMs,
      finished_at_ms: job.finished_at_ms,
      last_event_at_ms: job.last_event_at_ms,
      event_count: effectiveEventCount > 0 ? effectiveEventCount : undefined,
      events: job.events,
      usage,
      tps_output_tokens: finalAttemptOutputTokens,
    },
    now,
  );
  const ttftMs =
    telemetry.ttft_ms ??
    (finiteNumber(job.ttft_ms) !== undefined ? job.ttft_ms! : null);
  const outputTps =
    telemetry.output_tps ??
    (finiteNumber(job.output_tps) !== undefined ? job.output_tps! : null);
  const cacheHitPct =
    telemetry.cache_hit_pct ??
    (finiteNumber(job.cache_hit_pct) !== undefined ? job.cache_hit_pct! : null);

  const startedAt = finiteNumber(job.started_at_ms) ?? 0;
  const finishedAt = finiteNumber(job.finished_at_ms) ?? null;
  const status = typeof job.status === "string" ? job.status : "queued";
  let endForElapsed: number;
  if (finishedAt !== null) {
    endForElapsed = finishedAt;
  } else if (
    (status === "done" || status === "error" || status === "cancelled") &&
    finiteNumber(job.elapsed_seconds) !== undefined
  ) {
    endForElapsed = startedAt + job.elapsed_seconds! * 1000;
  } else {
    endForElapsed = now;
  }
  const elapsedSeconds = round2(
    Math.max(0, (endForElapsed - startedAt) / 1000),
  );

  const inputTokens = nonNegative(usage?.input_tokens);
  const outputTokens = nonNegative(usage?.output_tokens);
  const rawCacheReadTokens = nonNegative(usage?.cache_read_tokens);
  const reasoningTokens = nonNegative(usage?.reasoning_tokens);
  const promptTokens = computePromptTokens(job.backend, usage) ?? 0;
  const cacheReadTokens = Math.min(promptTokens, rawCacheReadTokens);
  const uncachedInputTokens = Math.max(0, promptTokens - cacheReadTokens);
  const totalTokens = computeJobTotalTokens(job.backend, usage);

  const eventLastTs = Array.isArray(job.events) && job.events.length > 0
    ? finiteNumber(job.events[job.events.length - 1]?.ts_ms)
    : undefined;
  const lastActivityMs = Math.max(
    startedAt,
    finishedAt ?? 0,
    finiteNumber(job.last_event_at_ms) ?? 0,
    eventLastTs ?? 0,
  );

  const harnessId =
    typeof job.harness_id === "string" && job.harness_id.trim()
      ? job.harness_id.trim()
      : String(job.backend);
  const model = typeof job.model === "string" ? job.model : "";

  return {
    job,
    jobId: job.job_id,
    label: typeof job.label === "string" ? job.label : null,
    agentName: typeof job.agent_name === "string" ? job.agent_name : null,
    role: job.role === "advisor" || job.role === "execution" ? job.role : null,
    backend: String(job.backend),
    harnessId,
    model,
    status,
    startedAt,
    finishedAt,
    workdir: typeof job.workdir === "string" ? job.workdir : null,
    conversationId:
      typeof job.conversation_id === "string" && job.conversation_id.trim()
        ? job.conversation_id.trim()
        : null,
    conversationTitle:
      typeof job.conversation_title === "string" &&
      job.conversation_title.trim()
        ? job.conversation_title.trim()
        : null,
    lastActivityMs,
    elapsedSeconds,
    usage: usage ? { ...usage } : null,
    ttftMs,
    outputTps,
    outputWindowSeconds: telemetry.output_window_seconds ?? null,
    cacheHitPct,
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    tpsOutputTokens: nonNegative(finalAttemptOutputTokens),
    cacheReadTokens,
    reasoningTokens,
    totalTokens,
    promptTokens,
  };
}

function addToAggregate(agg: UsageAggregate, rollup: JobRollup): void {
  agg.job_count += 1;
  agg.input_tokens += rollup.inputTokens;
  agg.uncached_input_tokens += rollup.uncachedInputTokens;
  agg.prompt_tokens += rollup.promptTokens;
  agg.output_tokens += rollup.outputTokens;
  agg.cache_read_tokens += rollup.cacheReadTokens;
  agg.reasoning_tokens += rollup.reasoningTokens;
  agg.total_tokens += rollup.totalTokens;
  agg.prompt_denominator += rollup.promptTokens;
  agg.cache_numerator += rollup.cacheReadTokens;
  if (rollup.ttftMs !== null) {
    agg.ttft_sum += rollup.ttftMs;
    agg.ttft_count += 1;
    agg.ttft_values.push(rollup.ttftMs);
  }
  if (rollup.outputTps !== null) {
    agg.tps_sum += rollup.outputTps;
    agg.tps_count += 1;
    if (
      rollup.outputWindowSeconds !== null &&
      rollup.outputWindowSeconds >= MIN_TPS_WINDOW_SECONDS &&
      rollup.tpsOutputTokens > 0
    ) {
      agg.tps_output_tokens_sum += rollup.tpsOutputTokens;
      agg.tps_window_seconds_sum += rollup.outputWindowSeconds;
    }
  }
  agg.total_elapsed_seconds += rollup.elapsedSeconds;
}

function aggregateThroughput(agg: UsageAggregate): number | null {
  if (agg.tps_window_seconds_sum >= MIN_TPS_WINDOW_SECONDS && agg.tps_output_tokens_sum > 0) {
    return round1(agg.tps_output_tokens_sum / agg.tps_window_seconds_sum);
  }
  return average(agg.tps_sum, agg.tps_count);
}

function average(sum: number, count: number): number | null {
  if (count <= 0) return null;
  return round1(sum / count);
}

export interface UsageAnalyticsResult {
  range: UsageRange;
  generated_at_ms: number;
  totals: Record<string, unknown>;
  by_model: Array<Record<string, unknown>>;
  by_conversation: Array<Record<string, unknown>>;
  recent_runs: Array<Record<string, unknown>>;
}

export function computeUsageAnalytics(
  jobs: readonly UsageAnalyticsJob[] | Iterable<UsageAnalyticsJob>,
  options: UsageAnalyticsOptions = {},
): UsageAnalyticsResult {
  const now =
    finiteNumber(options.now_ms) ??
    finiteNumber(options.now) ??
    Date.now();
  const range = normalizeRange(options.range);
  const cutoff = rangeCutoff(range, now);
  const conversationFilter =
    typeof options.conversation_id === "string" &&
    options.conversation_id.trim()
      ? options.conversation_id.trim()
      : null;

  const rollups: JobRollup[] = [];
  for (const job of jobs) {
    if (!job || typeof job !== "object") continue;
    if (typeof job.job_id !== "string" || !job.job_id) continue;
    const startedAt = finiteNumber(job.started_at_ms);
    if (startedAt === undefined) continue;
    if (cutoff !== null && startedAt < cutoff) continue;
    if (conversationFilter !== null) {
      const convId =
        typeof job.conversation_id === "string"
          ? job.conversation_id.trim()
          : null;
      if (convId !== conversationFilter) continue;
    }
    rollups.push(buildJobRollup(job, now));
  }

  // Totals
  const totalsAgg = createAggregate();
  let activeCount = 0;
  let doneCount = 0;
  let errorCount = 0;
  let cancelledCount = 0;
  for (const rollup of rollups) {
    addToAggregate(totalsAgg, rollup);
    if (rollup.status === "queued" || rollup.status === "running") {
      activeCount += 1;
    } else if (rollup.status === "done") {
      doneCount += 1;
    } else if (rollup.status === "error") {
      errorCount += 1;
    } else if (rollup.status === "cancelled") {
      cancelledCount += 1;
    }
  }
  const totals: Record<string, unknown> = {
    job_count: totalsAgg.job_count,
    active_count: activeCount,
    done_count: doneCount,
    error_count: errorCount,
    cancelled_count: cancelledCount,
    input_tokens: totalsAgg.input_tokens,
    uncached_input_tokens: totalsAgg.uncached_input_tokens,
    prompt_tokens: totalsAgg.prompt_tokens,
    output_tokens: totalsAgg.output_tokens,
    cache_read_tokens: totalsAgg.cache_read_tokens,
    reasoning_tokens: totalsAgg.reasoning_tokens,
    total_tokens: totalsAgg.total_tokens,
    cache_hit_pct: aggregateCacheHitPct(totalsAgg),
    avg_ttft_ms: average(totalsAgg.ttft_sum, totalsAgg.ttft_count),
    median_ttft_ms: median(totalsAgg.ttft_values),
    avg_tps: aggregateThroughput(totalsAgg),
    tps_sample_count: totalsAgg.tps_count,
    ttft_sample_count: totalsAgg.ttft_count,
    total_elapsed_seconds: round2(totalsAgg.total_elapsed_seconds),
  };

  // By model
  interface ModelBucket {
    key: string;
    harness_id: string;
    backend: string;
    model: string;
    agg: UsageAggregate;
  }
  const modelBuckets = new Map<string, ModelBucket>();
  const getOrCreateModelBucket = (
    harnessId: string,
    backend: string,
    model: string,
  ): ModelBucket => {
    const key = `${harnessId}:${model}`;
    let bucket = modelBuckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        harness_id: harnessId,
        backend,
        model,
        agg: createAggregate(),
      };
      modelBuckets.set(key, bucket);
    }
    return bucket;
  };
  for (const rollup of rollups) {
    const priorAttempts = Array.isArray(rollup.job.prior_attempts)
      ? rollup.job.prior_attempts
      : [];
    const hasDifferentPriorModel = priorAttempts.some(
      (attempt) =>
        attempt &&
        (attempt.harness_id !== rollup.harnessId ||
          attempt.model !== rollup.model),
    );
    if (priorAttempts.length > 0 && hasDifferentPriorModel) {
      // Attribute failed primary attempts' tokens to their own model bucket,
      // and attribute only the final attempt's tokens + timing to the final model (Opus M3).
      for (const attempt of priorAttempts) {
        if (!attempt || !attempt.usage) continue;
        const pBucket = getOrCreateModelBucket(
          attempt.harness_id || String(attempt.backend),
          String(attempt.backend),
          attempt.model || "",
        );
        const pInput = nonNegative(attempt.usage.input_tokens);
        const pOut = nonNegative(attempt.usage.output_tokens);
        const pRawCache = nonNegative(attempt.usage.cache_read_tokens);
        const pReason = nonNegative(attempt.usage.reasoning_tokens);
        const pPrompt = computePromptTokens(String(attempt.backend), attempt.usage) ?? 0;
        const pCache = Math.min(pPrompt, pRawCache);
        const pUncached = Math.max(0, pPrompt - pCache);
        const pTotal = computeJobTotalTokens(String(attempt.backend), attempt.usage);
        pBucket.agg.input_tokens += pInput;
        pBucket.agg.uncached_input_tokens += pUncached;
        pBucket.agg.prompt_tokens += pPrompt;
        pBucket.agg.output_tokens += pOut;
        pBucket.agg.cache_read_tokens += pCache;
        pBucket.agg.reasoning_tokens += pReason;
        pBucket.agg.total_tokens += pTotal;
        pBucket.agg.prompt_denominator += pPrompt;
        pBucket.agg.cache_numerator += pCache;
      }
      const finalUsage = rollup.job.final_attempt_usage ?? null;
      const fInput = nonNegative(finalUsage?.input_tokens);
      const fOut = nonNegative(finalUsage?.output_tokens);
      const fRawCache = nonNegative(finalUsage?.cache_read_tokens);
      const fReason = nonNegative(finalUsage?.reasoning_tokens);
      const fPrompt = computePromptTokens(rollup.backend, finalUsage) ?? 0;
      const fCache = Math.min(fPrompt, fRawCache);
      const fUncached = Math.max(0, fPrompt - fCache);
      const fTotal = computeJobTotalTokens(rollup.backend, finalUsage);
      const finalRollup: JobRollup = {
        ...rollup,
        inputTokens: fInput,
        uncachedInputTokens: fUncached,
        promptTokens: fPrompt,
        outputTokens: fOut,
        tpsOutputTokens: fOut,
        cacheReadTokens: fCache,
        reasoningTokens: fReason,
        totalTokens: fTotal,
      };
      const bucket = getOrCreateModelBucket(
        rollup.harnessId,
        rollup.backend,
        rollup.model,
      );
      addToAggregate(bucket.agg, finalRollup);
    } else {
      const bucket = getOrCreateModelBucket(
        rollup.harnessId,
        rollup.backend,
        rollup.model,
      );
      addToAggregate(bucket.agg, rollup);
    }
  }
  const by_model = [...modelBuckets.values()]
    .map((bucket) => ({
      key: bucket.key,
      harness_id: bucket.harness_id,
      backend: bucket.backend,
      model: bucket.model,
      job_count: bucket.agg.job_count,
      input_tokens: bucket.agg.input_tokens,
      uncached_input_tokens: bucket.agg.uncached_input_tokens,
      prompt_tokens: bucket.agg.prompt_tokens,
      output_tokens: bucket.agg.output_tokens,
      cache_read_tokens: bucket.agg.cache_read_tokens,
      reasoning_tokens: bucket.agg.reasoning_tokens,
      total_tokens: bucket.agg.total_tokens,
      cache_hit_pct: aggregateCacheHitPct(bucket.agg),
      avg_ttft_ms: average(bucket.agg.ttft_sum, bucket.agg.ttft_count),
      avg_tps: aggregateThroughput(bucket.agg),
      total_elapsed_seconds: round2(bucket.agg.total_elapsed_seconds),
    }))
    .sort((a, b) => {
      if (b.total_tokens !== a.total_tokens) {
        return b.total_tokens - a.total_tokens;
      }
      return b.job_count - a.job_count;
    });

  // By conversation
  interface ConversationBucket {
    group_key: string;
    conversation_id: string | null;
    conversation_title: string | null;
    workdir: string | null;
    agg: UsageAggregate;
    exec_count: number;
    advisor_count: number;
    last_activity_ms: number;
    workers: JobRollup[];
  }
  const conversationBuckets = new Map<string, ConversationBucket>();
  for (const rollup of rollups) {
    const normalizedWorkdir = normalizeWorkdirForGroup(rollup.workdir);
    const groupKey = rollup.conversationId
      ? `conv:${rollup.conversationId}`
      : normalizedWorkdir
        ? `ws:${normalizedWorkdir}`
        : "unlinked";
    let bucket = conversationBuckets.get(groupKey);
    if (!bucket) {
      bucket = {
        group_key: groupKey,
        conversation_id: rollup.conversationId,
        conversation_title: rollup.conversationTitle,
        workdir: rollup.workdir,
        agg: createAggregate(),
        exec_count: 0,
        advisor_count: 0,
        last_activity_ms: rollup.lastActivityMs,
        workers: [],
      };
      conversationBuckets.set(groupKey, bucket);
    } else {
      if (!bucket.conversation_id && rollup.conversationId) {
        bucket.conversation_id = rollup.conversationId;
      }
      if (!bucket.conversation_title && rollup.conversationTitle) {
        bucket.conversation_title = rollup.conversationTitle;
      }
      if (!bucket.workdir && rollup.workdir) {
        bucket.workdir = rollup.workdir;
      }
      if (rollup.lastActivityMs > bucket.last_activity_ms) {
        bucket.last_activity_ms = rollup.lastActivityMs;
      }
    }
    if (rollup.role === "advisor") {
      bucket.advisor_count += 1;
    } else {
      bucket.exec_count += 1;
    }
    bucket.workers.push(rollup);
    addToAggregate(bucket.agg, rollup);
  }
  const by_conversation = [...conversationBuckets.values()]
    .map((bucket) => {
      const workers = [...bucket.workers]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((rollup) => ({
          job_id: rollup.jobId,
          agent_name: rollup.agentName,
          label: rollup.label,
          role: rollup.role,
          harness_id: rollup.harnessId,
          backend: rollup.backend,
          model: rollup.model,
          status: rollup.status,
          started_at_ms: rollup.startedAt,
          elapsed_seconds: rollup.elapsedSeconds,
          ttft_ms: rollup.ttftMs,
          output_tps: rollup.outputTps,
          cache_hit_pct: rollup.cacheHitPct,
          total_tokens: rollup.totalTokens,
          usage: rollup.usage,
        }));
      return {
        group_key: bucket.group_key,
        conversation_id: bucket.conversation_id,
        conversation_title: bucket.conversation_title,
        workdir: bucket.workdir,
        job_count: bucket.agg.job_count,
        exec_count: bucket.exec_count,
        advisor_count: bucket.advisor_count,
        input_tokens: bucket.agg.input_tokens,
        uncached_input_tokens: bucket.agg.uncached_input_tokens,
        prompt_tokens: bucket.agg.prompt_tokens,
        output_tokens: bucket.agg.output_tokens,
        cache_read_tokens: bucket.agg.cache_read_tokens,
        total_tokens: bucket.agg.total_tokens,
        cache_hit_pct: aggregateCacheHitPct(bucket.agg),
        avg_ttft_ms: average(bucket.agg.ttft_sum, bucket.agg.ttft_count),
        avg_tps: aggregateThroughput(bucket.agg),
        total_elapsed_seconds: round2(bucket.agg.total_elapsed_seconds),
        last_activity_ms: bucket.last_activity_ms,
        workers,
      };
    })
    .sort((a, b) => b.last_activity_ms - a.last_activity_ms);

  // Recent runs (newest first, capped)
  const recent_runs = [...rollups]
    .sort((a, b) => {
      if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
      return b.lastActivityMs - a.lastActivityMs;
    })
    .slice(0, RECENT_RUNS_LIMIT)
    .map((rollup) => ({
      job_id: rollup.jobId,
      agent_name: rollup.agentName,
      label: rollup.label,
      role: rollup.role,
      harness_id: rollup.harnessId,
      backend: rollup.backend,
      model: rollup.model,
      status: rollup.status,
      started_at_ms: rollup.startedAt,
      elapsed_seconds: rollup.elapsedSeconds,
      ttft_ms: rollup.ttftMs,
      output_tps: rollup.outputTps,
      cache_hit_pct: rollup.cacheHitPct,
      total_tokens: rollup.totalTokens,
      usage: rollup.usage,
      conversation_id: rollup.conversationId,
      conversation_title: rollup.conversationTitle,
    }));

  return {
    range,
    generated_at_ms: now,
    totals,
    by_model,
    by_conversation,
    recent_runs,
  };
}
