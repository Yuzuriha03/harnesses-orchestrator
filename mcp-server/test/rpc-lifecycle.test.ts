import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrchestratorServer } from "../src/server.ts";
import { JobManager } from "../src/jobs.ts";
import {
  MONITOR_MIME,
  MONITOR_URI,
  SERVER_INFO,
  WORKER_CARD_URI,
} from "../src/config.ts";
import { TOOL_DEFINITIONS } from "../src/tool-definitions.ts";
import type { JsonRpcResponse } from "../src/types.ts";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function asResponse(value: JsonRpcResponse | JsonRpcResponse[] | null): JsonRpcResponse {
  assert.ok(value, "expected a response");
  assert.ok(!Array.isArray(value), "expected a single response");
  return value;
}

async function rpc(
  server: OrchestratorServer,
  id: number,
  method: string,
  params?: unknown,
): Promise<JsonRpcResponse> {
  const response = await server.handleMessage({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });
  return asResponse(response);
}

test("JSON-RPC lifecycle: initialize, initialized notification, ping", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  try {
    const init = await rpc(server, 1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.id, 1);
    assert.equal(init.error, undefined);
    const result = init.result as Record<string, unknown>;
    assert.equal(result.protocolVersion, "2024-11-05");
    assert.equal((result.serverInfo as Record<string, unknown>).name, "harnesses-orchestrator");
    assert.equal(
      (result.serverInfo as Record<string, unknown>).version,
      SERVER_INFO.version,
    );
    const capabilities = result.capabilities as Record<string, unknown>;
    assert.ok(capabilities.tools);
    assert.ok(capabilities.resources);

    const notification = await server.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notification, null);

    const ping = await rpc(server, 2, "ping");
    assert.deepEqual(ping.result, {});

    const unknown = await rpc(server, 3, "no/such/method");
    assert.equal(unknown.error?.code, -32601);
  } finally {
    server.shutdown();
  }
});

