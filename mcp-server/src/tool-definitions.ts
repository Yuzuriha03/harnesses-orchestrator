import { VALID_REASONING_EFFORTS } from "./effort.ts";
import { COLLAB_MESSAGE_KINDS, MAX_WAKE_ROUNDS } from "./collab.ts";
import { MAX_TIMEOUT_SECONDS, MONITOR_URI, WORKER_CARD_URI } from "./config.ts";

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  _meta?: Record<string, unknown>;
}

export const APP_ONLY_META: Record<string, unknown> = {
  ui: {
    visibility: ["app"],
  },
};

export const WORKER_CARD_META: Record<string, unknown> = {
  ui: {
    resourceUri: WORKER_CARD_URI,
  },
};

export const OPEN_MONITOR_META: Record<string, unknown> = {
  ui: {
    resourceUri: MONITOR_URI,
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Workers Monitor", hideFloatingComposer: true },
      { type: "global", title: "Workers Monitor" },
    ],
  },
};

const EFFORT_ENUM = [...VALID_REASONING_EFFORTS];
const SANDBOX_ENUM = [
  "read-only",
  "workspace-write",
  "danger-full-access",
];

const EFFORT_POLICY = "Use roleEfforts[role] when configured, otherwise the model's top-level allowedEfforts, defaultEffort and userGatedEfforts.";
const GATED_EFFORT = "Set true only for a user-requested gated effort. allowedEfforts still applies. " + EFFORT_POLICY;

const COLLAB_PROPERTIES = {
  collab: { type: "boolean", default: false, description: "Opt-in inter-worker collaboration for Codex, Claude Code, Pi, DeepSeek Harness, Gemini, OpenCode, Copilot, Goose, Kimi, Qwen, Amp, and ACP. Cursor and Droid require ACP. 'custom' is unsupported. Defaults to false." },
  group_id: { type: "string", description: "Optional active collaboration group id (cg_<16hex>) to join." },
  peer_handle: { type: "string", description: "Optional stable peer handle (a-z0-9_-, max 32 chars; reserved: 'all', 'coordinator')." },
  owned_paths: { type: "array", items: { type: "string" }, maxItems: 64, description: "Optional relative file/directory paths owned by this peer." },
  standby: { type: "boolean", default: false, description: "Requires collab: true (StartTask/StartBatch). Register peer in standby without consuming a worker slot; wakes automatically when a matching wake_on message arrives." },
  wake_on: { type: "array", items: { type: "string", enum: [...COLLAB_MESSAGE_KINDS] }, maxItems: COLLAB_MESSAGE_KINDS.length, description: "Requires collab: true. Message kinds that automatically wake this peer from standby or warm-resume it after completion (defaults to ['handoff','question','review_finding','decision'] when standby=true)." },
  max_wake_rounds: { type: "integer", minimum: 0, maximum: MAX_WAKE_ROUNDS, description: "Requires collab: true. Maximum automatic wake/resume rounds for this peer (0-10; defaults to 3 when standby or wake_on is set)." },
};

