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

export type BidirectionalProtocol =
  | "pi-rpc"
  | "codex-app-server"
  | "claude-stream-json"
  | "qwen-stream-json"
  | "amp-stream-json"
  | "acp"
  | "droid-jsonrpc";

export type TransportMode = BidirectionalProtocol | "one-shot";

export type SteerMode =
  | "followup"
  | "steer"
  | "interrupt"
  | "clear_queue"
  | "edit_followup"
  | "remove_followup"
  | "replace_queue";

export interface QueuedFollowupView {
  followup_id: string;
  index: number;
  prompt: string;
  reasoning_effort: string | null;
  label: string | null;
  requested_at_ms: number;
}

export interface LiveTurnHandle {
  readonly protocol: BidirectionalProtocol;
  readonly supportsLiveSteer: boolean;
  steerLive(prompt: string): Promise<boolean>;
  interruptTurn(options?: { preserveSession?: boolean }): Promise<boolean>;
}

export const COLLAB_TOOL_NAMES = [
  "collab_list_peers", "collab_inspect_peer", "collab_send_message",
  "collab_read_mailbox", "collab_wait_message",
] as const;

export type CollabHarness = Exclude<Backend, "custom">;
export type CollabAttemptTransport = BidirectionalProtocol | "one-shot";

export interface AcpMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface CollabAttemptBinding {
  bindingId: string;
  groupId: string;
  peerHandle: string;
  harness: CollabHarness;
  transport?: CollabAttemptTransport;
  acpMcpServers?: AcpMcpServerStdio[];
  envOverrides?: Record<string, string>;
  bootstrapPath: string;
  mcpConfigPath?: string;
  allowedCollabTools?: ReadonlySet<string>;
  isMcpAuthenticated?: () => boolean;
  isReadyVerified?: () => boolean;
  wasReadyFailed?: () => boolean;
  cleanup(): void;
}

export interface CollabRunConfig {
  groupId: string;
  peerHandle: string;
  acquireAttemptBinding: (
    harness: CollabHarness,
    jobId: string,
    options?: { transport?: CollabAttemptTransport; env?: NodeJS.ProcessEnv; workdir?: string },
  ) => Promise<CollabAttemptBinding>;
  registerLiveSteer?: (fn: ((notice: string) => Promise<boolean>) | null) => void;
}

export interface BidirectionalSpec {
  protocol: BidirectionalProtocol;
  /** Spawnable argv for the persistent bidirectional subprocess. */
  createCommand: (collabBinding?: CollabAttemptBinding | null) => string[];
  skipCapabilityCacheOnFailure?: boolean;
  /** Resolved executable/script path used for capability caching. */
  resolvedPath?: string;
  /** Allow automatic downgrade to one-shot PreparedRun.createCommand on pre-turn handshake failure. */
  allowOneShotFallback: boolean;
  /** Optional fail-closed guard run before falling back to one-shot (e.g. sandbox assertions). */
  validateOneShotFallback?: () => void;
}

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
  cache_creation_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

export interface StreamEvent {
  seq: number;
  ts_ms: number;
  kind: EventKind;
  title: string;
  text: string;
  raw_line?: number;
}

export interface TranscriptCapabilities {
  read: boolean;
  rewind: boolean;
  fork: boolean;
  delete: boolean;
}

export interface RewindPoint {
  seq: number;
  raw_line: number;
  ts_ms: number;
  kind: string;
  label: string;
}

export interface TranscriptInfo {
  source: "cli" | "plugin";
  path: string | null;
  version: string | null;
  capabilities: TranscriptCapabilities;
  raw_line_count: number;
  has_trailing_error: boolean;
  first_trailing_error_line: number | null;
  rewind_points: RewindPoint[];
}

export interface FallbackCandidate {
  profile_id: string;
  harness_id: string;
  model: string;
  label?: string;
}

export interface JobSummary {
  protected_collab_group_id?: string | null;
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  job_id: string;
  label: string | null;
  backend: Backend;
  harness_id: string;
  model: string;
  profile_id?: string;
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
  fallback_candidate?: FallbackCandidate | null;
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
  transport?: TransportMode | null;
  live_steerable?: boolean;
  steered_live_count?: number;
}

export interface JobDetail extends JobSummary {
  prompt: string;
  final_output: string | null;
  error: string | null;
  context_files?: string[];
  queued_followups?: QueuedFollowupView[];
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
  profile_id?: string;
  reasoning_effort: string | null;
  /** Body-free representation for job summaries and persisted history. */
  displayPrompt?: string;
  planFilePath?: string | null;
  prompt: string;
  label: string | null;
  agent_name?: string | null;
  role?: "execution" | "advisor";
  workdir: string;
  worktree: string | null;
  cwd: string;
  sandbox: SandboxMode;
  originSandbox?: SandboxMode;
  resumeSessionId: string | null;
  /** Matched session for concurrency checks while the CLI uses --last or --continue. */
  intendedResumeSessionId?: string;
  promptMode?: PromptMode;
  outputMode?: OutputMode;
  envOverrides?: Record<string, string>;
  inheritLocalCredentials?: boolean;
  inheritDesktopProviders?: boolean;
  useWorktree?: boolean;
  maxRetries?: number;
  fallbackPrep?: (existingWorktree?: string | null) => PreparedRun | null;
  fallbackCandidate?: FallbackCandidate | null;
  contextFiles?: string[];
  bidirectional?: BidirectionalSpec | null;
  createCommand: (outFile: string | null, collabBinding?: CollabAttemptBinding | null) => string[];
  disableSessionPool?: boolean;
  collabPreambleApplied?: boolean;
  collab?: CollabRunConfig | null;
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  /** Optional deferred workspace setup (e.g. git worktree) run after admission. */
  prepareWorkspace?: () => { worktree: string | null; cwd: string };
}

export interface RunOutcome {
  /** The worker already completed this turn. Replaying it could repeat side effects. */
  noRetryOrFallback?: boolean;
  finalOutput: string | null;
  error: string | null;
  isError: boolean;
  exitCode: number | null;
  transport?: TransportMode;
  protocolFallbackUsed?: boolean;
}
