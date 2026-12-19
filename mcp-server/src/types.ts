export type Backend = "pi" | "codex";

export type JobStatus = "queued" | "running" | "done" | "error" | "cancelled";

export type EventKind =
  | "status"
  | "thinking"
  | "tool_call"
  | "tool_result"
  | "message"
  | "stderr"
  | "error";

export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type ReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: EventKind;
  title: string;
  text: string;
}

export interface JobSummary {
  job_id: string;
  label: string | null;
  backend: Backend;
  model: string;
  reasoning_effort: string | null;
  status: JobStatus;
  workdir: string | null;
  worktree: string | null;
  session_id: string | null;
  prompt_preview: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  elapsed_seconds: number;
  event_count: number;
  last_activity: string;
}

export interface JobDetail extends JobSummary {
  prompt: string;
  final_output: string | null;
  error: string | null;
}

export interface StreamSink {
  addEvent(kind: EventKind, title: string, text: string): void;
  updateActivity(text: string): void;
  setSessionId(sessionId: string): void;
}

export interface ToolTextContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: ToolTextContent[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface PreparedRun {
  backend: Backend;
  model: string;
  reasoning_effort: string | null;
  prompt: string;
  label: string | null;
  workdir: string;
  worktree: string | null;
  cwd: string;
  timeoutSeconds: number;
  sandbox: SandboxMode;
  resumeSessionId: string | null;
  createCommand: (outFile: string | null) => string[];
  /** Optional deferred workspace setup (e.g. Pi git worktree) run after admission. */
  prepareWorkspace?: () => { worktree: string | null; cwd: string };
}

export interface RunOutcome {
  finalOutput: string | null;
  error: string | null;
  isError: boolean;
  exitCode: number | null;
}