const WORKER_EXEC_SCHEMA = {
  type: "object",
  properties: {
    ...COLLAB_PROPERTIES,
    prompt: {
      type: "string",
      description: "Clear, self-contained task instruction for the worker.",
    },
    label: {
      type: "string",
      description: "Optional short human-readable label for the job.",
    },
    agent_name: {
      type: "string",
      description:
        "Optional Antigravity-style 2-4 word job-title role for this worker (for example 'Dispatch Auditor', 'Auth Refactorer', 'Test Engineer'). Derived automatically from label/prompt if omitted and preserved across resumed/steered turns.",
    },
    workdir: {
      type: "string",
      description:
        "Working directory for the task. Must exist. Defaults to the server current directory.",
    },
    harness: {
      type: "string",
      description:
        "Optional harness id override. Supports three tiers: 13 native CLI harnesses ('pi', 'codex', 'claude', 'gemini', 'opencode', 'dsh', 'copilot', 'cursor', 'qwen', 'kimi', 'droid', 'amp', 'goose'), the universal 'acp' Agent Client Protocol harness (configured id with a command in config.json), or a custom harness id from config.json. Disabled harnesses must be enabled in Workers Monitor Settings or config.json first.",
    },
    model: {
      type: "string",
      description:
        "Model slug or configured ModelProfile id/alias (or '<harnessId>:<model>'). Defaults to the configured defaultExecutionProfile (or defaultAdvisorProfile when role is 'advisor').",
    },
    role: {
      type: "string",
      enum: ["execution", "advisor"],
      description:
        "Optional dispatch role. 'execution' (or omitted) selects defaultExecutionProfile and 'advisor' selects defaultAdvisorProfile. Explicit model/harness overrides win. An explicit advisor-only profile implies advisor when role is omitted. " + EFFORT_POLICY,
    },
    reasoning_effort: {
      type: "string",
      enum: EFFORT_ENUM,
      description:
        "Choose an allowed effort or omit for the effective default. See ListHarnesses. " + EFFORT_POLICY,
    },
    allow_user_gated_effort: {
      type: "boolean",
      default: false,
      description: GATED_EFFORT,
    },
    sandbox: {
      type: "string",
      enum: SANDBOX_ENUM,
      default: "workspace-write",
      description:
        "Execution defaults to workspace-write, advisors to read-only. Pi read-only uses read,grep,find,ls. Pi workspace-write requires Windows mapWorkspaceWriteToFullAccess and never escalates on fallback into Pi.",
    },
    worktree: {
      type: "boolean",
      description:
        "Run in an isolated detached Git worktree tracked by the orchestrator across all backends (including Codex, Pi, DeepSeek Harness, and universal harnesses).",
    },
    skip_git_repo_check: {
      type: "boolean",
      default: true,
      description: "Allow Codex to run outside a Git repository. Defaults to true.",
    },
    plan_file: {
      type: "string",
      description: "Attach up to 24 KiB of a UTF-8 plan from workdir or this conversation's AGY brain directory.",
    },
    context_files: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional list of workspace-relative (or absolute) file paths inside workdir to mount as structured context hints at the top of the worker prompt.",
    },
    conversation_id: {
      type: "string",
      description:
        "Optional owning Antigravity main conversation ID (from <user_information> Conversation ID) so Workers Monitor groups workers under their parent conversation.",
    },
    conversation_title: {
      type: "string",
      description:
        "Optional short human-readable title (2-8 words) of the owning main conversation for display in Workers Monitor.",
    },
  },
  required: ["prompt"],
};

const { conversation_id, conversation_title, ...batchTaskProperties } = WORKER_EXEC_SCHEMA.properties;

const WORKER_STEER_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    conversation_id,
    job_id: {
      type: "string",
      description: "Tracked job id to steer.",
    },
    prompt: {
      type: "string",
      description:
        "Steering instruction to deliver to the worker session. Required for mode='followup', 'steer', and 'interrupt'; optional for mode='edit_followup' when updating a queued item.",
    },
    mode: {
      type: "string",
      enum: [
        "followup",
        "steer",
        "interrupt",
        "clear_queue",
        "edit_followup",
        "remove_followup",
        "replace_queue",
      ],
      default: "followup",
      description:
        "'followup' (default) queues the instruction until the current turn finishes; 'steer' injects live mid-turn steering when the backend supports it and otherwise queues at the front; 'interrupt' stops the current turn and resumes immediately with the new instruction; 'clear_queue' clears all pending follow-ups; 'edit_followup' edits and/or reorders one queued follow-up by followup_id or followup_index; 'remove_followup' removes one queued follow-up; 'replace_queue' replaces the entire queued follow-up list.",
    },
    followup_id: {
      type: "string",
      description:
        "Target queued follow-up ID for mode='edit_followup' or 'remove_followup' (from JobDetail.queued_followups or CheckTasks).",
    },
    followup_index: {
      type: "integer",
      minimum: 0,
      description:
        "0-based queue index for mode='edit_followup' or 'remove_followup' when followup_id is omitted.",
    },
    new_index: {
      type: "integer",
      minimum: 0,
      description:
        "Optional new 0-based queue position when reordering an item with mode='edit_followup'.",
    },
    queue: {
      type: "array",
      description:
        "Replacement list of queued follow-ups for mode='replace_queue' (0 to 10 items).",
      items: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          reasoning_effort: { type: "string", enum: EFFORT_ENUM, description: EFFORT_POLICY },
          label: { type: "string" },
          allow_user_gated_effort: { type: "boolean", description: GATED_EFFORT },
          followup_id: { type: "string" },
        },
        required: ["prompt"],
      },
    },
    preserve_queue: {
      type: "boolean",
      default: false,
      description:
        "Only for mode='interrupt'. When false (default), clears any queued pending follow-ups when interrupting; set true to preserve them onto the new interrupted turn.",
    },
    reasoning_effort: {
      type: "string",
      enum: EFFORT_ENUM,
      description: "Override reasoning depth for the job's role. " + EFFORT_POLICY,
    },
    allow_user_gated_effort: {
      type: "boolean",
      default: false,
      description: GATED_EFFORT,
    },
    label: {
      type: "string",
      description: "Optional short human-readable label for the steered job.",
    },
  },
  required: ["job_id"],
};

