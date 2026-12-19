import {
  MONITOR_URI,
  PROTOCOL_VERSION,
  SERVER_INFO,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./config.ts";
import { TOOL_DEFINITIONS, getToolDefinition } from "./tool-definitions.ts";
import { validateToolArguments } from "./validation.ts";
import { JobManager, isTerminalStatus, type Job } from "./jobs.ts";
import { prepareExec, prepareResume } from "./exec.ts";
import {
  monitorResourceDescriptor,
  resolveMonitorHtml,
  MONITOR_RESOURCE_META,
} from "./html.ts";
import { errorMessage, formatJsonText } from "./util.ts";
import type {
  JobSummary,
  JsonRpcResponse,
  PreparedRun,
  ToolResult,
} from "./types.ts";

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpServerOptions {
  manager?: JobManager;
  env?: NodeJS.ProcessEnv;
  scriptDir?: string;
  maxWorkers?: number;
  maxStoredJobs?: number;
}

interface JsonRpcRequestShape {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  [key: string]: unknown;
}

function textResult(
  text: string,
  structuredContent?: Record<string, unknown>,
): ToolResult {
  const result: ToolResult = {
    content: [{ type: "text", text }],
  };
  if (structuredContent !== undefined) {
    result.structuredContent = structuredContent;
  }
  return result;
}

function errorResult(text: string): ToolResult {
  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}

function formatJobBlock(job: Job): string {
  const title = job.label ? `${job.label} (${job.job_id})` : job.job_id;
  const effort = job.reasoning_effort ? ` · effort: ${job.reasoning_effort}` : "";
  const lines: string[] = [
    `Job ${title} [${job.status}]`,
    `Backend: ${job.backend} · model: ${job.model}${effort}`,
  ];
  if (job.final_output !== null && job.final_output !== undefined) {
    lines.push(job.final_output);
  } else if (job.status === "running" || job.status === "queued") {
    lines.push("Worker is still running.");
  }
  if (job.status === "error" || job.status === "cancelled") {
    if (job.error) lines.push(`Error: ${job.error}`);
  }
  if (job.session_id) lines.push(`[session_id: ${job.session_id}]`);
  if (job.worktree) lines.push(`[worktree: ${job.worktree}]`);
  return lines.join("\n");
}

type WaitOutcome = "done" | "timeout" | "cancelled";

function waitForJobsDone(
  jobs: Job[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WaitOutcome> {
  const active = jobs.filter((job) => !isTerminalStatus(job.status));
  if (active.length === 0) return Promise.resolve("done");
  if (signal?.aborted) return Promise.resolve("cancelled");

  return new Promise<WaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const finish = (outcome: WaitOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const checkDone = (): void => {
      if (jobs.every((job) => isTerminalStatus(job.status))) {
        finish("done");
      }
    };

    for (const job of active) {
      void job.done.then(checkDone);
    }
    checkDone();
    if (settled) return;

    timer = setTimeout(() => finish("timeout"), Math.max(1, timeoutMs));
    if (signal) {
      onAbort = () => finish("cancelled");
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }
  });
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === "string") {
    const version = requested.trim();
    if (
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(version)
    ) {
      return version;
    }
  }
  return PROTOCOL_VERSION;
}

interface InflightRequest {
  key: string;
  controller: AbortController;
  jobs: Set<Job>;
  cancelled: boolean;
  cancel: () => void;
}

export class OrchestratorServer {
  readonly manager: JobManager;
  readonly env: NodeJS.ProcessEnv;
  private readonly scriptDir: string | undefined;
  private readonly inflight = new Map<string, InflightRequest>();

  constructor(options: McpServerOptions = {}) {
    this.env = options.env ?? process.env;
    this.manager =
      options.manager ??
      new JobManager({
        env: this.env,
        maxWorkers: options.maxWorkers,
        maxStoredJobs: options.maxStoredJobs,
      });
    this.scriptDir = options.scriptDir;
  }

  private requestKey(id: string | number | null): string {
    return `${typeof id}:${String(id)}`;
  }

  private trackRequest(id: string | number | null): InflightRequest {
    const key = this.requestKey(id);
    const controller = new AbortController();
    const jobs = new Set<Job>();
    const entry: InflightRequest = {
      key,
      controller,
      jobs,
      cancelled: false,
      cancel: () => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        controller.abort();
        for (const job of [...jobs]) {
          if (!isTerminalStatus(job.status)) {
            this.manager.cancelJob(job);
          }
        }
      },
    };
    this.inflight.set(key, entry);
    return entry;
  }

  private endRequest(entry: InflightRequest): void {
    if (this.inflight.get(entry.key) === entry) {
      this.inflight.delete(entry.key);
    }
  }

  private handleCancelled(rawParams: unknown): void {
    if (
      !rawParams ||
      typeof rawParams !== "object" ||
      Array.isArray(rawParams)
    ) {
      return;
    }
    const requestId = (rawParams as Record<string, unknown>).requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const entry = this.inflight.get(this.requestKey(requestId));
    if (!entry) return;
    entry.cancel();
  }

  shutdown(): void {
    this.manager.shutdown();
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
  }

  async shutdownAndWait(timeoutMs = 2500): Promise<void> {
    const managerShutdown = this.manager.shutdownAndWait(timeoutMs);
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
    await managerShutdown;
  }

  /**
   * Handle a single parsed JSON-RPC payload (object or batch array).
   */
  async handleMessage(
    message: unknown,
  ): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return this.errorResponse(null, -32600, "Invalid Request");
      }
      const responses = await Promise.all(
        message.map((entry) => this.handleMessage(entry)),
      );
      const flat: JsonRpcResponse[] = [];
      for (const response of responses) {
        if (response === null) continue;
        if (Array.isArray(response)) flat.push(...response);
        else flat.push(response);
      }
      return flat.length > 0 ? flat : null;
    }

    if (!message || typeof message !== "object") {
      return this.errorResponse(null, -32600, "Invalid Request");
    }

    const request = message as JsonRpcRequestShape;
    const hasId = Object.prototype.hasOwnProperty.call(request, "id");
    const rawId = request.id;
    const idValid =
      rawId === null ||
      typeof rawId === "string" ||
      typeof rawId === "number";

    if (request.jsonrpc !== "2.0") {
      return this.errorResponse(
        hasId && idValid ? (rawId as string | number | null) : null,
        -32600,
        "Invalid Request",
      );
    }
    if (hasId && !idValid) {
      return this.errorResponse(null, -32600, "Invalid Request");
    }
    const id = idValid ? (rawId as string | number | null) : null;

    if (typeof request.method !== "string" || !request.method) {
      if (!hasId) return this.errorResponse(null, -32600, "Invalid Request");
      return this.errorResponse(id, -32600, "Invalid Request");
    }

    if (!hasId || request.method.startsWith("notifications/")) {
      // Notifications never receive a response.
      if (request.method === "notifications/cancelled") {
        this.handleCancelled(request.params);
      } else if (request.method === "notifications/initialized") {
        // Nothing to do.
      } else if (!hasId) {
        try {
          await this.dispatch(request.method, request.params);
        } catch {
          // Notifications never receive error responses.
        }
      }
      return null;
    }

    const entry = this.trackRequest(id);
    try {
      const result = await this.dispatch(request.method, request.params, entry);
      return {
        jsonrpc: "2.0",
        id,
        result,
      };
    } catch (error) {
      if (error instanceof RpcError) {
        return this.errorResponse(id, error.code, error.message, error.data);
      }
      return this.errorResponse(id, -32603, errorMessage(error));
    } finally {
      this.endRequest(entry);
    }
  }

  private errorResponse(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse {
    const error: { code: number; message: string; data?: unknown } = {
      code,
      message,
    };
    if (data !== undefined) error.data = data;
    return { jsonrpc: "2.0", id, error };
  }

  private async dispatch(
    method: string,
    rawParams: unknown,
    inflight?: InflightRequest,
  ): Promise<unknown> {
    const params =
      rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : {};

    switch (method) {
      case "initialize": {
        return {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { ...SERVER_INFO },
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
      case "ping":
        return {};
      case "tools/list":
        return { tools: TOOL_DEFINITIONS };
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string" || !name.trim()) {
          throw new RpcError(-32602, "Invalid params: 'name' must be a string.");
        }
        return this.callTool(name, params.arguments, inflight);
      }
      case "resources/list":
        return { resources: [monitorResourceDescriptor()] };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read": {
        const uri = params.uri;
        if (typeof uri !== "string" || !uri.trim()) {
          throw new RpcError(-32602, "Invalid params: 'uri' must be a string.");
        }
        return this.readResource(uri);
      }
      case "logging/setLevel":
        return {};
      case "shutdown":
        return {};
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  private readResource(uri: string): Record<string, unknown> {
    if (uri !== MONITOR_URI) {
      throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
    }
    const html = resolveMonitorHtml({
      env: this.env,
      scriptDir: this.scriptDir,
    });
    return {
      contents: [
        {
          uri: MONITOR_URI,
          mimeType: monitorResourceDescriptor().mimeType,
          text: html,
          _meta: MONITOR_RESOURCE_META,
        },
      ],
      _meta: MONITOR_RESOURCE_META,
    };
  }

  private createJobFromPrep(prep: PreparedRun): Job {
    return this.manager.createJob({
      prompt: prep.prompt,
      label: prep.label,
      backend: prep.backend,
      model: prep.model,
      reasoning_effort: prep.reasoning_effort,
      workdir: prep.workdir,
      worktree: prep.worktree,
    });
  }

  private async runJobSync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const prep = prepareExec(args, this.env);
    const job = this.createJobFromPrep(prep);
    inflight?.jobs.add(job);
    const runPromise = this.manager.startJob(job, prep);
    await Promise.race([runPromise, job.done]);
    const detail = job.detail();
    const text = formatJobBlock(job);
    const result = textResult(text, {
      job: detail as unknown as Record<string, unknown>,
      job_id: job.job_id,
      status: job.status,
    });
    if (job.status === "error" || job.status === "cancelled") {
      result.isError = true;
    }
    return result;
  }

  private startJobAsync(args: Record<string, unknown>): ToolResult {
    const prep = prepareExec(args, this.env);
    const job = this.createJobFromPrep(prep);
    const summary = job.summary();
    const summaryRecord = summary as unknown as Record<string, unknown>;
    void this.manager.startJob(job, prep).catch(() => {
      // startJob already records errors on the job.
    });
    const text = `Started job ${job.job_id} (${job.backend} · ${job.model}).\n${formatJsonText(summary)}`;
    return textResult(text, {
      job: summaryRecord,
      job_id: job.job_id,
      job_ids: [job.job_id],
    });
  }

  private resumeJobSync(
    args: Record<string, unknown>,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const prep = prepareResume(args, this.env, this.manager.sessions);
    const job = this.createJobFromPrep(prep);
    inflight?.jobs.add(job);
    const runPromise = this.manager.startJob(job, prep);
    return Promise.race([runPromise, job.done]).then(() => {
      const detail = job.detail();
      const result = textResult(formatJobBlock(job), {
        job: detail as unknown as Record<string, unknown>,
        job_id: job.job_id,
        status: job.status,
      });
      if (job.status === "error" || job.status === "cancelled") {
        result.isError = true;
      }
      return result;
    });
  }

  private async waitForJobs(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const jobIds = Array.isArray(args.job_ids)
      ? (args.job_ids as string[])
      : [];
    const timeoutSeconds =
      typeof args.timeout_seconds === "number"
        ? args.timeout_seconds
        : 600;

    const found: Job[] = [];
    const blocks: string[] = [];
    for (const id of jobIds) {
      const job = this.manager.get(id);
      if (job) {
        found.push(job);
      } else {
        blocks.push(`Job ${id}: not found.`);
      }
    }

    const outcome = await waitForJobsDone(
      found,
      timeoutSeconds * 1000,
      signal,
    );
    const timedOut = outcome === "timeout";
    const cancelled = outcome === "cancelled";

    const summaries: JobSummary[] = [];
    for (const job of found) {
      blocks.push(formatJobBlock(job));
      summaries.push(job.summary());
    }
    if (timedOut) {
      const stillActive = found.filter((job) => !isTerminalStatus(job.status));
      if (stillActive.length > 0) {
        blocks.push(
          `Timed out after ${timeoutSeconds}s; still running: ${stillActive
            .map((job) => job.job_id)
            .join(", ")}`,
        );
      }
    } else if (cancelled) {
      blocks.push("Wait cancelled by client.");
    }
    if (blocks.length === 0) blocks.push("No jobs matched.");

    const structured: Record<string, unknown> = {
      jobs: summaries as unknown as unknown[],
      timed_out: timedOut,
    };
    if (cancelled) structured.cancelled = true;
    return textResult(blocks.join("\n\n"), structured);
  }

  private jobStatus(args: Record<string, unknown>): ToolResult {
    const ids = Array.isArray(args.job_ids)
      ? (args.job_ids as string[])
      : null;

    if (!ids) {
      const jobs = this.manager.listSummaries();
      return textResult(formatJsonText(jobs), {
        jobs: jobs as unknown as unknown[],
      });
    }

    const jobs: JobSummary[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const job = this.manager.get(id);
      if (job) jobs.push(job.summary());
      else missing.push(id);
    }
    const structured: Record<string, unknown> = {
      jobs: jobs as unknown as unknown[],
    };
    if (missing.length > 0) structured.missing = missing;
    const text =
      missing.length > 0
        ? `${formatJsonText(jobs)}\nMissing job ids: ${missing.join(", ")}`
        : formatJsonText(jobs);
    return textResult(text, structured);
  }

  private appGetJob(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);

    const sinceSeq =
      typeof args.since_seq === "number" ? args.since_seq : 0;
    const events = job.events.filter((event) => event.seq > sinceSeq);
    const structured = {
      job: job.detail() as unknown as Record<string, unknown>,
      events: events as unknown as unknown[],
      next_seq: job.lastSeq,
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appCancelJob(args: Record<string, unknown>): ToolResult {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);

    const outcome = this.manager.cancelJob(job);
    const structured: Record<string, unknown> = {
      job_id: jobId,
      cancelled: outcome.cancelled,
      status: outcome.status,
    };
    const text = outcome.cancelled
      ? `Cancelled job ${jobId}.`
      : `Job ${jobId} is already ${outcome.status}.`;
    return textResult(text, structured);
  }

  private appClearFinished(): ToolResult {
    const removed = this.manager.clearFinished();
    const structured: Record<string, unknown> = { removed };
    return textResult(`Cleared ${removed} finished job(s).`, structured);
  }

  private openMonitor(): ToolResult {
    const jobs = this.manager.listSummaries();
    const structured: Record<string, unknown> = {
      jobs: jobs as unknown as unknown[],
    };
    return textResult(formatJsonText(structured), structured);
  }

  private appListJobs(): ToolResult {
    const jobs = this.manager.listSummaries();
    const structured: Record<string, unknown> = {
      jobs: jobs as unknown as unknown[],
    };
    return textResult(formatJsonText(structured), structured);
  }

  async callTool(
    name: string,
    rawArgs: unknown,
    inflight?: InflightRequest,
  ): Promise<ToolResult> {
    const definition = getToolDefinition(name);
    if (!definition) {
      throw new RpcError(-32602, `Unknown tool: ${name}`);
    }

    let args: Record<string, unknown>;
    try {
      args = validateToolArguments(name, rawArgs);
    } catch (error) {
      return errorResult(errorMessage(error));
    }

    try {
      switch (name) {
        case "worker_exec":
          return await this.runJobSync(args, inflight);
        case "worker_start":
          return this.startJobAsync(args);
        case "worker_status":
          return this.jobStatus(args);
        case "worker_wait":
          return await this.waitForJobs(args, inflight?.controller.signal);
        case "worker_resume":
          return await this.resumeJobSync(args, inflight);
        case "open_monitor":
          return this.openMonitor();
        case "app_list_jobs":
          return this.appListJobs();
        case "app_get_job":
          return this.appGetJob(args);
        case "app_cancel_job":
          return this.appCancelJob(args);
        case "app_clear_finished":
          return this.appClearFinished();
        default:
          throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
    } catch (error) {
      if (error instanceof RpcError) throw error;
      return errorResult(errorMessage(error));
    }
  }
}

export interface AttachStdioOptions {
  onEnd?: () => void;
}

/**
 * Attach a JSON-RPC 2.0 newline-delimited stdio loop to a server instance.
 */
export function attachStdio(
  server: OrchestratorServer,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: AttachStdioOptions = {},
): void {
  let buffer = "";
  let atStart = true;
  let writeChain: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<void>>();

  const enqueueWrite = (payload: string): void => {
    writeChain = writeChain
      .then(
        () =>
          new Promise<void>((resolve) => {
            try {
              output.write(payload, () => resolve());
            } catch {
              resolve();
            }
          }),
      )
      .catch(() => {
        // Ignore broken pipe errors.
      });
  };

  const send = (
    response: JsonRpcResponse | JsonRpcResponse[] | null,
  ): void => {
    if (response === null) return;
    try {
      enqueueWrite(`${JSON.stringify(response)}\n`);
    } catch {
      // Ignore serialization/write failures.
    }
  };

  const processParsed = (parsed: unknown): void => {
    let promise: Promise<void>;
    promise = server
      .handleMessage(parsed)
      .then((response) => {
        send(response);
      })
      .catch((error) => {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: errorMessage(error) },
        });
      })
      .finally(() => {
        inflight.delete(promise);
      });
    inflight.add(promise);
  };

  const processLine = (rawLine: string): void => {
    let line = rawLine;
    if (line.length > 0 && line.charCodeAt(0) === 0xfeff) {
      line = line.slice(1);
    }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    processParsed(parsed);
  };

  const onData = (rawChunk: unknown): void => {
    let chunk = typeof rawChunk === "string" ? rawChunk : String(rawChunk);
    if (atStart && chunk.length > 0) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      atStart = false;
    }
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      processLine(line);
      index = buffer.indexOf("\n");
    }
  };

  const drain = async (): Promise<void> => {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
    await writeChain;
  };

  const onEnd = (): void => {
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
    // Client disconnected: cancel queued/running jobs and detach in-flight
    // waits so synchronous calls cannot keep shutdown wedged.
    try {
      server.shutdown();
    } catch {
      // ignore shutdown errors during EOF cleanup
    }
    void drain().then(() => {
      options.onEnd?.();
    });
  };

  if (typeof (input as { setEncoding?: unknown }).setEncoding === "function") {
    (input as { setEncoding: (encoding: string) => void }).setEncoding("utf8");
  }
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", () => {
    // Ignore stdin stream errors.
  });
  if (typeof (output as { on?: unknown }).on === "function") {
    output.on("error", () => {
      // Ignore broken pipe errors.
    });
  }
}