test("tools/list exposes action tool names, titles/annotations, OpenMonitor entrypoints, and app-only visibility", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  try {
    const response = await rpc(server, 1, "tools/list");
    const tools = (response.result as { tools: Array<Record<string, unknown>> }).tools;
    assert.equal(tools.length, TOOL_DEFINITIONS.length);

    const names = tools.map((tool) => tool.name);
    for (const expected of [
      "RunTask",
      "StartTask",
      "CheckTasks",
      "WaitTasks",
      "ResumeTask",
      "SteerTask",
      "CancelTask",
      "ListHarnesses",
      "OpenMonitor",
      "app_list_jobs",
      "app_get_job",
      "app_cancel_job",
      "app_clear_finished",
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    for (const legacy of [
      "worker_exec",
      "worker_start",
      "worker_status",
      "worker_wait",
      "worker_resume",
      "worker_steer",
      "worker_cancel",
      "worker_list_harnesses",
      "open_monitor",
    ]) {
      assert.ok(!names.includes(legacy), `legacy alias should not be listed: ${legacy}`);
    }

    const expectedMeta: Record<string, { title: string; annotations: Record<string, unknown> }> = {
      RunTask: {
        title: "Run task",
        annotations: {
          title: "Run task",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      StartTask: {
        title: "Start background task",
        annotations: {
          title: "Start background task",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      WaitTasks: {
        title: "Wait for tasks",
        annotations: {
          title: "Wait for tasks",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      CheckTasks: {
        title: "Check task status",
        annotations: {
          title: "Check task status",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      ResumeTask: {
        title: "Resume task",
        annotations: {
          title: "Resume task",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      SteerTask: {
        title: "Steer task",
        annotations: {
          title: "Steer task",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      CancelTask: {
        title: "Cancel task",
        annotations: {
          title: "Cancel task",
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      ListHarnesses: {
        title: "List harnesses & policy",
        annotations: {
          title: "List harnesses & policy",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      OpenMonitor: {
        title: "Open Workers Monitor",
        annotations: {
          title: "Open Workers Monitor",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
    };
    for (const [name, meta] of Object.entries(expectedMeta)) {
      const tool = tools.find((entry) => entry.name === name);
      assert.ok(tool, `missing tool ${name}`);
      assert.equal(tool.title, meta.title);
      assert.deepEqual(tool.annotations, meta.annotations);
    }

    const openMonitor = tools.find((tool) => tool.name === "OpenMonitor");
    assert.ok(openMonitor);
    const meta = openMonitor._meta as Record<string, any>;
    assert.equal(meta.ui.resourceUri, MONITOR_URI);
    const entrypoints = meta["com.google.antigravity/ui"].entrypoints as Array<
      Record<string, unknown>
    >;
    assert.equal(entrypoints.length, 2);
    assert.ok(entrypoints.some((entry) => entry.type === "aux_pane"));
    assert.ok(entrypoints.some((entry) => entry.type === "global"));
    assert.equal(
      (openMonitor.inputSchema as Record<string, unknown>).type,
      "object",
    );

    for (const inlineTool of ["RunTask", "StartTask", "ResumeTask"]) {
      const tool = tools.find((entry) => entry.name === inlineTool);
      assert.ok(tool, `missing ${inlineTool}`);
      const inlineMeta = tool._meta as Record<string, any>;
      assert.equal(inlineMeta?.ui?.resourceUri, WORKER_CARD_URI);
      assert.equal(inlineMeta?.["com.google.antigravity/ui"], undefined);
    }

    for (const appTool of [
      "app_list_jobs",
      "app_get_job",
      "app_cancel_job",
      "app_clear_finished",
      "app_select_job",
    ]) {
      const tool = tools.find((entry) => entry.name === appTool);
      assert.ok(tool, `missing ${appTool}`);
      const toolMeta = tool._meta as Record<string, any>;
      assert.deepEqual(toolMeta.ui.visibility, ["app"]);
    }
  } finally {
    server.shutdown();
  }
});

test("resources/list and resources/read return monitor and inline worker card resources", async () => {
  const dir = tmpDir("harnesses-html-");
  const html = "<!doctype html><title>Custom Monitor</title><p>marker-123</p>";
  const cardHtml = "<!doctype html><title>Custom Card</title><p>card-456</p>";
  const htmlPath = path.join(dir, "custom.html");
  const cardPath = path.join(dir, "card.html");
  fs.writeFileSync(htmlPath, html, "utf8");
  fs.writeFileSync(cardPath, cardHtml, "utf8");
  const server = new OrchestratorServer({
    env: {
      ...process.env,
      HARNESSES_APP_HTML: htmlPath,
      HARNESSES_CARD_HTML: cardPath,
    },
  });
  try {
    const list = await rpc(server, 1, "resources/list");
    const resources = (list.result as { resources: Array<Record<string, any>> })
      .resources;
    assert.equal(resources.length, 2);
    const descriptor = resources.find((r) => r.uri === MONITOR_URI);
    assert.ok(descriptor, "missing monitor resource");
    assert.equal(descriptor.mimeType, MONITOR_MIME);
    assert.equal(descriptor._meta.ui.prefersBorder, false);

    const cardDescriptor = resources.find((r) => r.uri === WORKER_CARD_URI);
    assert.ok(cardDescriptor, "missing worker card resource");
    assert.equal(cardDescriptor.mimeType, MONITOR_MIME);
    assert.equal(cardDescriptor._meta.ui.prefersBorder, false);
    assert.equal(cardDescriptor._meta["com.google.antigravity/ui"].scrollable, false);

    const read = await rpc(server, 2, "resources/read", { uri: MONITOR_URI });
    const readResult = read.result as Record<string, any>;
    assert.equal(readResult.contents.length, 1);
    const content = readResult.contents[0];
    assert.equal(content.uri, MONITOR_URI);
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(content._meta, {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
      },
    });
    assert.equal(content.text, html);

    const readCard = await rpc(server, 20, "resources/read", { uri: WORKER_CARD_URI });
    const readCardResult = readCard.result as Record<string, any>;
    assert.equal(readCardResult.contents.length, 1);
    const cardContent = readCardResult.contents[0];
    assert.equal(cardContent.uri, WORKER_CARD_URI);
    assert.equal(cardContent.mimeType, MONITOR_MIME);
    assert.deepEqual(cardContent._meta, {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [] },
      },
      "com.google.antigravity/ui": { scrollable: false },
    });
    assert.equal(cardContent.text, cardHtml);

    const dynamicHtml = "<!doctype html><title>Changed</title>";
    fs.writeFileSync(htmlPath, dynamicHtml, "utf8");
    const readAgain = await rpc(server, 3, "resources/read", { uri: MONITOR_URI });
    assert.equal(
      (readAgain.result as Record<string, any>).contents[0].text,
      dynamicHtml,
    );

    const missing = await rpc(server, 4, "resources/read", {
      uri: "ui://harnesses-orchestrator/missing.html",
    });
    assert.ok(missing.error);
    assert.equal(missing.error?.code, -32002);
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("app_select_job updates focus_job_id and focus_seq in app_list_jobs and OpenMonitor", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  try {
    const before = await rpc(server, 1, "tools/call", {
      name: "app_list_jobs",
      arguments: {},
    });
    const beforeSc = (before.result as Record<string, any>).structuredContent;
    assert.equal(beforeSc.focus_job_id, null);
    assert.equal(beforeSc.focus_seq, 0);

    const sel = await rpc(server, 2, "tools/call", {
      name: "app_select_job",
      arguments: { job_id: "job-abc-123" },
    });
    const selSc = (sel.result as Record<string, any>).structuredContent;
    assert.equal(selSc.ok, true);
    assert.equal(selSc.focus_job_id, "job-abc-123");
    assert.equal(selSc.focus_seq, 1);

    const after = await rpc(server, 3, "tools/call", {
      name: "app_list_jobs",
      arguments: {},
    });
    const afterSc = (after.result as Record<string, any>).structuredContent;
    assert.equal(afterSc.focus_job_id, "job-abc-123");
    assert.equal(afterSc.focus_seq, 1);

    const mon = await rpc(server, 4, "tools/call", {
      name: "OpenMonitor",
      arguments: {},
    });
    const monSc = (mon.result as Record<string, any>).structuredContent;
    assert.equal(monSc.focus_job_id, "job-abc-123");
    assert.equal(monSc.focus_seq, 1);
  } finally {
    server.shutdown();
  }
});

test("resources/read falls back to scriptDir/../ui/monitor.html", async () => {
  const dir = tmpDir("harnesses-scriptdir-");
  const binDir = path.join(dir, "bin");
  const uiDir = path.join(dir, "ui");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(uiDir, { recursive: true });
  fs.writeFileSync(path.join(uiDir, "monitor.html"), "<html>from-script-dir</html>", "utf8");
  const env = { ...process.env };
  delete env.HARNESSES_APP_HTML;
  const server = new OrchestratorServer({ env, scriptDir: binDir });
  try {
    const read = await rpc(server, 1, "resources/read", { uri: MONITOR_URI });
    const content = (read.result as Record<string, any>).contents[0];
    assert.equal(content.text, "<html>from-script-dir</html>");
  } finally {
    server.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenMonitor works with {} and returns content + structuredContent.jobs", async () => {
  const server = new OrchestratorServer({
    env: { ...process.env },
    disableHistory: true,
  });
  try {
    const response = await rpc(server, 1, "tools/call", {
      name: "OpenMonitor",
      arguments: {},
    });
    assert.equal(response.error, undefined);
    const result = response.result as Record<string, any>;
    assert.ok(Array.isArray(result.content));
    assert.equal(result.content[0].type, "text");
    assert.equal(typeof result.content[0].text, "string");
    assert.ok(result.structuredContent);
    assert.ok(Array.isArray(result.structuredContent.jobs));
    assert.equal(result.structuredContent.jobs.length, 0);
    assert.notEqual(result.isError, true);
  } finally {
    server.shutdown();
  }
});

test("app-only tools: list, get with since_seq, cancel, and clear finished", async () => {
  let now = 1_000_000;
  const server = new OrchestratorServer({
    env: { ...process.env },
    manager: new JobManager({
      now: () => now,
      env: { ...process.env },
    }),
  });
  try {
    const manager = server.manager;
    const job = manager.createJob({
      prompt: "Inspect the repository",
      label: "repo-check",
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: "high",
      workdir: "/tmp/project",
      worktree: null,
    });
    job.addEvent("thinking", "Thinking", "Let me look around.");
    job.addEvent("message", "Assistant message", "Done looking.");
    job.session_id = "sess-abc";

    const list = await rpc(server, 1, "tools/call", {
      name: "app_list_jobs",
      arguments: {},
    });
    const listResult = list.result as Record<string, any>;
    assert.equal(listResult.structuredContent.jobs.length, 1);
    assert.equal(listResult.structuredContent.jobs[0].job_id, job.job_id);
    assert.equal(listResult.structuredContent.jobs[0].last_activity.includes("Done looking."), true);

    const all = await rpc(server, 2, "tools/call", {
      name: "app_get_job",
      arguments: { job_id: job.job_id },
    });
    const allResult = all.result as Record<string, any>;
    assert.equal(allResult.structuredContent.job.job_id, job.job_id);
    assert.equal(allResult.structuredContent.job.prompt, "Inspect the repository");
    assert.equal(allResult.structuredContent.job.session_id, "sess-abc");
    assert.equal(allResult.structuredContent.events.length, 3);
    assert.equal(allResult.structuredContent.next_seq, 3);

    const incremental = await rpc(server, 3, "tools/call", {
      name: "app_get_job",
      arguments: { job_id: job.job_id, since_seq: 1 },
    });
    const incResult = incremental.result as Record<string, any>;
    assert.deepEqual(
      incResult.structuredContent.events.map((event: any) => event.seq),
      [2, 3],
    );
    assert.equal(incResult.structuredContent.next_seq, 3);

    const missing = await rpc(server, 4, "tools/call", {
      name: "app_get_job",
      arguments: { job_id: "does-not-exist" },
    });
    assert.equal((missing.result as Record<string, any>).isError, true);

    now += 5000;
    const cancel = await rpc(server, 5, "tools/call", {
      name: "app_cancel_job",
      arguments: { job_id: job.job_id },
    });
    const cancelResult = cancel.result as Record<string, any>;
    assert.equal(cancelResult.structuredContent.cancelled, true);
    assert.equal(cancelResult.structuredContent.status, "cancelled");
    assert.equal(job.status, "cancelled");

    const cancelAgain = await rpc(server, 6, "tools/call", {
      name: "app_cancel_job",
      arguments: { job_id: job.job_id },
    });
    const cancelAgainResult = cancelAgain.result as Record<string, any>;
    assert.equal(cancelAgainResult.structuredContent.cancelled, false);
    assert.equal(cancelAgainResult.structuredContent.status, "cancelled");

    const active = manager.createJob({
      prompt: "Still queued",
      label: null,
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: "high",
      workdir: null,
      worktree: null,
    });

    const cleared = await rpc(server, 7, "tools/call", {
      name: "app_clear_finished",
      arguments: {},
    });
    const clearedResult = cleared.result as Record<string, any>;
    assert.equal(clearedResult.structuredContent.removed, 1);
    assert.equal(manager.get(job.job_id), undefined);
    assert.ok(manager.get(active.job_id));
  } finally {
    server.shutdown();
  }
});

test("CheckTasks and WaitTasks handle tracked and missing jobs", async () => {
  let now = 500;
  const manager = new JobManager({ now: () => now, env: { ...process.env } });
  const server = new OrchestratorServer({
    env: { ...process.env },
    manager,
  });
  try {
    const job = manager.createJob({
      prompt: "quick task",
      label: "quick",
      backend: "pi",
      model: "magpie/deepseek-flash",
      reasoning_effort: "low",
      workdir: null,
      worktree: null,
    });
    job.status = "done";
    job.finished_at_ms = now + 1500;
    job.final_output = "Task output";
    job.session_id = "s-42";
    job.worktree = "/tmp/wt-42";

    const status = await rpc(server, 1, "tools/call", {
      name: "CheckTasks",
      arguments: {},
    });
    assert.equal((status.result as Record<string, any>).structuredContent.jobs.length, 1);

    const filtered = await rpc(server, 2, "tools/call", {
      name: "CheckTasks",
      arguments: { job_ids: [job.job_id, "nope"] },
    });
    const filteredResult = filtered.result as Record<string, any>;
    assert.equal(filteredResult.structuredContent.jobs.length, 1);
    assert.deepEqual(filteredResult.structuredContent.missing, ["nope"]);

    const wait = await rpc(server, 3, "tools/call", {
      name: "WaitTasks",
      arguments: { job_ids: [job.job_id, "missing-id"], timeout_seconds: 1 },
    });
    const waitResult = wait.result as Record<string, any>;
    assert.equal(waitResult.isError, undefined);
    assert.equal(waitResult.structuredContent.timed_out, false);
    assert.ok(waitResult.content[0].text.includes("Task output"));
    assert.ok(waitResult.content[0].text.includes("[session_id: s-42]"));
    assert.ok(waitResult.content[0].text.includes("[worktree: /tmp/wt-42]"));
    assert.ok(waitResult.content[0].text.includes("missing-id"));
  } finally {
    server.shutdown();
  }
});

test("unknown tools and invalid arguments return protocol/tool errors", async () => {
  const server = new OrchestratorServer({ env: { ...process.env } });
  try {
    const unknown = await rpc(server, 1, "tools/call", {
      name: "not_a_tool",
      arguments: {},
    });
    assert.equal(unknown.error?.code, -32602);

    const invalid = await rpc(server, 2, "tools/call", {
      name: "app_get_job",
      arguments: { job_id: 123 },
    });
    const invalidResult = invalid.result as Record<string, any>;
    assert.equal(invalidResult.isError, true);
    assert.ok(invalidResult.content[0].text.includes("job_id"));

    const malformed = await server.handleMessage({ jsonrpc: "2.0", id: 3 });
    const malformedResponse = asResponse(malformed);
    assert.equal(malformedResponse.error?.code, -32600);
  } finally {
    server.shutdown();
  }
});