const REWIND_SESSION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    conversation_id,
    job_id: {
      type: "string",
      description: "Tracked job id whose native CLI session should be rewound (alternative to session_id).",
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to rewind (alternative to job_id).",
    },
    backend: {
      type: "string",
      description: "Native CLI backend type (claude, codex, pi, dsh, etc.). Inferred from the tracked job when omitted.",
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides.",
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts.",
    },
    mode: {
      type: "string",
      enum: ["before_error", "to_line", "to_seq", "drop_last_turns"],
      description: "Rewind mode. Defaults to before_error when the transcript ends in an error, otherwise drop_last_turns.",
    },
    to_line: {
      type: "integer",
      minimum: 1,
      description: "For mode='to_line', keep native lines 1..to_line (inclusive).",
    },
    to_seq: {
      type: "integer",
      minimum: 1,
      description: "For mode='to_seq', keep lines through the native line containing StreamEvent.seq.",
    },
    drop_turns: {
      type: "integer",
      minimum: 1,
      description: "For mode='drop_last_turns', number of trailing user turns to drop (default 1).",
    },
  },
};

const DELETE_SESSION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    conversation_id,
    job_id: {
      type: "string",
      description: "Tracked job id to delete (alternative to session_id). Also removes the job from plugin history and Monitor live state.",
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to delete (alternative to job_id). Removes all matching terminal jobs and native CLI session storage.",
    },
    backend: {
      type: "string",
      description: "Native CLI backend type. Inferred from the tracked job or session routing when omitted.",
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides.",
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts.",
    },
    delete_cli_files: {
      type: "boolean",
      description: "Also delete the native CLI's on-disk session files/database rows (default true). Set false to remove only plugin job/history tracking.",
    },
  },
};

