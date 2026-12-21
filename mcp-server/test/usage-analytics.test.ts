import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import { getToolDefinition, TOOL_DEFINITIONS } from "../src/tool-definitions.ts";
import {
  computeCacheHitPct,
  computeJobTelemetry,
  computeJobTotalTokens,
  computeUsageAnalytics,
  type UsageAnalyticsJob,
} from "../src/usage-analytics.ts";
import type { JobSnapshot } from "../src/history.ts";

async function callTool(
  server: OrchestratorServer,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  assert.ok(response && !Array.isArray(response));
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, any>;
}

test("TTFT excludes queue wait and first token is captured once running", () => {
  let now = 1_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 2 });
  const job = manager.createJob({
    prompt: "measure ttft",
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  // Queued for 4s before the worker actually starts.
  now = 5_000;
  job.status = "running";
  assert.equal(job.run_started_at_ms, 5_000);
  job.addEvent("status", "Started", "running");
  assert.equal(job.first_token_at_ms, null);

  now = 5_600;
  job.addEvent("thinking", "Thinking", "first substantive token");
  assert.equal(job.first_token_at_ms, 5_600);

  // Later substantive events never overwrite the first token timestamp.
  now = 6_000;
  job.addEvent("message", "Message", "later output");
  assert.equal(job.first_token_at_ms, 5_600);

  const summary = job.summary();
  assert.equal(summary.run_started_at_ms, 5_000);
  assert.equal(summary.first_token_at_ms, 5_600);
  assert.equal(summary.ttft_ms, 600);
});

test("TPS calculation respects the 0.25s minimum generation window", () => {
  const shortWindow = computeJobTelemetry({
    backend: "pi",
    started_at_ms: 1_000,
    run_started_at_ms: 1_000,
    first_token_at_ms: 1_250,
    finished_at_ms: 1_450, // 0.2s window -> guard
    usage: { output_tokens: 100 },
  });
  assert.equal(shortWindow.ttft_ms, 250);
  assert.equal(shortWindow.output_tps, null);

  const validWindow = computeJobTelemetry({
    backend: "pi",
    started_at_ms: 1_000,
    run_started_at_ms: 1_000,
    first_token_at_ms: 1_250,
    finished_at_ms: 1_500, // exactly 0.25s -> allowed
    usage: { output_tokens: 50 },
  });
  assert.equal(validWindow.output_tps, 200);

  const rounded = computeJobTelemetry({
    backend: "pi",
    started_at_ms: 1_000,
    run_started_at_ms: 1_000,
    first_token_at_ms: 1_300,
    finished_at_ms: 3_300, // 2s window
    usage: { output_tokens: 123 },
  });
  assert.equal(rounded.output_tps, 61.5);

  const noTokens = computeJobTelemetry({
    backend: "pi",
    started_at_ms: 1_000,
    run_started_at_ms: 1_000,
    first_token_at_ms: 1_300,
    finished_at_ms: 3_300,
    usage: { output_tokens: 0 },
  });
  assert.equal(noTokens.output_tps, null);
});

test("cache_hit_pct is provider-aware and never exceeds 100", () => {
  // Codex input_tokens is inclusive of cached tokens.
  assert.equal(
    computeCacheHitPct("codex", { input_tokens: 1000, cache_read_tokens: 800 }),
    80,
  );
  // Codex where cache reads exceed input falls back to additive denominator.
  assert.equal(
    computeCacheHitPct("codex", { input_tokens: 500, cache_read_tokens: 800 }),
    61.5,
  );
  // Gemini and Copilot share the inclusive convention.
  assert.equal(
    computeCacheHitPct("gemini", { input_tokens: 1000, cache_read_tokens: 250 }),
    25,
  );
  assert.equal(
    computeCacheHitPct("copilot", { input_tokens: 1000, cache_read_tokens: 1000 }),
    100,
  );
  // Claude/Pi/DSH are additive.
  assert.equal(
    computeCacheHitPct("claude", { input_tokens: 500, cache_read_tokens: 800 }),
    61.5,
  );
  assert.equal(
    computeCacheHitPct("pi", { input_tokens: 1000, cache_read_tokens: 200 }),
    16.7,
  );
  assert.equal(
    computeCacheHitPct("dsh", { input_tokens: 0, cache_read_tokens: 100 }),
    100,
  );
  // Missing cache reads or zero denominator -> null.
  assert.equal(computeCacheHitPct("claude", { input_tokens: 1000 }), null);
  assert.equal(computeCacheHitPct("claude", { input_tokens: 0 }), null);
  assert.equal(
    computeCacheHitPct("claude", { input_tokens: 1000, cache_read_tokens: 0 }),
    null,
  );

  // Derived job telemetry exposes the same percentage.
  const telemetry = computeJobTelemetry({
    backend: "codex",
    started_at_ms: 0,
    run_started_at_ms: 0,
    first_token_at_ms: 500,
    finished_at_ms: 1_500,
    usage: { input_tokens: 1000, cache_read_tokens: 800, output_tokens: 10 },
  });
  assert.equal(telemetry.cache_hit_pct, 80);
});

