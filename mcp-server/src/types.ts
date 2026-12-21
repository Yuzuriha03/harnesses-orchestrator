export type HarnessType =
  | "pi"
  | "codex"
  | "claude"
  | "gemini"
  | "opencode"
  | "dsh"
  | "copilot"
  | "cursor"
  | "qwen"
  | "kimi"
  | "droid"
  | "amp"
  | "goose"
  | "acp"
  | "custom";

export type Backend = HarnessType;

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

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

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
  harness_id: string;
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
  last_event_at_ms: number;
  idle_seconds: number;
  usage: TokenUsage | null;
  from_history: boolean;
  pending_followups: number;
  steered_to_job_id: string | null;
  steered_from_job_id: string | null;
  fallback_used: boolean;
  fallback_from: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
  role?: "execution" | "advisor" | null;
  agent_name?: string | null;
  sandbox?: SandboxMode | null;
  run_started_at_ms?: number | null;
  first_token_at_ms?: number | null;
  generation_ms?: number | null;
  ttft_ms?: number | null;
  output_tps?: number | null;
  cache_hit_pct?: number | null;
}

export interface JobDetail extends JobSummary {
  prompt: string;
  final_output: string | null;
  error: string | null;
  context_files?: string[];
}

export interface StreamSink {
  addEvent(kind: EventKind, title: string, text: string): void;
  updateActivity(text: string): void;
  setSessionId(sessionId: string): void;
  setUsage?: (usage: TokenUsage) => void;
  markFirstToken?: () => void;
  markGenerationStart?: () => void;
  markGenerationEnd?: () => void;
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

export type PromptMode = "stdin" | "arg";
export type OutputMode = "text" | "jsonl";

export interface PreparedRun {
  backend: Backend;
  harness_id: string;
  harness_name?: string;
  model: string;
  reasoning_effort: string | null;
  prompt: string;
  label: string | null;
  agent_name?: string | null;
  workdir: string;
  worktree: string | null;
  cwd: string;
  timeoutSeconds: number;
  explicitTimeout?: boolean;
  sandbox: SandboxMode;
  resumeSessionId: string | null;
  promptMode?: PromptMode;
  outputMode?: OutputMode;
  envOverrides?: Record<string, string>;
  inheritLocalCredentials?: boolean;
  inheritDesktopProviders?: boolean;
  useWorktree?: boolean;
  idleTimeoutSeconds?: number;
  maxRetries?: number;
  fallbackPrep?: (existingWorktree?: string | null) => PreparedRun | null;
  contextFiles?: string[];
  createCommand: (outFile: string | null) => string[];
  /** Optional deferred workspace setup (e.g. git worktree) run after admission. */
  prepareWorkspace?: () => { worktree: string | null; cwd: string };
}

export interface RunOutcome {
  finalOutput: string | null;
  error: string | null;
  isError: boolean;
  exitCode: number | null;
}