const FORK_SESSION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    conversation_id,
    job_id: {
      type: "string",
      description: "Tracked job id whose native CLI session should be forked (alternative to session_id).",
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to fork (alternative to job_id).",
    },
    backend: {
      type: "string",
      description: "Native CLI backend type. Inferred from the tracked job or session routing when omitted.",
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides.",
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts.",
    },
    before_error: {
      type: "boolean",
      default: false,
      description: "When true, fork only the clean history strictly before the trailing error block.",
    },
    to_line: {
      type: "integer",
      minimum: 1,
      description: "Fork only native lines 1..to_line.",
    },
    to_seq: {
      type: "integer",
      minimum: 1,
      description: "Fork only history through StreamEvent.seq.",
    },
    prompt: {
      type: "string",
      description: "Optional follow-up prompt to immediately run on the forked session.",
    },
    async: {
      type: "boolean",
      description: "Run the optional prompt asynchronously (default true). When false, run synchronously and return the completed job.",
    },
    label: {
      type: "string",
      description: "Optional label for the forked session/job.",
    },
  },
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "RunTask",
    title: "Run task",
    annotations: {
      title: "Run task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Run a coding, debugging, or analysis task synchronously via a configured CLI harness (native CLI, ACP, or custom template) and stream live progress in Workers Monitor.",
    inputSchema: WORKER_EXEC_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "StartTask",
    title: "Start background task",
    annotations: {
      title: "Start background task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Start a configured CLI harness task asynchronously in the bounded background worker pool and immediately return a job summary. Optional roleEfforts override model effort settings for the selected role. Use with WaitTasks for parallel execution.",
    inputSchema: WORKER_EXEC_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "StartBatch",
    title: "Start background tasks",
    annotations: {
      title: "Start background tasks",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description: "Start up to 10 workers with shared defaults. Concurrent writers in one Git repository get separate worktrees by default. Returns one wait_command.",
    inputSchema: {
      type: "object",
      required: ["tasks"],
      properties: {
        tasks: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "object", properties: batchTaskProperties, required: ["prompt"] },
        },
        collab: COLLAB_PROPERTIES.collab,
        group_id: COLLAB_PROPERTIES.group_id,
        workdir: batchTaskProperties.workdir,
        plan_file: batchTaskProperties.plan_file,
        conversation_id,
        conversation_title,
        auto_worktree: { type: "boolean", default: true },
        wait_mode: { type: "string", enum: ["all", "any"], default: "all" },
      },
    },
    _meta: WORKER_CARD_META,
  },
  {
    name: "CheckTasks",
    title: "Check task status",
    annotations: {
      title: "Check task status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Return JSON summaries for specified tracked jobs, or all tracked jobs when job_ids is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id,
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of job ids to inspect.",
        },
        tail_events: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          description:
            "Optional number of recent timeline events (0-50) to include per job so the Orchestrator can inspect live progress (thinking, tool calls, tool results, errors) before deciding whether to steer or cancel.",
        },
      },
    },
    _meta: WORKER_CARD_META,
  },
  {
    name: "WaitTasks",
    title: "Wait for tasks",
    annotations: {
      title: "Wait for tasks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Wait up to timeout_seconds for the specified jobs to finish, then return formatted output blocks including [session_id: ...] and [worktree: ...] when present.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id,
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Job ids to wait for.",
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT_SECONDS,
          description:
            "Maximum seconds to wait (1-86400). Defaults to 150 (safely below 3-minute MCP tool-call limits).",
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          default: "all",
          description:
            "'all' waits for every job_id to finish (default). 'any' returns as soon as any single specified job finishes so the Orchestrator can process completed results while slower jobs keep running.",
        },
      },
      required: ["job_ids"],
    },
    _meta: WORKER_CARD_META,
  },
  {
    name: "CancelTask",
    title: "Cancel task",
    annotations: {
      title: "Cancel task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Cancel one or more queued or running worker jobs (terminating child process trees, clearing queued follow-ups, and releasing worker pool slots once child processes settle).",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id,
        job_id: {
          type: "string",
          description: "Single job id to cancel (alternative to job_ids).",
        },
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "One or more job ids to cancel.",
        },
        reason: {
          type: "string",
          description:
            "Optional concise reason for cancellation (defaults to 'Cancelled by orchestrator.').",
        },
      },
    },
    _meta: WORKER_CARD_META,
  },
  {
    name: "ResumeTask",
    title: "Resume task",
    annotations: {
      title: "Resume task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Resume a previous worker session with a follow-up prompt across the 13 native CLI harnesses (Pi, Codex, Claude, Gemini, OpenCode, DeepSeek Harness, Copilot, Cursor, Qwen, Kimi, Droid, Amp, Goose — using each CLI's native resume flag/continue mode), the universal 'acp' harness (session/load with an explicit session_id), or custom harnesses (resumeArgsTemplate). DeepSeek Harness and Droid require an explicit session_id. Routes to the originally recorded backend/model when model is omitted. Optional roleEfforts apply to the resumed role.",
    inputSchema: {
      type: "object",
      properties: {
        ...COLLAB_PROPERTIES,
        prompt: {
          type: "string",
          description: "Follow-up instruction for the resumed worker session.",
        },
        role: {
          type: "string",
          enum: ["execution", "advisor"],
          description: "Optional dispatch role override ('execution' or 'advisor'). Omit to inherit the recorded session's role. Controls effective roleEfforts policy and advisor read-only sandbox protection. " + EFFORT_POLICY,
        },
        session_id: {
          type: "string",
          description:
            "Session id to resume. Must not start with '-'. Omit to continue the most recent session (--continue / --last); DeepSeek Harness (dsh) requires an explicit session_id.",
        },
        label: {
          type: "string",
          description: "Optional short human-readable label for the resumed job.",
        },
        agent_name: {
          type: "string",
          description:
            "Optional Antigravity-style subagent role name override. Automatically inherited from the resumed session if omitted.",
        },
        sandbox: {
          type: "string",
          enum: SANDBOX_ENUM,
          description:
            "Optional sandbox override. Omit to inherit the original session's sandbox policy. Pi CLI restricts 'read-only' to tools read,grep,find,ls, and by default rejects an explicit or per-profile 'workspace-write' while using 'read-only' for an inherited 'workspace-write' default (never escalated on fallback into Pi). On Windows (win32), enabling mapWorkspaceWriteToFullAccess on the Pi harness maps non-advisor execution 'workspace-write' to 'danger-full-access'; on other platforms Pi rejects explicit 'workspace-write' overrides.",
        },
        workdir: {
          type: "string",
          description: "Working directory to run in. Must exist.",
        },
        harness: {
          type: "string",
          description:
            "Optional harness id override. Omit to reuse the recorded harness for session_id.",
        },
        model: {
          type: "string",
          description:
            "Optional model override. Omit to reuse the recorded backend/model for session_id.",
        },
        reasoning_effort: {
          type: "string",
          enum: EFFORT_ENUM,
          description: "Override the same-role session effort or use the new role's default when switching roles. " + EFFORT_POLICY,
        },
        allow_user_gated_effort: {
          type: "boolean",
          default: false,
          description: GATED_EFFORT,
        },
        async: {
          type: "boolean",
          default: false,
          description:
            "When true, start the resumed session asynchronously in the background worker pool and return the job summary immediately (pair with WaitTasks). Recommended for non-trivial follow-up work.",
        },
        conversation_id: {
          type: "string",
          description:
            "Optional owning Antigravity main conversation ID. Automatically inherited from the resumed session if omitted.",
        },
        conversation_title: {
          type: "string",
          description:
            "Optional short title of the owning main conversation. Automatically inherited from the resumed session if omitted.",
        },
      },
      required: ["prompt"],
    },
    _meta: WORKER_CARD_META,
  },
  {
    name: "RewindSession",
    title: "Rewind session",
    annotations: {
      title: "Rewind session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "Truncate a native CLI session transcript (before a trailing error, to a line/event, or by dropping trailing user turns) with an automatic .bak backup before mutation. Refuses sessions with active jobs and evicts warm pooled sessions first. Supports Claude, Codex, Pi, DeepSeek Harness, Copilot, Gemini, Qwen, Kimi, Droid, Cursor, OpenCode (legacy JSON), and Goose (legacy JSONL).",
    inputSchema: REWIND_SESSION_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "ForkSession",
    title: "Fork session",
    annotations: {
      title: "Fork session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "Clone a native CLI session transcript into a brand-new session ID (optionally truncated before an error or to a line/event), register routing metadata, and optionally run a follow-up prompt on the fork.",
    inputSchema: FORK_SESSION_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "DeleteSession",
    title: "Delete session",
    annotations: {
      title: "Delete session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Permanently delete a native CLI session from both plugin tracking (terminal jobs, history.json, Monitor live state, SessionStore, and warm session pool) and the CLI's local on-disk session storage (transcript files, per-session directories, or SQLite rows). Refuses sessions or jobs that are still running or queued. Supports Claude, Codex, Pi, DSH, Copilot, Gemini, Qwen, Kimi, Droid, Cursor, OpenCode, and Goose.",
    inputSchema: DELETE_SESSION_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "SteerTask",
    title: "Steer task",
    annotations: {
      title: "Steer task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Steer a running, queued, or finished worker session. Modes: 'followup' (default) queues an instruction that auto-resumes the same session after the current turn; 'steer' injects live mid-turn steering when the backend supports it and automatically falls back to front-of-queue delivery otherwise; 'interrupt' stops the current turn and resumes immediately with the new instruction (requires an already-emitted session_id for running jobs); 'clear_queue' clears pending follow-ups; 'edit_followup' edits and/or reorders a queued follow-up; 'remove_followup' removes one queued follow-up; 'replace_queue' replaces the entire queued follow-up list. Optional roleEfforts apply to the job's role, including queued follow-ups.",
    inputSchema: WORKER_STEER_SCHEMA,
    _meta: WORKER_CARD_META,
  },
  {
    name: "CollabBus",
    description: "Inspect a collaboration group, post to a peer or all peers, list messages, or close the group.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["action", "group_id"],
      properties: {
        action: { type: "string", enum: ["status", "post", "list_messages", "close"] },
        group_id: { type: "string" },
        to: { type: "string", description: "Peer handle or all for post." },
        kind: { type: "string", enum: ["note", "question", "answer", "handoff", "review_finding", "blocker", "decision"] },
        subject: { type: "string" },
        body: { type: "string" },
        client_msg_id: { type: "string" },
        after_seq: { type: "integer", minimum: 0 },
        conversation_id,
      },
    },
  },
  {
    name: "ListHarnesses",
    title: "List harnesses & policy",
    annotations: {
      title: "List harnesses & policy",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "List enabled CLI harnesses, model profiles for enabled harnesses (roles, aliases, supportedEfforts, allowedEfforts, defaultEffort, userGatedEfforts, optional roleEfforts overrides for execution and advisor), active default/fallback profiles, maxWorkers, and dispatch policy (delegationMode 'on-demand' | 'prefer-workers' | 'strict-workers', collabMode 'off' | 'on-demand' | 'auto-batch', auditOnly (when true only read-only Advisor audits are allowed and execution/write worker dispatches are blocked), requireAudit (when true the Stop hook enforces a completed read-only Advisor audit after non-exempt workspace edits), runtime-enforced enableParallel, autoFallback (default false; when false failed primary workers return fallback_candidate metadata to the Orchestrator instead of silently switching models), plus Orchestrator advisory rules skipFrontend/skipPureText/skipTrivial/advisorReviewMode/customNotes). Never returns harness environment secrets.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "OpenMonitor",
    title: "Open Workers Monitor",
    annotations: {
      title: "Open Workers Monitor",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "Open the real-time Workers Monitor side pane showing all running and finished worker jobs.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: OPEN_MONITOR_META,
  },
  {
    name: "app_list_jobs",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: list all tracked worker jobs newest-first for the Workers Monitor UI.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_get_job",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: fetch a job summary, prompt, final output, error, and incremental events since since_seq.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to inspect.",
        },
        since_seq: {
          type: "integer",
          minimum: 0,
          description: "Return events with seq greater than this cursor. Defaults to 0.",
        },
        known_version: {
          type: "string",
          description: "Optional transcript version last seen by the client; when changed externally, returns full events with reset_events=true.",
        },
        before_seq: {
          type: "integer",
          minimum: 1,
          description: "Optional exclusive upper seq cursor to stream earlier events (seq < before_seq).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 300,
          description: "Maximum number of events to return per chunk (default 120 for initial/backward pages, up to 300).",
        },
      },
      required: ["job_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_cancel_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: cancel a queued or running worker job and terminate its child process.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to cancel.",
        },
      },
      required: ["job_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_steer_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "App-only tool: steer a running, queued, or finished worker job with modes followup, steer, interrupt, clear_queue, edit_followup, remove_followup, or replace_queue.",
    inputSchema: WORKER_STEER_SCHEMA,
    _meta: APP_ONLY_META,
  },
  {
    name: "app_rewind_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "App-only tool: rewind a native CLI session transcript with automatic backup and Monitor timeline refresh.",
    inputSchema: REWIND_SESSION_SCHEMA,
    _meta: APP_ONLY_META,
  },
  {
    name: "app_fork_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "App-only tool: fork a native CLI session transcript into a new session ID, optionally starting a prompt immediately.",
    inputSchema: FORK_SESSION_SCHEMA,
    _meta: APP_ONLY_META,
  },
  {
    name: "app_delete_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: permanently delete a native CLI session's native files/database rows and its plugin jobs, history.json entries, live signals, and cached session routing.",
    inputSchema: DELETE_SESSION_SCHEMA,
    _meta: APP_ONLY_META,
  },
  {
    name: "app_bulk_delete_sessions",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: bulk delete terminal sessions/jobs (optionally native CLI session files and database rows) by scope, protecting any session with active jobs.",
    inputSchema: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["all", "conversation", "older_than", "job_ids"],
          default: "all",
          description: "Selection scope for bulk deletion (default 'all').",
        },
        conversation_id: {
          type: "string",
          description: "Conversation id for scope='conversation'.",
        },
        workdir: {
          type: "string",
          description: "Workspace directory for scope='conversation' groups without conversation_id.",
        },
        unlinked: {
          type: "boolean",
          description: "When true for scope='conversation', match jobs with neither conversation_id nor workdir.",
        },
        older_than_days: {
          type: "integer",
          minimum: 1,
          description: "For scope='older_than', select sessions whose latest activity is at least this many days old.",
        },
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Explicit tracked job ids for scope='job_ids'.",
        },
        delete_cli_files: {
          type: "boolean",
          default: true,
          description: "Also delete native CLI on-disk files/database rows (default true).",
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_clear_finished",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: remove all finished (done/error/cancelled) jobs from the tracked job list.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_get_config",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: return the active user config, config.json path, and data directory.",
    inputSchema: {
      type: "object",
      properties: {
        prewarm: {
          type: "boolean",
          description: "Optional: kick off background probe and model discovery cache warming.",
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_save_config",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: validate and atomically save a full user config object, applying live reload and maxWorkers changes.",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "object",
          description: "Complete UserConfig object to validate and save.",
        },
        expected_revision: {
          type: "string",
          description:
            "Optional config revision from app_get_config for optimistic concurrency. Rejects save if config changed unless force is true.",
        },
        force: {
          type: "boolean",
          description:
            "When true, bypasses expected_revision mismatch rejection and overwrites config.",
        },
      },
      required: ["config"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_reset_config",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: reset config.json to the built-in defaults and apply them live.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_probe_harnesses",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "App-only tool: probe configured harness binaries in parallel (resolved path plus --version with a 5s timeout). Defaults to enabled harnesses only unless include_disabled is true or harness_ids are explicitly provided.",
    inputSchema: {
      type: "object",
      properties: {
        harness_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of harness ids to probe. Defaults to enabled configured harnesses.",
        },
        include_disabled: {
          type: "boolean",
          default: false,
          description:
            "When true, also probe configured disabled harnesses. Defaults to false (enabled harnesses only) unless explicit harness_ids are provided.",
        },
        force: {
          type: "boolean",
          description: "Bypass the short-lived probe cache and re-run all probes.",
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_discover_models",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "App-only tool: discover locally available models from harness config files and read-only CLI listing commands. Never returns credentials. Defaults to enabled harnesses only unless include_disabled is true or harness_ids are explicitly provided.",
    inputSchema: {
      type: "object",
      properties: {
        harness_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of harness ids to discover. Defaults to enabled configured harnesses.",
        },
        include_disabled: {
          type: "boolean",
          default: false,
          description:
            "When true, also discover models for configured disabled harnesses. Defaults to false (enabled harnesses only) unless explicit harness_ids are provided.",
        },
        force: {
          type: "boolean",
          description: "Bypass the short-lived discovery cache and re-scan all harnesses.",
        },
        draft_harnesses: {
          type: "object",
          description:
            "Optional map of draft harness configs (keyed by harness id) to merge into an ephemeral config for model discovery before saving. Never persisted.",
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_worktree_action",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "App-only tool: inspect a tracked job worktree diff, safely apply its changes to the main workspace, or remove it (only paths inside <tmpdir>/harnesses-worktrees/).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id with a tracked worktree.",
        },
        action: {
          type: "string",
          enum: ["diff", "apply", "remove"],
          description: "Worktree action to perform.",
        },
      },
      required: ["job_id", "action"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_usage_analytics",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: aggregate per-job TTFT, TPS, cache-hit, token usage, and elapsed-time analytics by model and conversation.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ["all", "24h", "7d", "30d"],
          description: "Optional time window filter relative to now. Defaults to 'all'.",
        },
        conversation_id: {
          type: "string",
          description: "Optional conversation id filter.",
        },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_select_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: focus a specific worker job_id in the Workers Monitor side pane.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to focus in Workers Monitor.",
        },
      },
      required: ["job_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_list_collab_groups",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: list active, closed, and archived collaboration groups for the Workers Monitor Collab tab.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_get_collab_group",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: fetch collaboration group status, peer cards, changed-file summaries, and messages after after_seq.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: {
          type: "string",
          description: "Collaboration group id (cg_<16hex>).",
        },
        after_seq: {
          type: "integer",
          minimum: 0,
          description: "Return messages with seq greater than this cursor. Defaults to 0.",
        },
      },
      required: ["group_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_collab_post",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "App-only tool: post a coordinator message into an active collaboration group (delivering live, to waiters, or waking standby/done peers).",
    inputSchema: {
      type: "object",
      properties: {
        group_id: {
          type: "string",
          description: "Active collaboration group id (cg_<16hex>).",
        },
        to: {
          type: "string",
          description: "Recipient peer handle or 'all'.",
        },
        kind: {
          type: "string",
          enum: [...COLLAB_MESSAGE_KINDS],
          description: "Message kind (defaults to 'note').",
        },
        subject: {
          type: "string",
          description: "Optional short subject.",
        },
        body: {
          type: "string",
          description: "Message body.",
        },
      },
      required: ["group_id", "to", "body"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_close_collab_group",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    description:
      "App-only tool: close an active collaboration group, cancelling standby peers and in-flight bindings.",
    inputSchema: {
      type: "object",
      properties: {
        group_id: {
          type: "string",
          description: "Collaboration group id (cg_<16hex>).",
        },
      },
      required: ["group_id"],
    },
    _meta: APP_ONLY_META,
  },
  {
    name: "app_collab_join_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    description:
      "App-only tool: resume one or more existing idle CLI sessions into an active collaboration group (or create a new named group) from Workers Monitor.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Optional single worker job_id whose session will join the collaboration group.",
        },
        job_ids: {
          type: "array",
          maxItems: 20,
          items: { type: "string" },
          description: "Optional list of worker job_ids whose sessions will join the collaboration group together.",
        },
        session_id: {
          type: "string",
          description: "Optional explicit CLI session_id to resume into the collaboration group.",
        },
        harness: {
          type: "string",
          description: "Optional harness id scope when resolving session_id.",
        },
        group_id: {
          type: "string",
          description: "Optional active collaboration group id (cg_<16hex>) to join. Omit to create a new group.",
        },
        group_name: {
          type: "string",
          description: "Optional custom display name when creating a new collaboration group.",
        },
        prompt: {
          type: "string",
          description: "Instruction delivered to the resumed session(s) upon joining the group.",
        },
        peer_handle: COLLAB_PROPERTIES.peer_handle,
        owned_paths: COLLAB_PROPERTIES.owned_paths,
        wake_on: COLLAB_PROPERTIES.wake_on,
        max_wake_rounds: COLLAB_PROPERTIES.max_wake_rounds,
      },
      required: ["prompt"],
    },
    _meta: APP_ONLY_META,
  },
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

export function getToolDefinition(name: string): ToolDefinition | undefined {
  return TOOL_MAP.get(name);
}