test("total_tokens avoids double-counting cached Codex tokens", () => {
  assert.equal(
    computeJobTotalTokens("codex", {
      input_tokens: 1000,
      cache_read_tokens: 800,
      output_tokens: 100,
    }),
    1100,
  );
  assert.equal(
    computeJobTotalTokens("claude", {
      input_tokens: 1000,
      cache_read_tokens: 800,
      output_tokens: 100,
    }),
    1900,
  );
  assert.equal(
    computeJobTotalTokens("codex", {
      input_tokens: 1000,
      cache_read_tokens: 800,
      output_tokens: 100,
      total_tokens: 4321,
    }),
    4321,
  );
});

test("legacy history snapshots hydrate without first_token_at_ms and derive TTFT from events", () => {
  const now = 100_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 1 });
  const legacy: JobSnapshot = {
    job_id: "legacy-ttft",
    label: null,
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    status: "done",
    workdir: null,
    worktree: null,
    session_id: null,
    prompt_preview: "legacy",
    started_at_ms: 5_000,
    finished_at_ms: 7_000,
    elapsed_seconds: 2,
    event_count: 2,
    last_activity: "Completed",
    usage: { input_tokens: 100, output_tokens: 20 },
    prompt: "legacy prompt",
    final_output: "legacy output",
    error: null,
    events: [
      { seq: 1, ts_ms: 5_100, kind: "status", title: "Started", text: "" },
      { seq: 2, ts_ms: 5_600, kind: "message", title: "Message", text: "hi" },
    ],
  };
  const unreachable: JobSnapshot = {
    ...legacy,
    job_id: "legacy-negative",
    events: [{ seq: 1, ts_ms: 4_000, kind: "message", title: "Message", text: "early" }],
  };
  const unreasonable: JobSnapshot = {
    ...legacy,
    job_id: "legacy-unreasonable",
    events: [{ seq: 1, ts_ms: 999_999, kind: "message", title: "Message", text: "late" }],
  };
  const loaded = manager.loadHistory([legacy, unreachable, unreasonable]);
  assert.equal(loaded, 3);

  const hydrated = manager.get("legacy-ttft")!;
  assert.equal(hydrated.run_started_at_ms, null);
  assert.equal(hydrated.first_token_at_ms, null);
  const summary = hydrated.summary();
  assert.equal(summary.ttft_ms, 600);
  // output_tps uses the derived first-token timestamp (7000 - 5600 = 1.4s).
  assert.equal(summary.output_tps, 14.3);

  assert.equal(manager.get("legacy-negative")!.summary().ttft_ms, null);
  assert.equal(manager.get("legacy-unreasonable")!.summary().ttft_ms, null);

  // Head-truncated legacy history (events.slice(-50)) must NOT fabricate TTFT
  // from event #68 or inflate TPS with a shrunken tail window.
  const truncated: JobSnapshot = {
    ...legacy,
    job_id: "legacy-truncated",
    started_at_ms: 0,
    finished_at_ms: 100_000,
    elapsed_seconds: 100,
    event_count: 117,
    usage: { input_tokens: 1000, output_tokens: 500 },
    events: [
      { seq: 68, ts_ms: 80_000, kind: "tool_call", title: "Tool call: edit", text: "{}" },
      { seq: 69, ts_ms: 95_000, kind: "message", title: "Message", text: "done" },
    ],
  };
  assert.equal(manager.loadHistory([truncated]), 1);
  const truncSummary = manager.get("legacy-truncated")!.summary();
  assert.equal(truncSummary.ttft_ms, null);
  assert.equal(truncSummary.output_tps, null);
});

test("generation_ms excludes tool execution pauses for accurate LLM TPS", () => {
  let now = 10_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "run tests",
    label: "gen-tps",
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: "high",
    workdir: null,
    worktree: null,
  });
  job.status = "running";
  // Turn 1: 1s TTFT, 2s LLM generation
  now = 11_000;
  job.markFirstToken();
  now = 13_000;
  job.markGenerationEnd();
  // Tool execution (e.g. npm test) takes 30s — must NOT dilute TPS
  now = 43_000;
  // Turn 2: 3s LLM generation
  job.markGenerationStart();
  now = 46_000;
  job.markGenerationEnd();
  job.finished_at_ms = 46_000;
  job.status = "done";
  job.setUsage({ input_tokens: 1000, output_tokens: 500, cache_read_tokens: 4000 });

  const summary = job.summary(46_000);
  // Active generation = 2s + 3s = 5s -> 500 / 5 = 100 tok/s (not 500 / 35 = 14.3 tok/s)
  assert.equal(summary.generation_ms, 5_000);
  assert.equal(summary.ttft_ms, 1_000);
  assert.equal(summary.output_tps, 100);
});

test("beginNewAttempt resets per-attempt timing and preserves failed-attempt usage", () => {
  let now = 10_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "retry telemetry",
    label: "retry",
    backend: "pi",
    harness_id: "pi",
    model: "magpie/deepseek-flash",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  now = 11_000;
  job.status = "running";
  now = 11_400;
  job.addEvent("message", "Message", "first attempt");
  job.setUsage({
    input_tokens: 100,
    cache_read_tokens: 50,
    output_tokens: 20,
    total_tokens: 170,
  });
  assert.equal(job.run_started_at_ms, 11_000);
  assert.equal(job.first_token_at_ms, 11_400);

  now = 20_000;
  job.beginNewAttempt(now);
  assert.equal(job.run_started_at_ms, 20_000);
  assert.equal(job.first_token_at_ms, null);
  assert.deepEqual(job.usage, {
    input_tokens: 100,
    cache_read_tokens: 50,
    output_tokens: 20,
    total_tokens: 170,
  });

  now = 20_250;
  job.markFirstToken();
  assert.equal(job.first_token_at_ms, 20_250);
  // Parser reports running totals for the current attempt: replace it rather
  // than adding on top of itself, while retaining committed failed-attempt usage.
  job.setUsage({
    input_tokens: 10,
    cache_read_tokens: 5,
    output_tokens: 2,
    total_tokens: 17,
  });
  job.setUsage({
    input_tokens: 30,
    cache_read_tokens: 15,
    output_tokens: 7,
    total_tokens: 52,
  });
  assert.deepEqual(job.usage, {
    input_tokens: 130,
    cache_read_tokens: 65,
    output_tokens: 27,
    total_tokens: 222,
  });
  const summary = job.summary();
  assert.equal(summary.run_started_at_ms, 20_000);
  assert.equal(summary.first_token_at_ms, 20_250);
  assert.equal(summary.ttft_ms, 250);

  // A further retry/failure commits the accumulated total without double-counting.
  now = 30_000;
  job.beginNewAttempt(now);
  job.setUsage({ input_tokens: 5, output_tokens: 1, total_tokens: 6 });
  assert.equal(job.usage?.total_tokens, 228);
});

test("historySnapshot persists run_started_at_ms and first_token_at_ms round-trip", () => {
  let now = 10_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 1 });
  const job = manager.createJob({
    prompt: "persist telemetry",
    label: "persist",
    backend: "codex",
    harness_id: "codex",
    model: "gpt-5",
    reasoning_effort: null,
    workdir: null,
    worktree: null,
  });
  now = 12_000;
  job.status = "running";
  now = 12_400;
  job.addEvent("thinking", "Thinking", "token");
  now = 13_400;
  job.status = "done";
  job.finished_at_ms = 13_400;
  job.setUsage({
    input_tokens: 1000,
    cache_read_tokens: 800,
    output_tokens: 100,
  });

  const snapshot = job.historySnapshot();
  assert.equal(snapshot.run_started_at_ms, 12_000);
  assert.equal(snapshot.first_token_at_ms, 12_400);

  const restoredManager = new JobManager({
    now: () => 99_999,
    env: {},
    maxWorkers: 1,
  });
  assert.equal(restoredManager.loadHistory([snapshot]), 1);
  const restored = restoredManager.get(job.job_id)!;
  assert.equal(restored.run_started_at_ms, 12_000);
  assert.equal(restored.first_token_at_ms, 12_400);
  const restoredSummary = restored.summary();
  assert.equal(restoredSummary.ttft_ms, 400);
  assert.equal(restoredSummary.output_tps, 100);
  assert.equal(restoredSummary.cache_hit_pct, 80);
});

function analyticsJob(
  patch: Partial<UsageAnalyticsJob> & { job_id: string; started_at_ms: number },
): UsageAnalyticsJob {
  return {
    backend: "pi",
    harness_id: "pi",
    model: "model-a",
    status: "done",
    label: null,
    agent_name: null,
    role: null,
    workdir: null,
    conversation_id: null,
    conversation_title: null,
    usage: null,
    ...patch,
  };
}

test("range filtering supports 24h, 7d, 30d, and all", () => {
  const now = 1_000_000_000;
  const hour = 60 * 60 * 1000;
  const jobs: UsageAnalyticsJob[] = [
    analyticsJob({ job_id: "recent", started_at_ms: now - 2 * hour }),
    analyticsJob({ job_id: "days3", started_at_ms: now - 3 * 24 * hour }),
    analyticsJob({ job_id: "days20", started_at_ms: now - 20 * 24 * hour }),
    analyticsJob({ job_id: "old", started_at_ms: now - 60 * 24 * hour }),
  ];
  const idsFor = (range: string) =>
    computeUsageAnalytics(jobs, { range, now }).recent_runs.map(
      (entry) => entry.job_id,
    );

  assert.deepEqual(idsFor("24h"), ["recent"]);
  assert.deepEqual(idsFor("7d"), ["recent", "days3"]);
  assert.deepEqual(idsFor("30d"), ["recent", "days3", "days20"]);
  assert.deepEqual(idsFor("all"), ["recent", "days3", "days20", "old"]);

  const defaultRange = computeUsageAnalytics(jobs, { now });
  assert.equal(defaultRange.range, "all");
  assert.equal(defaultRange.totals.job_count, 4);
});

test("computeUsageAnalytics aggregates totals, by_model, by_conversation, and recent_runs", () => {
  const now = 1_000_000_000;
  const jobs: UsageAnalyticsJob[] = [
    analyticsJob({
      job_id: "job-a",
      agent_name: "Worker A",
      role: "execution",
      backend: "codex",
      harness_id: "codex",
      model: "gpt-5",
      status: "done",
      started_at_ms: now - 10_000,
      run_started_at_ms: now - 9_000,
      first_token_at_ms: now - 8_600,
      finished_at_ms: now - 7_600,
      workdir: "C:\\repo\\alpha",
      conversation_id: "conv-1",
      conversation_title: "Alpha Chat",
      usage: { input_tokens: 1000, cache_read_tokens: 800, output_tokens: 100 },
    }),
    analyticsJob({
      job_id: "job-b",
      agent_name: "Advisor B",
      role: "advisor",
      backend: "claude",
      harness_id: "claude",
      model: "sonnet",
      status: "done",
      started_at_ms: now - 20_000,
      run_started_at_ms: now - 19_000,
      first_token_at_ms: now - 18_500,
      finished_at_ms: now - 17_500,
      workdir: "/repo/beta",
      conversation_id: "conv-2",
      conversation_title: "Beta Chat",
      usage: { input_tokens: 1000, cache_read_tokens: 500, output_tokens: 50 },
    }),
    analyticsJob({
      job_id: "job-c",
      agent_name: "Worker C",
      role: "execution",
      backend: "codex",
      harness_id: "codex",
      model: "gpt-5",
      status: "error",
      started_at_ms: now - 30_000,
      finished_at_ms: now - 25_000,
      workdir: "C:\\repo\\alpha",
      conversation_id: "conv-1",
      conversation_title: "Alpha Chat",
      usage: { input_tokens: 500, cache_read_tokens: 100, output_tokens: 0 },
    }),
  ];

  const analytics = computeUsageAnalytics(jobs, { now });
  assert.equal(analytics.range, "all");
  assert.equal(analytics.generated_at_ms, now);

  const totals = analytics.totals as Record<string, any>;
  assert.equal(totals.job_count, 3);
  assert.equal(totals.active_count, 0);
  assert.equal(totals.done_count, 2);
  assert.equal(totals.error_count, 1);
  assert.equal(totals.cancelled_count, 0);
  assert.equal(totals.input_tokens, 2500);
  assert.equal(totals.output_tokens, 150);
  assert.equal(totals.cache_read_tokens, 1400);
  assert.equal(totals.reasoning_tokens, 0);
  // Codex jobs: 1000 + 500 prompt tokens; Claude job: 1000 + 500.
  assert.equal(totals.total_tokens, 3150);
  assert.equal(totals.cache_hit_pct, 46.7);
  assert.equal(totals.ttft_sample_count, 2);
  assert.equal(totals.avg_ttft_ms, 450);
  assert.equal(totals.median_ttft_ms, 450);
  assert.equal(totals.tps_sample_count, 2);
  assert.equal(totals.avg_tps, 75);
  assert.equal(totals.total_elapsed_seconds, 9.9);

  assert.equal(analytics.by_model.length, 2);
  const codex = analytics.by_model[0] as Record<string, any>;
  assert.equal(codex.key, "codex:gpt-5");
  assert.equal(codex.job_count, 2);
  assert.equal(codex.total_tokens, 1600);
  assert.equal(codex.cache_hit_pct, 60);
  assert.equal(codex.avg_ttft_ms, 400);
  assert.equal(codex.avg_tps, 100);
  const claude = analytics.by_model[1] as Record<string, any>;
  assert.equal(claude.key, "claude:sonnet");
  assert.equal(claude.total_tokens, 1550);
  assert.equal(claude.cache_hit_pct, 33.3);

  assert.equal(analytics.by_conversation.length, 2);
  const conv1 = analytics.by_conversation[0] as Record<string, any>;
  assert.equal(conv1.group_key, "conv:conv-1");
  assert.equal(conv1.conversation_id, "conv-1");
  assert.equal(conv1.conversation_title, "Alpha Chat");
  assert.equal(conv1.job_count, 2);
  assert.equal(conv1.exec_count, 2);
  assert.equal(conv1.advisor_count, 0);
  assert.equal(conv1.total_tokens, 1600);
  assert.equal(conv1.cache_hit_pct, 60);
  assert.equal(conv1.last_activity_ms, now - 7_600);
  assert.equal(conv1.workers.length, 2);
  assert.equal(conv1.workers[0].job_id, "job-a");
  assert.equal(conv1.workers[0].total_tokens, 1100);
  assert.equal(conv1.workers[1].total_tokens, 500);
  const conv2 = analytics.by_conversation[1] as Record<string, any>;
  assert.equal(conv2.workers[0].total_tokens, 1550);
  assert.equal(conv2.group_key, "conv:conv-2");
  assert.equal(conv2.exec_count, 0);
  assert.equal(conv2.advisor_count, 1);

  assert.deepEqual(
    analytics.recent_runs.map((entry) => entry.job_id),
    ["job-a", "job-b", "job-c"],
  );
  const recentFirst = analytics.recent_runs[0] as Record<string, any>;
  assert.equal(recentFirst.conversation_id, "conv-1");
  assert.equal(recentFirst.conversation_title, "Alpha Chat");
  assert.equal(recentFirst.ttft_ms, 400);
  assert.equal(recentFirst.output_tps, 100);
  assert.equal(recentFirst.cache_hit_pct, 80);
  assert.equal(recentFirst.total_tokens, 1100);
  assert.equal((analytics.recent_runs[1] as Record<string, any>).total_tokens, 1550);

  // Conversation filter narrows all sections.
  const filtered = computeUsageAnalytics(jobs, {
    now,
    conversation_id: "conv-2",
  });
  assert.equal(filtered.totals.job_count, 1);
  assert.equal((filtered.totals as Record<string, any>).total_tokens, 1550);
  assert.equal(filtered.by_model.length, 1);
  assert.equal(filtered.by_conversation.length, 1);
  assert.equal(filtered.recent_runs.length, 1);
});

test("app_usage_analytics is app-only and works via RPC", async () => {
  const definition = getToolDefinition("app_usage_analytics");
  assert.ok(definition);
  const meta = definition._meta as Record<string, any>;
  assert.deepEqual(meta.ui.visibility, ["app"]);
  assert.ok(TOOL_DEFINITIONS.some((tool) => tool.name === "app_usage_analytics"));

  let now = 500_000;
  const manager = new JobManager({ now: () => now, env: {}, maxWorkers: 2 });
  const server = new OrchestratorServer({
    env: { ...process.env },
    manager,
    disableHistory: true,
  });
  try {
    const job = manager.createJob({
      prompt: "usage job",
      label: null,
      backend: "codex",
      harness_id: "codex",
      model: "gpt-5",
      reasoning_effort: null,
      workdir: null,
      worktree: null,
      conversation_id: "conv-rpc",
      conversation_title: "RPC Conversation",
      role: "execution",
      agent_name: "RPC Worker",
    });
    now = 501_000;
    job.status = "running";
    now = 501_500;
    job.addEvent("message", "Message", "hello");
    now = 502_500;
    job.status = "done";
    job.finished_at_ms = 502_500;
    job.setUsage({
      input_tokens: 1000,
      cache_read_tokens: 800,
      output_tokens: 100,
    });

    const result = await callTool(server, 1, "app_usage_analytics", {});
    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as Record<string, any>;
    assert.equal(structured.range, "all");
    assert.equal(structured.generated_at_ms, 502_500);
    assert.equal(structured.totals.job_count, 1);
    assert.equal(structured.totals.cache_hit_pct, 80);
    assert.equal(structured.totals.avg_ttft_ms, 500);
    assert.equal(structured.totals.avg_tps, 100);
    assert.equal(structured.by_model[0].key, "codex:gpt-5");
    assert.equal(structured.by_conversation[0].conversation_id, "conv-rpc");
    assert.equal(structured.by_conversation[0].workers[0].job_id, job.job_id);
    assert.equal(structured.by_conversation[0].workers[0].total_tokens, 1100);
    assert.equal(structured.recent_runs[0].job_id, job.job_id);
    assert.equal(structured.recent_runs[0].total_tokens, 1100);

    const filtered = await callTool(server, 2, "app_usage_analytics", {
      range: "all",
      conversation_id: "conv-rpc",
    });
    assert.equal(filtered.structuredContent.totals.job_count, 1);

    const emptyRange = await callTool(server, 3, "app_usage_analytics", {
      range: "24h",
      conversation_id: "missing",
    });
    assert.equal(emptyRange.structuredContent.totals.job_count, 0);
    assert.equal(emptyRange.structuredContent.totals.avg_ttft_ms, null);
    assert.equal(emptyRange.structuredContent.totals.avg_tps, null);
    assert.equal(emptyRange.structuredContent.totals.cache_hit_pct, null);

    const invalid = await callTool(server, 4, "app_usage_analytics", {
      range: "bogus",
    });
    assert.equal(invalid.isError, true);
  } finally {
    server.shutdown();
  }
});
