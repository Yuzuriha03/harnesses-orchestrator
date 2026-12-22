#!/usr/bin/env node

// mcp-server/src/server.ts
import fs18 from "node:fs";
import os9 from "node:os";
import path20 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { spawnSync as spawnSync5 } from "node:child_process";

// mcp-server/src/config.ts
var SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
];
var PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
var SERVER_INFO = {
  name: "harnesses-orchestrator",
  version: "1.0.0"
};
var MONITOR_URI = "ui://harnesses-orchestrator/monitor.html";
var MONITOR_MIME = "text/html;profile=mcp-app";
var MONITOR_NAME = "Workers Monitor";
var MONITOR_DESCRIPTION = "Real-time side pane monitor, usage analytics, and settings for parallel external CLI workers.";
var WORKER_CARD_URI = "ui://harnesses-orchestrator/worker-card.html";
var WORKER_CARD_NAME = "Worker Card";
var WORKER_CARD_DESCRIPTION = "Inline live status card for delegated CLI workers in the conversation.";
var MAX_TIMEOUT_SECONDS = 86400;
var MAX_STORED_JOBS = 100;
var MAX_EVENTS_PER_JOB = 2e3;
var MAX_EVENT_TEXT_CHARS = 8192;
var PROMPT_PREVIEW_CHARS = 180;
var MAX_SESSIONS = 500;
var MAX_ACTIVITY_CHARS = 240;
var MAX_STDERR_TAIL_CHARS = 4e3;
var MAX_WORKERS_LIMIT = 32;
function getMaxWorkers(env = process.env) {
  const raw = env.HARNESSES_MAX_WORKERS ?? env.CODEX_MAX_WORKERS ?? "10";
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(MAX_WORKERS_LIMIT, Math.max(1, parsed));
}

// mcp-server/src/util.ts
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
function clipText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}
function singleLine(text) {
  return text.replace(/\s+/g, " ").trim();
}
function formatJsonText(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
var TOOL_ARG_PRIORITY_KEYS = [
  "toolSummary",
  "toolAction",
  "description",
  "summary",
  "title",
  "path",
  "file_path",
  "filePath",
  "Path",
  "command",
  "CommandLine",
  "cmd",
  "pattern",
  "query",
  "glob",
  "offset",
  "limit",
  "StartLine",
  "EndLine",
  "timeout"
];
function formatToolArgs(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value;
    const ordered = {};
    for (const key of TOOL_ARG_PRIORITY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        ordered[key] = record[key];
      }
    }
    for (const key of Object.keys(record)) {
      if (!Object.prototype.hasOwnProperty.call(ordered, key)) {
        ordered[key] = record[key];
      }
    }
    try {
      return JSON.stringify(ordered, null, 2);
    } catch {
      return String(value);
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
function contentToText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const record = part;
        if (typeof record.text === "string") return record.text;
        if (typeof record.content === "string") return record.content;
        if (typeof record.output === "string") return record.output;
      }
      return "";
    }).filter((part) => part.trim().length > 0).join("\n");
  }
  if (value && typeof value === "object") {
    const record = value;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (record.content !== void 0) {
      const nested = contentToText(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (record.output !== void 0) {
      const nested = contentToText(record.output);
      if (nested.trim()) return nested;
    }
  }
  if (value === void 0 || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
function extractErrorDetail(value) {
  if (value === void 0 || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object") {
    const record = value;
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message.trim();
    }
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error.trim();
    }
    if (record.error !== void 0) {
      const nested = extractErrorDetail(record.error);
      if (nested) return nested;
    }
    if (typeof record.detail === "string" && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.reason === "string" && record.reason.trim()) {
      return record.reason.trim();
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

// mcp-server/src/agent-names.ts
var MAX_AGENT_NAME_CHARS = 48;
var UPPERCASE_ACRONYMS = /* @__PURE__ */ new Set([
  "ai",
  "api",
  "acp",
  "ci",
  "cd",
  "cli",
  "cpu",
  "css",
  "db",
  "dom",
  "dsh",
  "e2e",
  "ffi",
  "gpu",
  "html",
  "http",
  "https",
  "id",
  "ide",
  "io",
  "js",
  "json",
  "jsonl",
  "jwt",
  "lru",
  "mcp",
  "md",
  "os",
  "pr",
  "qa",
  "rpc",
  "sdk",
  "sql",
  "ssh",
  "svg",
  "tls",
  "ts",
  "ui",
  "uri",
  "url",
  "ux",
  "vm",
  "xml",
  "yaml"
]);
function titleizeToken(word) {
  const lower = word.toLowerCase();
  if (UPPERCASE_ACRONYMS.has(lower)) return lower.toUpperCase();
  if (/^[A-Z0-9]{2,}$/.test(word)) return word;
  return word.charAt(0).toUpperCase() + word.slice(1);
}
function normalizeAgentName(raw) {
  const cleaned = singleLine(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (/\s/.test(cleaned) || /[^\x20-\x7e]/.test(cleaned)) {
    return cleaned.length > MAX_AGENT_NAME_CHARS ? cleaned.slice(0, MAX_AGENT_NAME_CHARS).trim() : cleaned;
  }
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(cleaned)) {
    const words = cleaned.split(/[-_]+/).filter(Boolean).slice(0, 5);
    const titled2 = words.map(titleizeToken).join(" ");
    return titled2.length > MAX_AGENT_NAME_CHARS ? titled2.slice(0, MAX_AGENT_NAME_CHARS).trim() : titled2;
  }
  const titled = titleizeToken(cleaned);
  return titled.length > MAX_AGENT_NAME_CHARS ? titled.slice(0, MAX_AGENT_NAME_CHARS).trim() : titled;
}
function deriveAgentNameFromPrompt(prompt, role) {
  const stripped = prompt.replace(/^\[Attached Context Files[\s\S]*?\]\s*/i, "").trim();
  const sample = stripped.slice(0, 600).toLowerCase();
  if (role === "advisor") {
    if (/\b(security|vuln|auth|permission|sandbox|redact|secret|audit)\b|安全|审计/.test(sample)) {
      return "Security Auditor";
    }
    if (/\b(arch|design|schema|plan|protocol|rfc|spec)\b|架构|设计/.test(sample)) {
      return "Architecture Advisor";
    }
    if (/\b(perf|latency|memory|benchmark|optimi[sz])\b|性能/.test(sample)) {
      return "Performance Advisor";
    }
    return "Code Reviewer";
  }
  if (/\b(test|spec|jest|vitest|pytest|unit test|integration test|regression|coverage)\b|测试/.test(sample)) {
    return "Test Engineer";
  }
  if (/\b(debug|fix|bug|crash|error|race|deadlock|leak|broken|failing)\b|修复|排查/.test(sample)) {
    return "Bug Debugger";
  }
  if (/\b(refactor|migrat|rename|extract|split|clean ?up|moderniz)\b|重构|迁移/.test(sample)) {
    return "Code Refactorer";
  }
  if (/\b(audit|review|inspect|investigat|analy[sz]|explor|research|trace|understand)\b|分析|调研|审计/.test(sample)) {
    return "Codebase Researcher";
  }
  if (/\b(build|deploy|release|ci|workflow|docker|script|install|package|bundle)\b|构建|部署|脚本/.test(sample)) {
    return "Build Engineer";
  }
  if (/\b(doc|readme|comment|changelog|translat)\b|文档|注释/.test(sample)) {
    return "Docs Writer";
  }
  return "Implementation Worker";
}
function assignAgentName(options) {
  const base = normalizeAgentName(options.explicitName ?? "") || normalizeAgentName(options.label ?? "") || deriveAgentNameFromPrompt(options.prompt, options.role);
  const taken = /* @__PURE__ */ new Set();
  for (const name of options.existingNames) {
    const clean = name.trim().toLowerCase();
    if (clean) taken.add(clean);
  }
  if (!taken.has(base.toLowerCase())) {
    return base;
  }
  for (let suffix = 2; suffix < 1e3; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base} ${Date.now() % 1e4}`;
}

// mcp-server/src/effort.ts
var VALID_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent"
];
function effortRank(effort) {
  return VALID_REASONING_EFFORTS.indexOf(effort);
}
function compareEffort(a, b) {
  const rankA = effortRank(a);
  const rankB = effortRank(b);
  if (rankA === -1 || rankB === -1) return 0;
  return rankA - rankB;
}
var PI_MODEL_ALIASES = {};
var MODEL_SUPPORTED_EFFORTS = {};
var MODEL_DEFAULT_EFFORT = {};
function getDefaultModel(env = process.env) {
  return env.HARNESSES_DEFAULT_MODEL?.trim() || env.CODEX_DEFAULT_MODEL?.trim() || "";
}
function canonicalPiModel(model) {
  const alias = PI_MODEL_ALIASES[model];
  if (alias) return alias;
  if (model.startsWith("pi:")) return model.slice(3);
  return model;
}

// mcp-server/src/tool-definitions.ts
var APP_ONLY_META = {
  ui: {
    visibility: ["app"]
  }
};
var WORKER_CARD_META = {
  ui: {
    resourceUri: WORKER_CARD_URI
  }
};
var OPEN_MONITOR_META = {
  ui: {
    resourceUri: MONITOR_URI
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Workers Monitor", hideFloatingComposer: true },
      { type: "global", title: "Workers Monitor" }
    ]
  }
};
var EFFORT_ENUM = [...VALID_REASONING_EFFORTS];
var SANDBOX_ENUM = [
  "read-only",
  "workspace-write",
  "danger-full-access"
];
var WORKER_EXEC_SCHEMA = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Clear, self-contained task instruction for the worker."
    },
    label: {
      type: "string",
      description: "Optional short human-readable label for the job."
    },
    agent_name: {
      type: "string",
      description: "Optional Antigravity-style 2-4 word job-title role for this worker (for example 'Dispatch Auditor', 'Auth Refactorer', 'Test Engineer'). Derived automatically from label/prompt if omitted and preserved across resumed/steered turns."
    },
    workdir: {
      type: "string",
      description: "Working directory for the task. Must exist. Defaults to the server current directory."
    },
    harness: {
      type: "string",
      description: "Optional harness id override. Supports three tiers: 13 native CLI harnesses ('pi', 'codex', 'claude', 'gemini', 'opencode', 'dsh', 'copilot', 'cursor', 'qwen', 'kimi', 'droid', 'amp', 'goose'), the universal 'acp' Agent Client Protocol harness (configured id with a command in config.json), or a custom harness id from config.json. Disabled harnesses must be enabled in Workers Monitor Settings or config.json first."
    },
    model: {
      type: "string",
      description: "Model slug or configured ModelProfile id/alias (or '<harnessId>:<model>'). Defaults to the configured defaultExecutionProfile (or defaultAdvisorProfile when role is 'advisor')."
    },
    role: {
      type: "string",
      enum: ["execution", "advisor"],
      description: "Optional dispatch role. 'execution' (or omitted) resolves defaultExecutionProfile; 'advisor' resolves defaultAdvisorProfile and defaults reasoning_effort to policy.advisorDefaultEffort. Explicit model/harness overrides win."
    },
    reasoning_effort: {
      type: "string",
      enum: EFFORT_ENUM,
      description: "Optional reasoning depth within the target model's supportedEfforts (for example low, medium, high, xhigh, max, ultra, or persistent). Call ListHarnesses to inspect each configured model's supported and user-gated efforts."
    },
    allow_user_gated_effort: {
      type: "boolean",
      default: false,
      description: "Set to true ONLY when the user explicitly requested an advisor reasoning_effort listed in policy.advisorUserGatedEfforts or above policy.advisorMaxProactiveEffort."
    },
    sandbox: {
      type: "string",
      enum: SANDBOX_ENUM,
      default: "workspace-write",
      description: "Sandbox policy. Codex, DeepSeek Harness (dsh), Claude, Gemini, OpenCode, Cursor, Qwen, Droid, and universal ACP harnesses support all three modes (ACP enforces permissions per tool request). Pi CLI restricts 'read-only' to tools read,grep,find,ls, and by default rejects an explicit or per-profile 'workspace-write' while using 'read-only' for an inherited 'workspace-write' default. On Windows (win32), enabling mapWorkspaceWriteToFullAccess on the Pi harness maps non-advisor execution 'workspace-write' to 'danger-full-access' (never escalated on fallback into Pi); on other platforms Pi still rejects explicit/per-profile 'workspace-write' and downgrades inherited defaults to 'read-only'. Copilot, Kimi, Amp, and Goose headless modes require 'danger-full-access'. Execution defaults to 'workspace-write' and Advisor defaults to 'read-only'. Full access can also be requested explicitly or set via per-profile or top-level defaultSandbox."
    },
    worktree: {
      type: "boolean",
      description: "Run in an isolated detached Git worktree tracked by the orchestrator across all backends (including Codex, Pi, DeepSeek Harness, and universal harnesses)."
    },
    skip_git_repo_check: {
      type: "boolean",
      default: true,
      description: "Allow Codex to run outside a Git repository. Defaults to true."
    },
    context_files: {
      type: "array",
      items: { type: "string" },
      description: "Optional list of workspace-relative (or absolute) file paths inside workdir to mount as structured context hints at the top of the worker prompt."
    },
    conversation_id: {
      type: "string",
      description: "Optional owning Antigravity main conversation ID (from <user_information> Conversation ID) so Workers Monitor groups workers under their parent conversation."
    },
    conversation_title: {
      type: "string",
      description: "Optional short human-readable title (2-8 words) of the owning main conversation for display in Workers Monitor."
    }
  },
  required: ["prompt"]
};
var WORKER_STEER_SCHEMA = {
  type: "object",
  properties: {
    job_id: {
      type: "string",
      description: "Tracked job id to steer."
    },
    prompt: {
      type: "string",
      description: "Steering instruction to deliver to the worker session. Required for mode='followup', 'steer', and 'interrupt'; optional for mode='edit_followup' when updating a queued item."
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
        "replace_queue"
      ],
      default: "followup",
      description: "'followup' (default) queues the instruction until the current turn finishes; 'steer' injects live mid-turn steering when the backend supports it and otherwise queues at the front; 'interrupt' stops the current turn and resumes immediately with the new instruction; 'clear_queue' clears all pending follow-ups; 'edit_followup' edits and/or reorders one queued follow-up by followup_id or followup_index; 'remove_followup' removes one queued follow-up; 'replace_queue' replaces the entire queued follow-up list."
    },
    followup_id: {
      type: "string",
      description: "Target queued follow-up ID for mode='edit_followup' or 'remove_followup' (from JobDetail.queued_followups or CheckTasks)."
    },
    followup_index: {
      type: "integer",
      minimum: 0,
      description: "0-based queue index for mode='edit_followup' or 'remove_followup' when followup_id is omitted."
    },
    new_index: {
      type: "integer",
      minimum: 0,
      description: "Optional new 0-based queue position when reordering an item with mode='edit_followup'."
    },
    queue: {
      type: "array",
      description: "Replacement list of queued follow-ups for mode='replace_queue' (0 to 10 items).",
      items: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          reasoning_effort: { type: "string", enum: EFFORT_ENUM },
          label: { type: "string" },
          allow_user_gated_effort: { type: "boolean" },
          followup_id: { type: "string" }
        },
        required: ["prompt"]
      }
    },
    preserve_queue: {
      type: "boolean",
      default: false,
      description: "Only for mode='interrupt'. When false (default), clears any queued pending follow-ups when interrupting; set true to preserve them onto the new interrupted turn."
    },
    reasoning_effort: {
      type: "string",
      enum: EFFORT_ENUM,
      description: "Optional reasoning depth override for the steered instruction."
    },
    allow_user_gated_effort: {
      type: "boolean",
      default: false,
      description: "Set to true ONLY when the user explicitly requested a user-gated advisor reasoning_effort."
    },
    label: {
      type: "string",
      description: "Optional short human-readable label for the steered job."
    }
  },
  required: ["job_id"]
};
var REWIND_SESSION_SCHEMA = {
  type: "object",
  properties: {
    job_id: {
      type: "string",
      description: "Tracked job id whose native CLI session should be rewound (alternative to session_id)."
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to rewind (alternative to job_id)."
    },
    backend: {
      type: "string",
      description: "Native CLI backend type (claude, codex, pi, dsh, etc.). Inferred from the tracked job when omitted."
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides."
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts."
    },
    mode: {
      type: "string",
      enum: ["before_error", "to_line", "to_seq", "drop_last_turns"],
      description: "Rewind mode. Defaults to before_error when the transcript ends in an error, otherwise drop_last_turns."
    },
    to_line: {
      type: "integer",
      minimum: 1,
      description: "For mode='to_line', keep native lines 1..to_line (inclusive)."
    },
    to_seq: {
      type: "integer",
      minimum: 1,
      description: "For mode='to_seq', keep lines through the native line containing StreamEvent.seq."
    },
    drop_turns: {
      type: "integer",
      minimum: 1,
      description: "For mode='drop_last_turns', number of trailing user turns to drop (default 1)."
    }
  }
};
var DELETE_SESSION_SCHEMA = {
  type: "object",
  properties: {
    job_id: {
      type: "string",
      description: "Tracked job id to delete (alternative to session_id). Also removes the job from plugin history and Monitor live state."
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to delete (alternative to job_id). Removes all matching terminal jobs and native CLI session storage."
    },
    backend: {
      type: "string",
      description: "Native CLI backend type. Inferred from the tracked job or session routing when omitted."
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides."
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts."
    },
    delete_cli_files: {
      type: "boolean",
      description: "Also delete the native CLI's on-disk session files/database rows (default true). Set false to remove only plugin job/history tracking."
    }
  }
};
var FORK_SESSION_SCHEMA = {
  type: "object",
  properties: {
    job_id: {
      type: "string",
      description: "Tracked job id whose native CLI session should be forked (alternative to session_id)."
    },
    session_id: {
      type: "string",
      description: "Native CLI session id to fork (alternative to job_id)."
    },
    backend: {
      type: "string",
      description: "Native CLI backend type. Inferred from the tracked job or session routing when omitted."
    },
    harness: {
      type: "string",
      description: "Harness id override used to resolve backend and harness environment overrides."
    },
    workdir: {
      type: "string",
      description: "Original working directory used to locate project-scoped session transcripts."
    },
    before_error: {
      type: "boolean",
      default: false,
      description: "When true, fork only the clean history strictly before the trailing error block."
    },
    to_line: {
      type: "integer",
      minimum: 1,
      description: "Fork only native lines 1..to_line."
    },
    to_seq: {
      type: "integer",
      minimum: 1,
      description: "Fork only history through StreamEvent.seq."
    },
    prompt: {
      type: "string",
      description: "Optional follow-up prompt to immediately run on the forked session."
    },
    async: {
      type: "boolean",
      description: "Run the optional prompt asynchronously (default true). When false, run synchronously and return the completed job."
    },
    label: {
      type: "string",
      description: "Optional label for the forked session/job."
    }
  }
};
var TOOL_DEFINITIONS = [
  {
    name: "RunTask",
    title: "Run task",
    annotations: {
      title: "Run task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Run a coding, debugging, or analysis task synchronously via a configured CLI harness (native CLI, ACP, or custom template) and stream live progress in Workers Monitor.",
    inputSchema: WORKER_EXEC_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "StartTask",
    title: "Start background task",
    annotations: {
      title: "Start background task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Start a configured CLI harness task asynchronously in the bounded background worker pool and immediately return a job summary. Use with WaitTasks for parallel execution.",
    inputSchema: WORKER_EXEC_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "CheckTasks",
    title: "Check task status",
    annotations: {
      title: "Check task status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Return JSON summaries for specified tracked jobs, or all tracked jobs when job_ids is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of job ids to inspect."
        },
        tail_events: {
          type: "integer",
          minimum: 0,
          maximum: 50,
          description: "Optional number of recent timeline events (0-50) to include per job so the Orchestrator can inspect live progress (thinking, tool calls, tool results, errors) before deciding whether to steer or cancel."
        }
      }
    },
    _meta: WORKER_CARD_META
  },
  {
    name: "WaitTasks",
    title: "Wait for tasks",
    annotations: {
      title: "Wait for tasks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Wait up to timeout_seconds for the specified jobs to finish, then return formatted output blocks including [session_id: ...] and [worktree: ...] when present.",
    inputSchema: {
      type: "object",
      properties: {
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "Job ids to wait for."
        },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: MAX_TIMEOUT_SECONDS,
          description: "Maximum seconds to wait (1-86400). Defaults to 150 (safely below 3-minute MCP tool-call limits)."
        },
        mode: {
          type: "string",
          enum: ["all", "any"],
          default: "all",
          description: "'all' waits for every job_id to finish (default). 'any' returns as soon as any single specified job finishes so the Orchestrator can process completed results while slower jobs keep running."
        }
      },
      required: ["job_ids"]
    },
    _meta: WORKER_CARD_META
  },
  {
    name: "CancelTask",
    title: "Cancel task",
    annotations: {
      title: "Cancel task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Cancel one or more queued or running worker jobs (terminating child process trees, clearing queued follow-ups, and releasing worker pool slots once child processes settle).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Single job id to cancel (alternative to job_ids)."
        },
        job_ids: {
          type: "array",
          items: { type: "string" },
          description: "One or more job ids to cancel."
        },
        reason: {
          type: "string",
          description: "Optional concise reason for cancellation (defaults to 'Cancelled by orchestrator.')."
        }
      }
    },
    _meta: WORKER_CARD_META
  },
  {
    name: "ResumeTask",
    title: "Resume task",
    annotations: {
      title: "Resume task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Resume a previous worker session with a follow-up prompt across the 13 native CLI harnesses (Pi, Codex, Claude, Gemini, OpenCode, DeepSeek Harness, Copilot, Cursor, Qwen, Kimi, Droid, Amp, Goose \u2014 using each CLI's native resume flag/continue mode), the universal 'acp' harness (session/load with an explicit session_id), or custom harnesses (resumeArgsTemplate). DeepSeek Harness and Droid require an explicit session_id. Routes to the originally recorded backend/model when model is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Follow-up instruction for the resumed worker session."
        },
        session_id: {
          type: "string",
          description: "Session id to resume. Must not start with '-'. Omit to continue the most recent session (--continue / --last); DeepSeek Harness (dsh) requires an explicit session_id."
        },
        label: {
          type: "string",
          description: "Optional short human-readable label for the resumed job."
        },
        agent_name: {
          type: "string",
          description: "Optional Antigravity-style subagent role name override. Automatically inherited from the resumed session if omitted."
        },
        sandbox: {
          type: "string",
          enum: SANDBOX_ENUM,
          description: "Optional sandbox override. Omit to inherit the original session's sandbox policy. Pi CLI restricts 'read-only' to tools read,grep,find,ls, and by default rejects an explicit or per-profile 'workspace-write' while using 'read-only' for an inherited 'workspace-write' default (never escalated on fallback into Pi). On Windows (win32), enabling mapWorkspaceWriteToFullAccess on the Pi harness maps non-advisor execution 'workspace-write' to 'danger-full-access'; on other platforms Pi rejects explicit 'workspace-write' overrides."
        },
        workdir: {
          type: "string",
          description: "Working directory to run in. Must exist."
        },
        harness: {
          type: "string",
          description: "Optional harness id override. Omit to reuse the recorded harness for session_id."
        },
        model: {
          type: "string",
          description: "Optional model override. Omit to reuse the recorded backend/model for session_id."
        },
        reasoning_effort: {
          type: "string",
          enum: EFFORT_ENUM,
          description: "Optional reasoning depth override."
        },
        allow_user_gated_effort: {
          type: "boolean",
          default: false,
          description: "Set to true ONLY when the user explicitly requested a user-gated advisor reasoning_effort."
        },
        async: {
          type: "boolean",
          default: false,
          description: "When true, start the resumed session asynchronously in the background worker pool and return the job summary immediately (pair with WaitTasks). Recommended for non-trivial follow-up work."
        },
        conversation_id: {
          type: "string",
          description: "Optional owning Antigravity main conversation ID. Automatically inherited from the resumed session if omitted."
        },
        conversation_title: {
          type: "string",
          description: "Optional short title of the owning main conversation. Automatically inherited from the resumed session if omitted."
        }
      },
      required: ["prompt"]
    },
    _meta: WORKER_CARD_META
  },
  {
    name: "RewindSession",
    title: "Rewind session",
    annotations: {
      title: "Rewind session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    description: "Truncate a native CLI session transcript (before a trailing error, to a line/event, or by dropping trailing user turns) with an automatic .bak backup before mutation. Refuses sessions with active jobs and evicts warm pooled sessions first. Supports Claude, Codex, Pi, DeepSeek Harness, Copilot, Gemini, Qwen, Kimi, Droid, Cursor, OpenCode (legacy JSON), and Goose (legacy JSONL).",
    inputSchema: REWIND_SESSION_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "ForkSession",
    title: "Fork session",
    annotations: {
      title: "Fork session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    description: "Clone a native CLI session transcript into a brand-new session ID (optionally truncated before an error or to a line/event), register routing metadata, and optionally run a follow-up prompt on the fork.",
    inputSchema: FORK_SESSION_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "DeleteSession",
    title: "Delete session",
    annotations: {
      title: "Delete session",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Permanently delete a native CLI session from both plugin tracking (terminal jobs, history.json, Monitor live state, SessionStore, and warm session pool) and the CLI's local on-disk session storage (transcript files, per-session directories, or SQLite rows). Refuses sessions or jobs that are still running or queued. Supports Claude, Codex, Pi, DSH, Copilot, Gemini, Qwen, Kimi, Droid, Cursor, OpenCode, and Goose.",
    inputSchema: DELETE_SESSION_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "SteerTask",
    title: "Steer task",
    annotations: {
      title: "Steer task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "Steer a running, queued, or finished worker session. Modes: 'followup' (default) queues an instruction that auto-resumes the same session after the current turn; 'steer' injects live mid-turn steering when the backend supports it and automatically falls back to front-of-queue delivery otherwise; 'interrupt' stops the current turn and resumes immediately with the new instruction (requires an already-emitted session_id for running jobs); 'clear_queue' clears pending follow-ups; 'edit_followup' edits and/or reorders a queued follow-up; 'remove_followup' removes one queued follow-up; 'replace_queue' replaces the entire queued follow-up list. The Orchestrator decides which mode fits best.",
    inputSchema: WORKER_STEER_SCHEMA,
    _meta: WORKER_CARD_META
  },
  {
    name: "ListHarnesses",
    title: "List harnesses & policy",
    annotations: {
      title: "List harnesses & policy",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "List enabled CLI harnesses, model profiles for enabled harnesses (roles, aliases, supported/default/user-gated efforts), active default/fallback profiles, maxWorkers, and dispatch policy (delegationMode 'on-demand' | 'prefer-workers' | 'strict-workers', runtime-enforced enableParallel & advisor effort limits, autoFallback (default false; when false failed primary workers return fallback_candidate metadata to the Orchestrator instead of silently switching models), plus Orchestrator advisory rules skipFrontend/skipPureText/skipTrivial/advisorReviewMode/customNotes). Never returns harness environment secrets.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "OpenMonitor",
    title: "Open Workers Monitor",
    annotations: {
      title: "Open Workers Monitor",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "Open the real-time Workers Monitor side pane showing all running and finished worker jobs.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: OPEN_MONITOR_META
  },
  {
    name: "app_list_jobs",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: list all tracked worker jobs newest-first for the Workers Monitor UI.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_get_job",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: fetch a job summary, prompt, final output, error, and incremental events since since_seq.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to inspect."
        },
        since_seq: {
          type: "integer",
          minimum: 0,
          description: "Return events with seq greater than this cursor. Defaults to 0."
        },
        known_version: {
          type: "string",
          description: "Optional transcript version last seen by the client; when changed externally, returns full events with reset_events=true."
        },
        before_seq: {
          type: "integer",
          minimum: 1,
          description: "Optional exclusive upper seq cursor to stream earlier events (seq < before_seq)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 300,
          description: "Maximum number of events to return per chunk (default 120 for initial/backward pages, up to 300)."
        }
      },
      required: ["job_id"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_cancel_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: cancel a queued or running worker job and terminate its child process.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to cancel."
        }
      },
      required: ["job_id"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_steer_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true
    },
    description: "App-only tool: steer a running, queued, or finished worker job with modes followup, steer, interrupt, clear_queue, edit_followup, remove_followup, or replace_queue.",
    inputSchema: WORKER_STEER_SCHEMA,
    _meta: APP_ONLY_META
  },
  {
    name: "app_rewind_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    description: "App-only tool: rewind a native CLI session transcript with automatic backup and Monitor timeline refresh.",
    inputSchema: REWIND_SESSION_SCHEMA,
    _meta: APP_ONLY_META
  },
  {
    name: "app_fork_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    description: "App-only tool: fork a native CLI session transcript into a new session ID, optionally starting a prompt immediately.",
    inputSchema: FORK_SESSION_SCHEMA,
    _meta: APP_ONLY_META
  },
  {
    name: "app_delete_session",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: permanently delete a native CLI session's native files/database rows and its plugin jobs, history.json entries, live signals, and cached session routing.",
    inputSchema: DELETE_SESSION_SCHEMA,
    _meta: APP_ONLY_META
  },
  {
    name: "app_clear_finished",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: remove all finished (done/error/cancelled) jobs from the tracked job list.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_get_config",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: return the active user config, config.json path, and data directory.",
    inputSchema: {
      type: "object",
      properties: {
        prewarm: {
          type: "boolean",
          description: "Optional: kick off background probe and model discovery cache warming."
        }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_save_config",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: validate and atomically save a full user config object, applying live reload and maxWorkers changes.",
    inputSchema: {
      type: "object",
      properties: {
        config: {
          type: "object",
          description: "Complete UserConfig object to validate and save."
        },
        expected_revision: {
          type: "string",
          description: "Optional config revision from app_get_config for optimistic concurrency. Rejects save if config changed unless force is true."
        },
        force: {
          type: "boolean",
          description: "When true, bypasses expected_revision mismatch rejection and overwrites config."
        }
      },
      required: ["config"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_reset_config",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: reset config.json to the built-in defaults and apply them live.",
    inputSchema: {
      type: "object",
      properties: {}
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_probe_harnesses",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    description: "App-only tool: probe configured harness binaries in parallel (resolved path plus --version with a 5s timeout). Defaults to enabled harnesses only unless include_disabled is true or harness_ids are explicitly provided.",
    inputSchema: {
      type: "object",
      properties: {
        harness_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of harness ids to probe. Defaults to enabled configured harnesses."
        },
        include_disabled: {
          type: "boolean",
          default: false,
          description: "When true, also probe configured disabled harnesses. Defaults to false (enabled harnesses only) unless explicit harness_ids are provided."
        },
        force: {
          type: "boolean",
          description: "Bypass the short-lived probe cache and re-run all probes."
        }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_discover_models",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true
    },
    description: "App-only tool: discover locally available models from harness config files and read-only CLI listing commands. Never returns credentials. Defaults to enabled harnesses only unless include_disabled is true or harness_ids are explicitly provided.",
    inputSchema: {
      type: "object",
      properties: {
        harness_ids: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of harness ids to discover. Defaults to enabled configured harnesses."
        },
        include_disabled: {
          type: "boolean",
          default: false,
          description: "When true, also discover models for configured disabled harnesses. Defaults to false (enabled harnesses only) unless explicit harness_ids are provided."
        },
        force: {
          type: "boolean",
          description: "Bypass the short-lived discovery cache and re-scan all harnesses."
        },
        draft_harnesses: {
          type: "object",
          description: "Optional map of draft harness configs (keyed by harness id) to merge into an ephemeral config for model discovery before saving. Never persisted."
        }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_worktree_action",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false
    },
    description: "App-only tool: inspect a tracked job worktree diff, safely apply its changes to the main workspace, or remove it (only paths inside <tmpdir>/harnesses-worktrees/).",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id with a tracked worktree."
        },
        action: {
          type: "string",
          enum: ["diff", "apply", "remove"],
          description: "Worktree action to perform."
        }
      },
      required: ["job_id", "action"]
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_usage_analytics",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: aggregate per-job TTFT, TPS, cache-hit, token usage, and elapsed-time analytics by model and conversation.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ["all", "24h", "7d", "30d"],
          description: "Optional time window filter relative to now. Defaults to 'all'."
        },
        conversation_id: {
          type: "string",
          description: "Optional conversation id filter."
        }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: "app_select_job",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    description: "App-only tool: focus a specific worker job_id in the Workers Monitor side pane.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job id to focus in Workers Monitor."
        }
      },
      required: ["job_id"]
    },
    _meta: APP_ONLY_META
  }
];
var TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));
function getToolDefinition(name) {
  return TOOL_MAP.get(name);
}

// mcp-server/src/validation.ts
function asPropertySchema(value) {
  if (!value || typeof value !== "object") return {};
  return value;
}
function validateToolArguments(name, rawArgs) {
  const definition = getToolDefinition(name);
  if (!definition) {
    throw new Error(`Unknown tool: ${name}`);
  }
  let args = rawArgs;
  if (args === void 0 || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Error("'arguments' must be an object.");
  }
  const record = args;
  const schema = definition.inputSchema;
  const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!(key in record) || record[key] === void 0) {
      throw new Error(`'${key}' is required.`);
    }
  }
  for (const [key, rawSchema] of Object.entries(properties)) {
    if (!(key in record) || record[key] === void 0) continue;
    const value = record[key];
    const prop = asPropertySchema(rawSchema);
    const isRequired = required.includes(key);
    if (prop.type === "string") {
      if (typeof value !== "string") {
        throw new Error(`'${key}' must be a string.`);
      }
      if (isRequired && !value.trim()) {
        throw new Error(`'${key}' must be a non-empty string.`);
      }
    } else if (prop.type === "boolean") {
      if (typeof value !== "boolean") {
        throw new Error(`'${key}' must be a boolean.`);
      }
    } else if (prop.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value) || !Number.isSafeInteger(value)) {
        throw new Error(`'${key}' must be an integer.`);
      }
      const minimum = typeof prop.minimum === "number" ? prop.minimum : void 0;
      if (minimum !== void 0 && value < minimum) {
        throw new Error(`'${key}' must be >= ${minimum}.`);
      }
    } else if (prop.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`'${key}' must be an object.`);
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(value)) {
        throw new Error(`'${key}' must be an array.`);
      }
      if (isRequired && value.length === 0) {
        throw new Error(`'${key}' must be a non-empty array.`);
      }
      if (prop.items?.type === "string") {
        for (const item of value) {
          if (typeof item !== "string" || !item.trim() && name !== "CancelTask" && key !== "context_files") {
            throw new Error(`'${key}' must be an array of non-empty strings.`);
          }
        }
      }
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      throw new Error(
        `Invalid ${key} '${String(value)}'. Expected one of: ${prop.enum.join(", ")}.`
      );
    }
  }
  return record;
}

// mcp-server/src/jobs.ts
import { randomBytes as randomBytes2 } from "node:crypto";

// mcp-server/src/semaphore.ts
var SemaphoreAbortError = class extends Error {
  constructor(message = "Semaphore acquire was aborted.") {
    super(message);
    this.name = "AbortError";
  }
};
var Semaphore = class {
  _max;
  activeCount = 0;
  waiters = [];
  constructor(max) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Semaphore max must be a positive integer (got ${max}).`);
    }
    this._max = max;
  }
  get max() {
    return this._max;
  }
  get active() {
    return this.activeCount;
  }
  get pending() {
    return this.waiters.length;
  }
  /**
   * Adjust the maximum concurrency live. Raising the limit immediately
   * admits queued waiters; lowering it lets active work finish naturally.
   */
  setMax(max) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Semaphore max must be a positive integer (got ${max}).`);
    }
    this._max = max;
    this.drainWaiters();
  }
  acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(new SemaphoreAbortError());
    }
    if (this.activeCount < this._max) {
      this.activeCount += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise((resolve, reject) => {
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter = {
        grant: () => {
          cleanup();
          this.activeCount += 1;
          resolve(this.makeRelease());
        },
        reject: (error) => {
          cleanup();
          reject(error);
        }
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        waiter.reject(new SemaphoreAbortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.waiters.push(waiter);
    });
  }
  drainWaiters() {
    while (this.activeCount < this._max && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      next.grant();
    }
  }
  makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      this.drainWaiters();
    };
  }
};

// mcp-server/src/sessions.ts
var SessionStore = class {
  records = /* @__PURE__ */ new Map();
  maxSessions;
  constructor(maxSessions = MAX_SESSIONS) {
    this.maxSessions = Math.max(1, maxSessions);
  }
  set(sessionId, record) {
    const id = sessionId.trim();
    if (!id) return;
    if (this.records.has(id)) this.records.delete(id);
    const stored = {
      backend: record.backend,
      model: record.model
    };
    if (record.harness_id && record.harness_id !== record.backend) {
      stored.harness_id = record.harness_id;
    }
    if (record.reasoning_effort?.trim()) {
      stored.reasoning_effort = record.reasoning_effort.trim();
    }
    if (record.sandbox) {
      stored.sandbox = record.sandbox;
    }
    if (record.role === "execution" || record.role === "advisor") {
      stored.role = record.role;
    }
    if (record.worktree) {
      stored.worktree = record.worktree;
    }
    if (record.agent_name?.trim()) {
      stored.agent_name = record.agent_name.trim();
    }
    if (record.origin_worktree !== void 0) {
      stored.origin_worktree = record.origin_worktree;
    }
    if (record.conversation_id !== void 0) {
      stored.conversation_id = record.conversation_id?.trim() || null;
    }
    if (record.conversation_title !== void 0) {
      stored.conversation_title = record.conversation_title?.trim() || null;
    }
    this.records.set(id, stored);
    while (this.records.size > this.maxSessions) {
      const oldest = this.records.keys().next().value;
      if (oldest === void 0) break;
      this.records.delete(oldest);
    }
  }
  delete(sessionId) {
    return this.records.delete(sessionId);
  }
  get(sessionId) {
    const existing = this.records.get(sessionId);
    if (!existing) return void 0;
    this.records.delete(sessionId);
    this.records.set(sessionId, existing);
    return { ...existing };
  }
  get size() {
    return this.records.size;
  }
};

// mcp-server/src/process-utils.ts
import fs2 from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

// mcp-server/src/discovery.ts
import fs from "node:fs";
function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// mcp-server/src/process-utils.ts
function unresolvedWindowsShimError(file) {
  return new Error(
    `Refusing to execute Windows command shim '${file}': could not resolve it to a native executable or Node.js JS entrypoint. Configure the harness command to point directly at the native binary or JS entrypoint instead of a .cmd/.bat shim.`
  );
}
function assertWindowsCommandSafe(file, env = process.env) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return;
  if (!resolveWindowsShim(file, [], env)) {
    throw unresolvedWindowsShimError(file);
  }
}
function findShimNode(shimDir, env) {
  const localNode = path.join(shimDir, "node.exe");
  if (isFile(localNode)) return localNode;
  const envNode = env.npm_node_execpath?.trim() || env.NODE_EXE?.trim();
  if (envNode && isFile(envNode)) return envNode;
  if (process.execPath && isFile(process.execPath)) return process.execPath;
  return "node";
}
var DISALLOWED_SHIM_EXECUTABLES = /* @__PURE__ */ new Set([
  "node.exe",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "sh.exe",
  "bash.exe",
  "wscript.exe",
  "cscript.exe",
  "mshta.exe",
  "rundll32.exe"
]);
function isAllowedNativeShimTarget(candidatePath) {
  const base = path.basename(candidatePath).toLowerCase();
  if (!base.endsWith(".exe")) return false;
  if (DISALLOWED_SHIM_EXECUTABLES.has(base)) return false;
  return isFile(candidatePath);
}
var WINDOWS_SHELL_META_CHARS = /[&|<>^!]/;
function containsDisallowedEnvExpansion(raw) {
  const stripped = raw.replace(/%dp0%/gi, "").replace(/%~dp0/gi, "");
  return stripped.includes("%");
}
function expandAllowedDp0(raw, shimDir) {
  const dir = shimDir.endsWith(path.sep) ? shimDir : `${shimDir}${path.sep}`;
  return raw.replace(/%dp0%\\?/gi, dir).replace(/%~dp0\\?/gi, dir);
}
function tokenizeWindowsCommand(command) {
  const tokens = [];
  let index = 0;
  while (index < command.length) {
    while (index < command.length && /\s/.test(command[index])) index += 1;
    if (index >= command.length) break;
    if (command[index] === '"') {
      const start = index + 1;
      index += 1;
      while (index < command.length && command[index] !== '"') index += 1;
      if (index >= command.length) return null;
      const value = command.slice(start, index);
      index += 1;
      if (index < command.length && !/\s/.test(command[index])) return null;
      tokens.push({ value, quoted: true });
    } else {
      const start = index;
      while (index < command.length && !/\s/.test(command[index])) {
        index += 1;
      }
      const value = command.slice(start, index);
      if (/["()]/.test(value)) return null;
      tokens.push({ value, quoted: false });
    }
  }
  return tokens;
}
function extractIfExistCommand(line) {
  const match = /^if\s+exist\s+(?:"[^"]*"|\S+)\s+(.+)$/i.exec(line);
  if (!match) return null;
  let rest = match[1]?.trim() ?? "";
  if (!rest) return null;
  if (rest.startsWith("(")) {
    if (!rest.endsWith(")")) return null;
    if (/\)\s*else\b/i.test(rest)) return null;
    rest = rest.slice(1, -1).trim();
    if (!rest || /[()]/.test(rest)) return null;
    return rest;
  }
  if (/[()]/.test(rest)) return null;
  return rest;
}
function parseNativeShimCommand(command, shimDir) {
  if (WINDOWS_SHELL_META_CHARS.test(command)) return { status: "unsafe" };
  const tokens = tokenizeWindowsCommand(command);
  if (!tokens || tokens.length === 0) return { status: "unsafe" };
  const first = tokens[0];
  const rawExe = first.value;
  if (!/\.exe$/i.test(rawExe)) return { status: "skip" };
  if (containsDisallowedEnvExpansion(rawExe)) return { status: "unsafe" };
  const normalized = rawExe.replace(/%dp0%\\?/gi, "").replace(/%~dp0\\?/gi, "");
  if (normalized.includes("%")) return { status: "unsafe" };
  const entry = path.isAbsolute(normalized) ? normalized : path.resolve(shimDir, normalized.replace(/[\\/]/g, path.sep));
  if (DISALLOWED_SHIM_EXECUTABLES.has(path.basename(entry).toLowerCase())) {
    return { status: "unsafe" };
  }
  if (!isAllowedNativeShimTarget(entry)) return { status: "skip" };
  const fixedArgs = [];
  let wildcardIndex = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.quoted && token.value === "%*") {
      wildcardIndex = i;
      break;
    }
    if (containsDisallowedEnvExpansion(token.value)) {
      return { status: "unsafe" };
    }
    fixedArgs.push(expandAllowedDp0(token.value, shimDir));
  }
  if (wildcardIndex === -1) return { status: "unsafe" };
  if (wildcardIndex !== tokens.length - 1) return { status: "unsafe" };
  return { status: "ok", executable: entry, fixedArgs };
}
function resolveWindowsShim(file, args = [], env = process.env) {
  if (!/\.(cmd|bat)$/i.test(file)) return null;
  let content;
  try {
    content = fs2.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const shimDir = path.dirname(file);
  const patterns = [
    /%dp0%\\([^"\r\n]+?\.(?:c|m)?js)\b/gi,
    /%~dp0\\([^"\r\n]+?\.(?:c|m)?js)\b/gi,
    /%~dp0([^"\r\n]+?\.(?:c|m)?js)\b/gi
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const relative = match[1];
      if (!relative) continue;
      const entry = path.resolve(shimDir, relative.replace(/[\\/]/g, path.sep));
      if (!isFile(entry)) continue;
      return [findShimNode(shimDir, env), entry, ...args];
    }
  }
  const fallback = /"([^"\r\n]*node_modules[^"\r\n]+?\.(?:c|m)?js)"/gi;
  for (const match of content.matchAll(fallback)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    const normalized = raw.replace(/%dp0%\\?/gi, "").replace(/%~dp0\\?/gi, "");
    const entry = path.isAbsolute(normalized) ? normalized : path.resolve(shimDir, normalized.replace(/[\\/]/g, path.sep));
    if (!isFile(entry)) continue;
    return [findShimNode(shimDir, env), entry, ...args];
  }
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@")) line = line.slice(1).trim();
    if (!line) continue;
    if (/^(?:echo\b|rem\b|::|set\b|goto\b|call\b|:)/i.test(line)) {
      continue;
    }
    if (/^if\b/i.test(line)) {
      const extracted = extractIfExistCommand(line);
      if (!extracted) continue;
      line = extracted.startsWith("@") ? extracted.slice(1).trim() : extracted;
    }
    if (!/%\*/.test(line)) continue;
    const parsed = parseNativeShimCommand(line, shimDir);
    if (parsed.status === "unsafe") return null;
    if (parsed.status === "ok") {
      return [parsed.executable, ...parsed.fixedArgs, ...args];
    }
  }
  return null;
}
function spawnProcess(command, options) {
  const [file, ...args] = command;
  if (!file) {
    throw new Error("Cannot spawn an empty command.");
  }
  const spawnOptions = process.platform === "win32" ? options : { ...options, detached: options.detached ?? true };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    const env = options.env ?? process.env;
    const resolvedShim = resolveWindowsShim(file, args, env);
    if (resolvedShim && resolvedShim.length > 0) {
      const [exe, ...rest] = resolvedShim;
      return spawn(exe, rest, options);
    }
    throw unresolvedWindowsShimError(file);
  }
  return spawn(file, args, spawnOptions);
}
function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    const fallback = () => {
      try {
        child.kill();
      } catch {
      }
    };
    if (!pid) {
      fallback();
      return;
    }
    let fellBack = false;
    const fallbackOnce = () => {
      if (fellBack) return;
      fellBack = true;
      fallback();
    };
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.once("error", fallbackOnce);
      killer.once("exit", (code) => {
        if (code !== 0) fallbackOnce();
      });
    } catch {
      fallbackOnce();
    }
    return;
  }
  const signalTree = (signal) => {
    let sentToGroup = false;
    if (pid) {
      try {
        process.kill(-pid, signal);
        sentToGroup = true;
      } catch {
      }
    }
    if (!sentToGroup) {
      try {
        child.kill(signal);
      } catch {
      }
    }
  };
  signalTree("SIGTERM");
  const forceTimer = setTimeout(() => {
    if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
        return;
      } catch {
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
      }
    }
  }, 2e3);
  forceTimer.unref?.();
}
function terminateProcessGroup(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true
      });
      killer.on("error", () => {
      });
    } catch {
    }
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
    }
  }, 1500);
  forceTimer.unref?.();
}
function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== void 0) clearTimeout(timer);
      child.off("exit", finish);
      child.off("close", finish);
      child.off("error", finish);
      resolve();
    };
    timer = setTimeout(finish, Math.max(0, timeoutMs));
    timer.unref?.();
    child.once("exit", finish);
    child.once("close", finish);
    child.once("error", finish);
  });
}

// mcp-server/src/runner.ts
import fs9 from "node:fs";
import os5 from "node:os";
import path11 from "node:path";
import { StringDecoder as StringDecoder2 } from "node:string_decoder";

// mcp-server/src/backends/pi.ts
import path3 from "node:path";
import os from "node:os";

// mcp-server/src/backends/command.ts
import fs3 from "node:fs";
import path2 from "node:path";
function candidateNames(name) {
  if (process.platform !== "win32") return [name];
  if (/\.(exe|cmd|bat|com|ps1)$/i.test(name)) return [name];
  return [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name];
}
function pathDirs(env) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  return pathValue.split(path2.delimiter).filter(Boolean);
}
function isExecutableFile(filePath, allowJsScript = false) {
  if (!isFile(filePath)) return false;
  if (process.platform === "win32") return true;
  if (allowJsScript && /\.(?:mjs|cjs|js)$/i.test(filePath)) return true;
  try {
    fs3.accessSync(filePath, fs3.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
function findExecutablePath(nameOrPath, env = process.env) {
  const raw = nameOrPath.trim();
  if (!raw) return null;
  const looksLikePath = path2.isAbsolute(raw) || /[\\/]/.test(raw);
  if (looksLikePath) {
    const resolved = path2.resolve(raw);
    return isExecutableFile(resolved, true) ? resolved : null;
  }
  for (const dir of pathDirs(env)) {
    for (const name of candidateNames(raw)) {
      const found = path2.join(dir, name);
      if (isExecutableFile(found)) return found;
    }
  }
  return null;
}
function resolveExecutable(override, defaultName, env = process.env) {
  const requested = override?.trim() || defaultName;
  const found = findExecutablePath(requested, env);
  if (!found) return null;
  const shim = resolveWindowsShim(found, [], env);
  return {
    command: shim ?? [found],
    resolvedPath: found
  };
}
function resolveExecutableOrThrow(override, defaultName, env, label) {
  const resolved = resolveExecutable(override, defaultName, env);
  if (resolved) return resolved;
  const hint = override?.trim() ? `configured command '${override.trim()}' was not found` : `add '${defaultName}' to PATH`;
  throw new Error(
    `Could not locate ${label} CLI (${hint}). Set a command override for the harness or install the CLI.`
  );
}

// mcp-server/src/usage.ts
function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return void 0;
}
function readFirst(record, keys) {
  for (const key of keys) {
    if (record[key] === void 0) continue;
    const value = asNumber(record[key]);
    if (value !== void 0) return value;
  }
  return void 0;
}
function hasAny(usage) {
  return usage.input_tokens !== void 0 || usage.output_tokens !== void 0 || usage.cache_read_tokens !== void 0 || usage.cache_creation_tokens !== void 0 || usage.reasoning_tokens !== void 0 || usage.total_tokens !== void 0;
}
function mergeUsage(current, next) {
  if (!next || !hasAny(next)) return current ?? null;
  const merged = { ...current ?? {} };
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "reasoning_tokens",
    "total_tokens"
  ]) {
    const value = next[key];
    if (value !== void 0) merged[key] = value;
  }
  return merged;
}
function normalizeUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value;
  const usage = {};
  const input = readFirst(record, [
    "input_tokens",
    "inputTokens",
    "input",
    "prompt_tokens",
    "promptTokens",
    "promptTokenCount",
    "prompt_token_count",
    "input_token_count"
  ]);
  if (input !== void 0) usage.input_tokens = input;
  const output = readFirst(record, [
    "output_tokens",
    "outputTokens",
    "output",
    "completion_tokens",
    "completionTokens",
    "candidatesTokenCount",
    "candidates_tokens",
    "output_token_count"
  ]);
  if (output !== void 0) usage.output_tokens = output;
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
    "cached_token_count"
  ]);
  if (cacheRead === void 0 && record.cache && typeof record.cache === "object") {
    const cache = record.cache;
    cacheRead = readFirst(cache, ["read", "read_tokens", "cache_read"]);
  }
  if (cacheRead !== void 0) usage.cache_read_tokens = cacheRead;
  let cacheCreation = readFirst(record, [
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
    "cache_creation_tokens",
    "cacheCreationTokens",
    "cache_write_tokens",
    "cacheWriteTokens",
    "cache_write",
    "cacheWrite"
  ]);
  if (cacheCreation === void 0 && record.cache && typeof record.cache === "object") {
    const cache = record.cache;
    cacheCreation = readFirst(cache, [
      "write",
      "creation",
      "write_tokens",
      "creation_tokens",
      "cache_write"
    ]);
  }
  if (cacheCreation !== void 0) usage.cache_creation_tokens = cacheCreation;
  const reasoning = readFirst(record, [
    "reasoning_tokens",
    "reasoningTokens",
    "reasoning_output_tokens",
    "reasoningTokensCount",
    "reasoning",
    "thoughtsTokenCount",
    "thinking_tokens"
  ]);
  if (reasoning !== void 0) usage.reasoning_tokens = reasoning;
  const total = readFirst(record, [
    "total_tokens",
    "totalTokens",
    "totalTokenCount",
    "total_token_count",
    "total"
  ]);
  if (total !== void 0) usage.total_tokens = total;
  for (const nestedKey of ["tokens", "usage", "stats"]) {
    const nested = record[nestedKey];
    if (nested === void 0) continue;
    const normalized = normalizeUsage(nested);
    if (!normalized) continue;
    if (usage.input_tokens === void 0 && normalized.input_tokens !== void 0) {
      usage.input_tokens = normalized.input_tokens;
    }
    if (usage.output_tokens === void 0 && normalized.output_tokens !== void 0) {
      usage.output_tokens = normalized.output_tokens;
    }
    if (usage.cache_read_tokens === void 0 && normalized.cache_read_tokens !== void 0) {
      usage.cache_read_tokens = normalized.cache_read_tokens;
    }
    if (usage.cache_creation_tokens === void 0 && normalized.cache_creation_tokens !== void 0) {
      usage.cache_creation_tokens = normalized.cache_creation_tokens;
    }
    if (usage.reasoning_tokens === void 0 && normalized.reasoning_tokens !== void 0) {
      usage.reasoning_tokens = normalized.reasoning_tokens;
    }
    if (usage.total_tokens === void 0 && normalized.total_tokens !== void 0) {
      usage.total_tokens = normalized.total_tokens;
    }
  }
  const stats = record.stats;
  if (stats && typeof stats === "object" && !Array.isArray(stats)) {
    const models = stats.models;
    if (models && typeof models === "object" && !Array.isArray(models)) {
      const summed = {};
      let found = false;
      for (const entry of Object.values(models)) {
        if (!entry || typeof entry !== "object") continue;
        const entryRecord = entry;
        const tokenValue = entryRecord.tokens ?? entryRecord;
        const normalized = normalizeUsage(tokenValue);
        if (!normalized) continue;
        found = true;
        summed.input_tokens = (summed.input_tokens ?? 0) + (normalized.input_tokens ?? 0);
        summed.output_tokens = (summed.output_tokens ?? 0) + (normalized.output_tokens ?? 0);
        if (normalized.cache_read_tokens !== void 0) {
          summed.cache_read_tokens = (summed.cache_read_tokens ?? 0) + normalized.cache_read_tokens;
        }
        if (normalized.cache_creation_tokens !== void 0) {
          summed.cache_creation_tokens = (summed.cache_creation_tokens ?? 0) + normalized.cache_creation_tokens;
        }
        if (normalized.reasoning_tokens !== void 0) {
          summed.reasoning_tokens = (summed.reasoning_tokens ?? 0) + normalized.reasoning_tokens;
        }
        if (normalized.total_tokens !== void 0) {
          summed.total_tokens = (summed.total_tokens ?? 0) + normalized.total_tokens;
        }
      }
      if (found) {
        if (usage.input_tokens === void 0 && summed.input_tokens !== void 0) {
          usage.input_tokens = summed.input_tokens;
        }
        if (usage.output_tokens === void 0 && summed.output_tokens !== void 0) {
          usage.output_tokens = summed.output_tokens;
        }
        if (usage.cache_read_tokens === void 0 && summed.cache_read_tokens !== void 0) {
          usage.cache_read_tokens = summed.cache_read_tokens;
        }
        if (usage.cache_creation_tokens === void 0 && summed.cache_creation_tokens !== void 0) {
          usage.cache_creation_tokens = summed.cache_creation_tokens;
        }
        if (usage.reasoning_tokens === void 0 && summed.reasoning_tokens !== void 0) {
          usage.reasoning_tokens = summed.reasoning_tokens;
        }
        if (usage.total_tokens === void 0 && summed.total_tokens !== void 0) {
          usage.total_tokens = summed.total_tokens;
        }
      }
    }
  }
  if (!hasAny(usage) && usage.total_tokens === void 0) return null;
  if (!hasAny(usage)) return null;
  return usage;
}

// mcp-server/src/backends/pi.ts
function findPiCommand(env = process.env, commandOverride11) {
  const override = commandOverride11?.trim();
  if (override) {
    const resolved = resolveExecutable(override, "pi", env);
    if (resolved) return resolved.command;
    throw new Error(
      `Could not locate Pi CLI: configured command '${override}' was not found.`
    );
  }
  const envCli = env.PI_CLI_JS?.trim();
  const envNode = env.PI_NODE_EXE?.trim();
  const nodeFromEnv = envNode && isFile(envNode) ? envNode : null;
  const processNode = process.execPath && isFile(process.execPath) ? process.execPath : null;
  const nodeExe = nodeFromEnv || processNode;
  if (envCli && isFile(envCli) && nodeExe) {
    return [nodeExe, envCli];
  }
  const prefix = env.npm_config_prefix?.trim();
  const globalCandidates = [];
  if (prefix) {
    if (process.platform === "win32") {
      globalCandidates.push(
        path3.join(
          prefix,
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js"
        )
      );
    } else {
      globalCandidates.push(
        path3.join(
          prefix,
          "lib",
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js"
        )
      );
    }
  }
  if (process.platform === "win32") {
    const appdata = env.APPDATA || "";
    const npmDir = path3.join(appdata, "npm");
    const bundled = path3.join(
      npmDir,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js"
    );
    if (isFile(bundled)) {
      const localNode = path3.join(npmDir, "node.exe");
      const resolvedNode = isFile(localNode) ? localNode : nodeExe;
      if (resolvedNode) return [resolvedNode, bundled];
    }
  } else {
    globalCandidates.push(
      "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      path3.join(
        os.homedir(),
        ".npm-global",
        "lib",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "bundle",
        "cli.js"
      )
    );
  }
  for (const candidate of globalCandidates) {
    if (isFile(candidate) && nodeExe) {
      return [nodeExe, candidate];
    }
  }
  const candidateNames2 = process.platform === "win32" ? ["pi.cmd", "pi.exe", "pi.bat", "pi"] : ["pi"];
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  for (const dir of pathValue.split(path3.delimiter).filter(Boolean)) {
    for (const name of candidateNames2) {
      const found = path3.join(dir, name);
      if (!isFile(found)) continue;
      if (process.platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
        const foundDir = path3.dirname(found);
        const bundled = path3.join(
          foundDir,
          "node_modules",
          "@earendil-works",
          "pi-coding-agent",
          "dist",
          "bundle",
          "cli.js"
        );
        const localNode = path3.join(foundDir, "node.exe");
        if (isFile(bundled)) {
          const resolvedNode = isFile(localNode) ? localNode : nodeExe;
          if (resolvedNode) return [resolvedNode, bundled];
        }
      }
      return [found];
    }
  }
  throw new Error(
    "Could not locate Pi CLI. Install @earendil-works/pi-coding-agent, add 'pi' to PATH, or set PI_CLI_JS."
  );
}
var PI_WORKSPACE_WRITE_ERROR = "Pi CLI does not support sandbox 'workspace-write' by default. Use 'read-only' (tools limited to read,grep,find,ls) or 'danger-full-access', or on Windows enable mapWorkspaceWriteToFullAccess on the Pi harness in Settings.";
function resolvePiSandbox(sandbox, options = {}) {
  if (sandbox !== "workspace-write") return sandbox;
  const platform = options.platform ?? process.platform;
  if (platform === "win32" && options.mapWorkspaceWriteToFullAccess === true) {
    return "danger-full-access";
  }
  throw new Error(PI_WORKSPACE_WRITE_ERROR);
}
function buildPiArgs(options, runtime = {}) {
  const sandbox = resolvePiSandbox(
    options.sandbox ?? "danger-full-access",
    runtime
  );
  const args = ["--print", "--mode", "json", "--model", options.model];
  if (options.effort) {
    args.push("--thinking", options.effort);
  }
  if (sandbox === "read-only") {
    args.push("--tools", "read,grep,find,ls");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--session", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
function formatToolResult(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const texts = value.map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        const record = part;
        if (typeof record.text === "string") return record.text;
        if (typeof record.content === "string") return record.content;
      }
      return "";
    }).filter((part) => part.trim().length > 0);
    if (texts.length > 0) return texts.join("\n");
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  if (value && typeof value === "object") {
    const record = value;
    if (record.content !== void 0) {
      const nested = formatToolResult(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (typeof record.text === "string") return record.text;
  }
  if (value === void 0 || value === null) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
var PiStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  seenToolCallIds = /* @__PURE__ */ new Set();
  toolNames = /* @__PURE__ */ new Map();
  seenMessageFingerprints = /* @__PURE__ */ new Set();
  seenUsageKeys = /* @__PURE__ */ new Set();
  pendingMessageUsage = null;
  streamText = "";
  streamThinking = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    switch (kind) {
      case "session": {
        const id = typeof event.id === "string" ? event.id.trim() : "";
        if (id) {
          this.sessionId = id;
          this.sink.setSessionId(id);
          this.sink.updateActivity(`Session ${id}`);
        }
        break;
      }
      case "message_update": {
        this.handleMessageUpdate(event);
        break;
      }
      case "message_end":
      case "turn_end": {
        this.sink.markGenerationEnd?.();
        const message = event.message;
        if (message && typeof message === "object") {
          this.handleMessage(
            message,
            event.usage,
            kind === "turn_end"
          );
        } else {
          this.accumulateUsage(event.usage);
        }
        break;
      }
      case "tool_execution_start": {
        this.hasTerminalResult = false;
        this.sink.markGenerationEnd?.();
        this.handleToolExecutionStart(event);
        break;
      }
      case "tool_execution_end": {
        this.handleToolExecutionEnd(event);
        break;
      }
      case "error": {
        const detail = this.extractEventError(event);
        if (detail) this.setError(detail, true);
        break;
      }
      case "agent_end":
      case "agent_settled": {
        if (event.aborted === true && !this.error) {
          this.hasTerminalResult = false;
          this.setError("Pi session aborted.", true);
        } else if (!this.error && this.finalMessage.trim()) {
          this.hasTerminalResult = true;
        }
        this.sink.updateActivity("Pi agent settled");
        break;
      }
      default:
        break;
    }
  }
  finalize() {
    if (this.streamThinking.trim()) {
      const text = this.streamThinking.trim();
      this.streamThinking = "";
      this.sink.addEvent("thinking", "Thinking", text);
    }
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.sink.addEvent("message", "Assistant message", text);
    }
  }
  accumulateUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return false;
    const clamp = (value) => {
      if (value === void 0 || !Number.isFinite(value)) return void 0;
      return Math.max(0, value);
    };
    const turn = {};
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens",
      "total_tokens"
    ]) {
      const value = clamp(normalized[key]);
      if (value !== void 0) turn[key] = value;
    }
    const summed = { ...this.usage ?? {} };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens"
    ]) {
      const value = turn[key];
      if (value !== void 0) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }
    const hasComponents = turn.input_tokens !== void 0 || turn.output_tokens !== void 0 || turn.cache_read_tokens !== void 0;
    const turnComponents = (turn.input_tokens ?? 0) + (turn.cache_read_tokens ?? 0) + (turn.output_tokens ?? 0);
    let turnTotal;
    if (hasComponents) {
      const explicit = turn.total_tokens;
      turnTotal = explicit !== void 0 && explicit > 0 && explicit <= turnComponents * 2 ? explicit : turnComponents;
    } else if (turn.total_tokens !== void 0) {
      turnTotal = turn.total_tokens;
    }
    if (turnTotal !== void 0) {
      summed.total_tokens = (summed.total_tokens ?? 0) + turnTotal;
    }
    const summedComponents = (summed.input_tokens ?? 0) + (summed.cache_read_tokens ?? 0) + (summed.output_tokens ?? 0);
    if (summed.total_tokens !== void 0) {
      summed.total_tokens = Math.max(summed.total_tokens, summedComponents);
    } else if (hasComponents) {
      summed.total_tokens = summedComponents;
    }
    this.usage = summed;
    this.sink.setUsage?.(this.usage);
    return true;
  }
  rememberUsageKey(key) {
    this.seenUsageKeys.add(key);
    if (this.seenUsageKeys.size > 200) {
      const oldest = this.seenUsageKeys.values().next().value;
      if (oldest !== void 0) this.seenUsageKeys.delete(oldest);
    }
  }
  handleMessageUsage(message, fingerprint, hasTimestamp, fallbackUsage, isTurnEnd) {
    const msgUsage = message.usage;
    const rawUsage = msgUsage !== void 0 ? msgUsage : fallbackUsage;
    const usagePresent = rawUsage !== void 0 && rawUsage !== null;
    if (!isTurnEnd) {
      if (hasTimestamp) {
        const key = `ts:${fingerprint}`;
        if (this.seenUsageKeys.has(key)) {
          this.pendingMessageUsage = { fingerprint, recorded: true };
          return;
        }
        const recorded3 = usagePresent && this.accumulateUsage(rawUsage);
        if (recorded3) this.rememberUsageKey(key);
        this.pendingMessageUsage = { fingerprint, recorded: recorded3 };
        return;
      }
      const recorded2 = usagePresent && this.accumulateUsage(rawUsage);
      this.pendingMessageUsage = { fingerprint, recorded: recorded2 };
      return;
    }
    if (hasTimestamp) {
      const key = `ts:${fingerprint}`;
      if (this.seenUsageKeys.has(key)) return;
      if (!usagePresent) return;
      if (this.pendingMessageUsage && this.pendingMessageUsage.fingerprint === fingerprint && this.pendingMessageUsage.recorded) {
        this.rememberUsageKey(key);
        return;
      }
      if (this.accumulateUsage(rawUsage)) {
        this.rememberUsageKey(key);
      }
      this.pendingMessageUsage = { fingerprint, recorded: true };
      return;
    }
    if (this.pendingMessageUsage && this.pendingMessageUsage.fingerprint === fingerprint) {
      if (this.pendingMessageUsage.recorded || !usagePresent) return;
      if (this.accumulateUsage(rawUsage)) {
        this.pendingMessageUsage.recorded = true;
      }
      return;
    }
    if (!usagePresent) return;
    const recorded = this.accumulateUsage(rawUsage);
    this.pendingMessageUsage = { fingerprint, recorded };
  }
  handleMessageUpdate(event) {
    const update = event.assistantMessageEvent;
    if (!update || typeof update !== "object") return;
    const record = update;
    const updateType = typeof record.type === "string" ? record.type : "";
    if (updateType === "text_delta" && typeof record.delta === "string") {
      this.sink.markFirstToken?.();
      this.streamText += record.delta;
      const preview = this.streamText.replace(/\s+/g, " ").trim().slice(0, 120);
      this.sink.updateActivity(`Writing: ${preview}`);
      return;
    }
    if (updateType === "thinking_delta" && typeof record.delta === "string") {
      this.sink.markFirstToken?.();
      this.streamThinking += record.delta;
      const preview = this.streamThinking.replace(/\s+/g, " ").trim().slice(0, 120);
      this.sink.updateActivity(`Thinking: ${preview}`);
      return;
    }
    if (updateType === "toolcall_start") {
      this.sink.markFirstToken?.();
      const name = typeof record.toolName === "string" ? record.toolName : typeof record.name === "string" ? record.name : "tool";
      this.sink.updateActivity(`Calling tool: ${name}`);
      return;
    }
    if (updateType === "toolcall_end") {
      const toolCall = record.toolCall;
      if (toolCall && typeof toolCall === "object") {
        const tc = toolCall;
        this.emitToolCall(tc);
      }
      return;
    }
    if (updateType === "error") {
      const detail = this.extractEventError(record);
      if (detail) this.setError(detail, true);
    }
  }
  handleMessage(message, fallbackUsage, isTurnEnd = false) {
    if (!message || message.role !== "assistant") return;
    const fingerprint = this.fingerprintMessage(message);
    const hasTimestamp = message.timestamp !== void 0 && message.timestamp !== null && String(message.timestamp).trim() !== "";
    this.handleMessageUsage(
      message,
      fingerprint,
      hasTimestamp,
      fallbackUsage,
      isTurnEnd
    );
    if (this.seenMessageFingerprints.has(fingerprint)) return;
    this.seenMessageFingerprints.add(fingerprint);
    if (this.seenMessageFingerprints.size > 200) {
      const oldest = this.seenMessageFingerprints.values().next().value;
      if (oldest !== void 0) this.seenMessageFingerprints.delete(oldest);
    }
    const parts = Array.isArray(message.content) ? message.content : typeof message.content === "string" ? [{ type: "text", text: message.content }] : [];
    const thinkingParts = [];
    const textParts = [];
    const toolCallParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" && typeof part.thinking === "string") {
        const text = part.thinking.trim();
        if (text) thinkingParts.push(text);
      } else if (part.type === "text" && typeof part.text === "string") {
        if (part.text.trim()) textParts.push(part.text);
      } else if (part.type === "toolCall") {
        toolCallParts.push(part);
      }
    }
    for (const thinking of thinkingParts) {
      this.sink.addEvent("thinking", "Thinking", thinking);
    }
    if (thinkingParts.length === 0 && this.streamThinking.trim()) {
      const buffered = this.streamThinking.trim();
      this.sink.addEvent("thinking", "Thinking", buffered);
    }
    const joinedText = textParts.join("\n").trim();
    if (joinedText) {
      this.finalMessage = joinedText;
      this.sink.addEvent("message", "Assistant message", joinedText);
    } else if (textParts.length === 0 && this.streamText.trim()) {
      const buffered = this.streamText.trim();
      this.finalMessage = buffered;
      this.sink.addEvent("message", "Assistant message", buffered);
    }
    for (const tc of toolCallParts) {
      this.emitToolCall(tc);
    }
    this.streamText = "";
    this.streamThinking = "";
    if (message.stopReason === "error" || message.errorMessage) {
      this.hasTerminalResult = false;
      const detail = typeof message.errorMessage === "string" && message.errorMessage.trim() || "Pi model error";
      this.setError(detail, true);
    } else if (message.stopReason === "aborted") {
      this.hasTerminalResult = false;
      this.setError("Pi session aborted.", true);
    } else if (message.stopReason === "length") {
      this.hasTerminalResult = false;
      this.setError(
        "Response was truncated: the model reached its output token limit.",
        true
      );
    } else if (message.stopReason === "toolUse" || toolCallParts.length > 0) {
      this.hasTerminalResult = false;
      if (!message.errorMessage) {
        this.error = "";
      }
    } else if (message.stopReason === "stop") {
      if (!message.errorMessage) {
        this.error = "";
        this.hasTerminalResult = true;
      }
    }
  }
  emitToolCall(tc) {
    const id = typeof tc.id === "string" ? tc.id : "";
    const name = typeof tc.name === "string" && tc.name ? tc.name : "tool";
    if (id && this.seenToolCallIds.has(id)) {
      this.toolNames.set(id, name);
      return;
    }
    if (id) this.seenToolCallIds.add(id);
    if (id) this.toolNames.set(id, name);
    const args = tc.arguments === void 0 ? {} : tc.arguments;
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatToolArgs(args));
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolExecutionStart(event) {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const name = typeof event.toolName === "string" && event.toolName ? event.toolName : "tool";
    if (id) this.toolNames.set(id, name);
    if (id && this.seenToolCallIds.has(id)) return;
    if (id) this.seenToolCallIds.add(id);
    const args = event.args === void 0 ? {} : event.args;
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatToolArgs(args));
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolExecutionEnd(event) {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
    const name = typeof event.toolName === "string" && event.toolName || (id ? this.toolNames.get(id) : void 0) || "tool";
    const isError = event.isError === true;
    const resultText = formatToolResult(event.result);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      resultText
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  setError(detail, emit) {
    const normalized = detail.trim();
    if (!normalized) return;
    const changed = normalized !== this.error;
    this.error = normalized;
    if (emit && (changed || !this.error)) {
      this.sink.addEvent("error", "Pi error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }
  extractEventError(event) {
    const source = event.error ?? event.message ?? event;
    if (typeof source === "string") return source.trim();
    if (source && typeof source === "object") {
      const record = source;
      if (typeof record.message === "string" && record.message.trim()) {
        return record.message.trim();
      }
      if (typeof record.errorMessage === "string" && record.errorMessage.trim()) {
        return record.errorMessage.trim();
      }
      if (record.error !== void 0) {
        return this.extractEventError(record);
      }
    }
    if (typeof event.message === "string" && event.message.trim()) {
      return event.message.trim();
    }
    return "";
  }
  fingerprintMessage(message) {
    let content = "";
    try {
      content = JSON.stringify(message.content ?? "");
    } catch {
      content = String(message.content ?? "");
    }
    return `${message.timestamp ?? ""}|${message.stopReason ?? ""}|${content}`;
  }
};

// mcp-server/src/backends/codex.ts
import fs4 from "node:fs";
import path4 from "node:path";
import os2 from "node:os";
import { spawnSync } from "node:child_process";
function findCodexExeInInstallLocations(installLocations) {
  for (const raw of installLocations) {
    const dir = raw.trim();
    if (!dir) continue;
    for (const candidate of [
      path4.join(dir, "app", "resources", "codex.exe"),
      path4.join(dir, "codex.exe")
    ]) {
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}
var APPX_CODEX_DISCOVERY_PS = [
  "$pkgs = Get-AppxPackage | Where-Object Name -like 'OpenAI.Codex*';",
  "$pkgs | Sort-Object @{Expression={$_.Name -eq 'OpenAI.Codex'}; Descending=$true},",
  "@{Expression={$_.Version}; Descending=$true} |",
  "ForEach-Object { $_.InstallLocation }"
].join(" ");
function findCodexExe(env = process.env, commandOverride11) {
  const override = commandOverride11?.trim();
  if (override) {
    const resolved = resolveExecutable(override, "codex", env);
    if (resolved) return resolved.resolvedPath;
    throw new Error(
      `Could not locate Codex CLI: configured command '${override}' was not found.`
    );
  }
  const envPath = env.CODEX_CLI_PATH?.trim();
  if (envPath && isFile(envPath)) return envPath;
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const candidateNames2 = process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat", "codex"] : ["codex"];
  for (const dir of pathValue.split(path4.delimiter).filter(Boolean)) {
    for (const name of candidateNames2) {
      const found = path4.join(dir, name);
      if (isFile(found)) return found;
    }
  }
  const home = env.USERPROFILE || env.HOME || os2.homedir();
  const configToml = path4.join(home, ".codex", "config.toml");
  if (isFile(configToml)) {
    try {
      const text = fs4.readFileSync(configToml, "utf8");
      const pattern = /CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/g;
      for (const match of text.matchAll(pattern)) {
        const candidate = match[1];
        if (candidate && isFile(candidate)) return candidate;
      }
    } catch {
    }
  }
  if (process.platform === "win32") {
    try {
      const ps = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-Command", APPX_CODEX_DISCOVERY_PS],
        {
          encoding: "utf8",
          timeout: 1e4,
          windowsHide: true
        }
      );
      const installLocations = (ps.stdout || "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
      const candidate = findCodexExeInInstallLocations(installLocations);
      if (candidate) return candidate;
    } catch {
    }
  }
  throw new Error(
    "Could not locate Codex CLI. Set CODEX_CLI_PATH or add codex to PATH."
  );
}
function findCodexCommand(env = process.env, commandOverride11) {
  const exe = findCodexExe(env, commandOverride11);
  const resolved = resolveWindowsShim(exe, [], env);
  return resolved ?? [exe];
}
function buildCodexExecArgs(options) {
  const args = [
    "exec",
    "-m",
    options.model,
    "-s",
    options.sandbox,
    "--color",
    "never"
  ];
  if (options.effort) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  if (options.workdir) {
    args.push("-C", options.workdir);
  }
  if (options.worktree) {
    args.push("--worktree");
  }
  if (options.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  args.push("--json", "-o", options.outFile, "-");
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.splice(args.length - 1, 0, ...options.extraArgs);
  }
  return args;
}
function buildCodexResumeArgs(options) {
  const args = ["exec", "resume", "-m", options.model];
  if (options.sandbox) {
    args.push("-c", `sandbox_mode="${options.sandbox}"`);
  }
  if (options.effort) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }
  if (options.skipGitRepoCheck) {
    args.push("--skip-git-repo-check");
  }
  if (options.sessionId) {
    args.push(options.sessionId);
  } else {
    args.push("--last");
  }
  args.push("--json", "-o", options.outFile, "-");
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.splice(args.length - 1, 0, ...options.extraArgs);
  }
  return args;
}
function extractItemText(item) {
  for (const key of ["text", "summary", "content", "message", "output"]) {
    if (item[key] === void 0) continue;
    const text = contentToText(item[key]);
    if (text.trim()) return text.trim();
  }
  return "";
}
function formatChanges(changes) {
  if (Array.isArray(changes)) {
    const lines = changes.map((change) => {
      if (typeof change === "string") return change;
      if (change && typeof change === "object") {
        const record = change;
        const kind = typeof record.kind === "string" ? record.kind : "change";
        const filePath = typeof record.path === "string" ? record.path : typeof record.file === "string" ? record.file : "";
        return filePath ? `${kind}: ${filePath}` : formatJsonText(record);
      }
      return String(change);
    });
    return lines.join("\n");
  }
  return formatJsonText(changes);
}
var CodexStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  seenToolCallKeys = /* @__PURE__ */ new Set();
  errorRecoverable = false;
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    switch (kind) {
      case "thread.started": {
        const threadId = typeof event.thread_id === "string" ? event.thread_id.trim() : typeof event.threadId === "string" ? event.threadId.trim() : "";
        if (threadId) {
          this.sessionId = threadId;
          this.sink.setSessionId(threadId);
          this.sink.updateActivity(`Thread ${threadId}`);
        }
        break;
      }
      case "turn.started": {
        this.hasTerminalResult = false;
        this.sink.updateActivity("Codex turn started");
        break;
      }
      case "turn.completed": {
        this.sink.markGenerationEnd?.();
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
        this.ingestUsage(event.usage ?? event);
        this.sink.updateActivity("Codex turn completed");
        break;
      }
      case "item.started": {
        this.hasTerminalResult = false;
        const item = this.asItem(event.item);
        const itemType = typeof item?.type === "string" ? item.type : "";
        if (itemType === "reasoning" || itemType === "agent_message" || !itemType) {
          this.sink.markFirstToken?.();
        } else {
          this.sink.markGenerationEnd?.();
        }
        if (item) this.handleItemStarted(item);
        break;
      }
      case "item.updated": {
        const item = this.asItem(event.item);
        if (item) this.handleItemUpdated(item);
        break;
      }
      case "item.completed": {
        const item = this.asItem(event.item);
        const itemType = typeof item?.type === "string" ? item.type : "";
        if (itemType === "reasoning" || itemType === "agent_message") {
          this.sink.markGenerationEnd?.();
        }
        if (item) this.handleItemCompleted(item);
        break;
      }
      case "turn.failed": {
        this.hasTerminalResult = false;
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Codex turn failed.";
        this.setError(detail, true, false);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Codex error.";
        this.setError(detail, true, true);
        break;
      }
      default:
        break;
    }
  }
  finalize() {
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  asItem(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value;
  }
  itemKey(item) {
    const id = typeof item.id === "string" ? item.id : "";
    const type = typeof item.type === "string" ? item.type : "";
    return id ? `${type}:${id}` : "";
  }
  handleItemStarted(item) {
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "command_execution") {
      const command = typeof item.command === "string" ? item.command : formatJsonText(item.command ?? "");
      const key = this.itemKey(item);
      if (!key || !this.seenToolCallKeys.has(key)) {
        if (key) this.seenToolCallKeys.add(key);
        this.sink.addEvent(
          "tool_call",
          "Command",
          command || formatJsonText(item)
        );
      }
      this.sink.updateActivity(`Running: ${command.slice(0, 120)}`);
      return;
    }
    if (type === "mcp_tool_call") {
      const server2 = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const label = server2 ? `MCP ${server2}.${tool}` : `MCP ${tool}`;
      const key = this.itemKey(item);
      if (!key || !this.seenToolCallKeys.has(key)) {
        if (key) this.seenToolCallKeys.add(key);
        this.sink.addEvent(
          "tool_call",
          label,
          formatJsonText(item.arguments ?? item.args ?? {})
        );
      }
      this.sink.updateActivity(`Calling ${label}`);
      return;
    }
    if (type === "reasoning") {
      this.sink.updateActivity("Reasoning...");
      return;
    }
    if (type === "file_change") {
      this.sink.updateActivity("Applying file changes...");
      return;
    }
    if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) this.sink.updateActivity(`Writing: ${text.slice(0, 120)}`);
    }
  }
  handleItemUpdated(item) {
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "command_execution") {
      const command = typeof item.command === "string" ? item.command : "";
      if (command) this.sink.updateActivity(`Running: ${command.slice(0, 120)}`);
    } else if (type === "reasoning") {
      this.sink.updateActivity("Reasoning...");
    } else if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) this.sink.updateActivity(`Writing: ${text.slice(0, 120)}`);
    }
  }
  handleItemCompleted(item) {
    const type = typeof item.type === "string" ? item.type : "";
    if (type === "reasoning") {
      const text = extractItemText(item);
      if (text) {
        this.sink.addEvent("thinking", "Reasoning", text);
        this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
      }
      return;
    }
    if (type === "command_execution") {
      const command = typeof item.command === "string" ? item.command : "";
      const output = contentToText(
        item.aggregated_output ?? item.output ?? item.content ?? ""
      );
      const exitCode = item.exit_code ?? item.exitCode;
      const exitSuffix = typeof exitCode === "number" ? ` (exit ${exitCode})` : "";
      const sections = [];
      if (command) sections.push(`$ ${command}`);
      if (output.trim()) sections.push(output.trim());
      const text = sections.join("\n") || command || formatJsonText(item);
      this.sink.addEvent(
        "tool_result",
        `Command result${exitSuffix}`,
        text
      );
      this.sink.updateActivity(`Command finished${exitSuffix}`);
      return;
    }
    if (type === "file_change") {
      const changes = item.changes ?? item.files ?? item;
      const text = formatChanges(changes);
      const entries = Array.isArray(changes) ? changes : [changes];
      let emittedStructuredCall = false;
      for (const entry of entries) {
        let filePath = "";
        let kind = "";
        if (typeof entry === "string") {
          filePath = entry;
        } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const record = entry;
          filePath = typeof record.path === "string" && record.path || typeof record.file === "string" && record.file || typeof record.file_path === "string" && record.file_path || "";
          kind = typeof record.kind === "string" ? record.kind : "";
        }
        if (!filePath) continue;
        const payload = {
          path: filePath,
          file_path: filePath
        };
        if (kind) payload.kind = kind;
        this.sink.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          formatJsonText(payload)
        );
        emittedStructuredCall = true;
      }
      if (!emittedStructuredCall) {
        this.sink.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          formatJsonText({ changes })
        );
      }
      this.sink.addEvent("tool_result", "File changes", text);
      this.sink.updateActivity("File changes applied");
      return;
    }
    if (type === "mcp_tool_call") {
      const server2 = typeof item.server === "string" ? item.server : "";
      const tool = typeof item.tool === "string" ? item.tool : "tool";
      const label = server2 ? `MCP ${server2}.${tool}` : `MCP ${tool}`;
      const result = item.result ?? item.error ?? item.output ?? item;
      const text = formatJsonText(result);
      this.sink.addEvent("tool_result", `${label} result`, text);
      this.sink.updateActivity(`${label} finished`);
      return;
    }
    if (type === "agent_message") {
      const text = extractItemText(item);
      if (text) {
        this.finalMessage = text;
        this.sink.addEvent("message", "Agent message", text);
        this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
      }
      return;
    }
    if (type === "error") {
      const detail = extractItemText(item) || formatJsonText(item) || "Codex item error.";
      this.setError(detail, true, false);
    }
  }
  clearError() {
    this.error = "";
    this.errorRecoverable = false;
  }
  hasRecoverableError() {
    return Boolean(this.error) && this.errorRecoverable;
  }
  setError(detail, emit, recoverable) {
    const normalized = detail.trim();
    if (!normalized) return;
    const changed = normalized !== this.error;
    this.error = normalized;
    this.errorRecoverable = recoverable;
    if (emit && changed) {
      this.sink.addEvent("error", "Codex error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/claude.ts
function commandOverride(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function findClaudeCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride(source),
    "claude",
    env,
    "Claude"
  ).command;
}
var CLAUDE_READ_ONLY_ALLOWED_TOOLS = [
  "Read",
  "Grep",
  "Glob",
  "Bash(git status)",
  "Bash(git status *)",
  "Bash(git diff)",
  "Bash(git diff *)",
  "Bash(git log)",
  "Bash(git log *)",
  "Bash(git show)",
  "Bash(git show *)",
  "Bash(git rev-parse *)",
  "Bash(git ls-files)",
  "Bash(git ls-files *)",
  "Bash(git grep *)",
  "Bash(git blame *)",
  "Bash(git describe *)",
  "Bash(git merge-base *)",
  "Bash(git shortlog *)",
  "Bash(git branch)",
  "Bash(git branch --show-current)",
  "Bash(git branch --list*)",
  "Bash(git branch -a*)",
  "Bash(git branch -v*)",
  "Bash(git tag -l*)",
  "Bash(git tag --list*)",
  "Bash(ls)",
  "Bash(ls *)",
  "Bash(pwd)",
  "Bash(wc *)",
  "Bash(head *)",
  "Bash(tail *)",
  "Bash(rg *)",
  "Bash(tree)",
  "Bash(tree *)"
];
var CLAUDE_FULL_ACCESS_DISABLED_ERROR = `Claude full-access mode (--dangerously-skip-permissions) is disabled by default. Enable "Allow full-access mode" under Settings -> CLI Harnesses -> Claude Code only if Claude Code's Auto Mode or Bash permission checks block headless execution.`;
function resolveClaudeSandbox(sandbox, allowFullAccess) {
  if (sandbox === "read-only") return "read-only";
  if (sandbox === "danger-full-access") {
    if (!allowFullAccess) {
      throw new Error(CLAUDE_FULL_ACCESS_DISABLED_ERROR);
    }
    return "danger-full-access";
  }
  return "workspace-write";
}
function buildClaudeArgs(options) {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    options.model
  ];
  if (options.effort && !options.resume) {
    args.push("--effort", options.effort);
  }
  if (options.sandbox === "read-only") {
    args.push(
      "--permission-mode",
      "plan",
      "--allowedTools",
      CLAUDE_READ_ONLY_ALLOWED_TOOLS.join(",")
    );
  } else if (options.sandbox === "danger-full-access") {
    args.push("--dangerously-skip-permissions");
  } else if (options.sandbox === "workspace-write") {
    args.push("--permission-mode", "acceptEdits");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var ClaudeStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  seenAssistant = /* @__PURE__ */ new Set();
  toolNames = /* @__PURE__ */ new Map();
  messageUsages = /* @__PURE__ */ new Map();
  anonymousUsageSeq = 0;
  hasFinalResultUsage = false;
  lastEmittedMessage = "";
  permissionHintEmitted = false;
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    switch (kind) {
      case "system": {
        const subtype = typeof event.subtype === "string" ? event.subtype.toLowerCase() : "";
        if (!subtype || subtype === "init") {
          this.sink.updateActivity("Claude session initialized");
        }
        break;
      }
      case "assistant": {
        this.handleAssistant(event);
        break;
      }
      case "user": {
        this.handleUser(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Claude error.";
        this.setError(detail);
        break;
      }
      default: {
        if (event.content_block && typeof event.content_block === "object") {
          this.handleContentBlock(event.content_block);
        }
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event) {
    const candidates = [
      event.session_id,
      event.sessionId,
      event.message?.session_id
    ];
    for (const value of candidates) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }
  handleAssistant(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    const msgId = typeof message.id === "string" && message.id.trim() ? message.id.trim() : null;
    this.ingestMessageUsage(msgId, message.usage ?? event.usage);
    const content = message.content ?? event.content;
    const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
    if (parts.length > 0) {
      this.sink.markFirstToken?.();
    }
    const fingerprint = this.fingerprint(message, parts);
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = typeof part.thinking === "string" ? part.thinking.trim() : typeof part.text === "string" ? part.text.trim() : "";
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use") {
        this.emitToolUse(part);
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleContentBlock(part) {
    if (part.type === "tool_use") {
      this.emitToolUse(part);
    } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      this.finalMessage = part.text.trim();
      this.emitMessage(this.finalMessage);
    } else if (part.type === "tool_result") {
      this.emitToolResult(part);
    }
  }
  emitToolUse(part) {
    this.hasTerminalResult = false;
    this.sink.markGenerationEnd?.();
    const id = typeof part.id === "string" ? part.id : "";
    const name = typeof part.name === "string" && part.name ? part.name : "tool";
    if (id) this.toolNames.set(id, name);
    const input = part.input === void 0 ? {} : part.input;
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof input === "string" ? input : formatToolArgs(input)
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleUser(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    const content = message.content ?? event.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const record = part;
        if (record.type === "tool_result") {
          this.emitToolResult(record);
        }
      }
    }
  }
  emitToolResult(part) {
    const id = typeof part.tool_use_id === "string" ? part.tool_use_id : "";
    const name = (id ? this.toolNames.get(id) : void 0) || typeof part.name === "string" && part.name || "tool";
    const isError = part.is_error === true;
    const text = contentToText(part.content) || (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    if (isError) {
      this.maybeEmitPermissionHint(text);
    }
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  handleResult(event) {
    this.sink.markGenerationEnd?.();
    this.ingestFinalResultUsage(event.usage);
    this.ingestFinalResultUsage(event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (event.result !== void 0) text = contentToText(event.result).trim();
    if (!text && typeof event.text === "string") text = event.text.trim();
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(event.error ?? event.message ?? event.result) || (text ? `Claude error: ${text}` : "Claude error.");
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitMessage(text) {
    if (text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestMessageUsage(messageId, raw) {
    if (this.hasFinalResultUsage) return;
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const key = messageId || `anon-${++this.anonymousUsageSeq}`;
    const prev = this.messageUsages.get(key);
    const merged = { ...prev ?? {} };
    for (const field of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_creation_tokens",
      "reasoning_tokens",
      "total_tokens"
    ]) {
      const nextVal = normalized[field];
      if (nextVal !== void 0) {
        const prevVal = merged[field];
        merged[field] = prevVal !== void 0 ? Math.max(prevVal, nextVal) : nextVal;
      }
    }
    this.messageUsages.set(key, merged);
    const total = {};
    for (const entry of this.messageUsages.values()) {
      for (const field of [
        "input_tokens",
        "output_tokens",
        "cache_read_tokens",
        "cache_creation_tokens",
        "reasoning_tokens",
        "total_tokens"
      ]) {
        const val = entry[field];
        if (val !== void 0) {
          total[field] = (total[field] ?? 0) + val;
        }
      }
    }
    this.usage = total;
    this.sink.setUsage?.(this.usage);
  }
  ingestFinalResultUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.hasFinalResultUsage = true;
    this.usage = mergeUsage(null, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  ingestUsage(raw) {
    if (this.hasFinalResultUsage) return;
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  maybeEmitPermissionHint(text) {
    if (this.permissionHintEmitted) return;
    if (/auto mode is unavailable|safety check does not run for this session|permission(?:\s+mode)?\s+(?:denied|blocked|required)|requested permissions?.*haven't granted|was not run.*permission/i.test(
      text
    )) {
      this.permissionHintEmitted = true;
      this.sink.addEvent(
        "status",
        "Claude permission tip",
        'Claude Code blocked a tool call in headless mode. If you trust this workspace and want Claude to run Bash/tools automatically, enable "Allow full-access mode (--dangerously-skip-permissions)" under Settings -> CLI Harnesses -> Claude Code.'
      );
    }
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized) return;
    if (normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Claude error", normalized);
    this.maybeEmitPermissionHint(normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
  fingerprint(message, parts) {
    let content = "";
    try {
      content = JSON.stringify(message.content ?? parts);
    } catch {
      content = String(message.content ?? "");
    }
    return `${message.id ?? ""}|${message.stop_reason ?? ""}|${content}`;
  }
};

// mcp-server/src/backends/gemini.ts
function commandOverride2(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function findGeminiCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride2(source),
    "gemini",
    env,
    "Gemini"
  ).command;
}
function assertGeminiSandbox(sandbox) {
  if (!sandbox) return;
  if (sandbox === "read-only") {
    throw new Error(
      "Gemini CLI does not safely enforce sandbox 'read-only': headless Plan Mode can auto-transition to YOLO write mode. Use 'workspace-write' or 'danger-full-access' instead."
    );
  }
  if (sandbox !== "workspace-write" && sandbox !== "danger-full-access") {
    throw new Error(
      `Gemini CLI does not support sandbox '${sandbox}'. Supported sandboxes: workspace-write, danger-full-access.`
    );
  }
}
function buildGeminiArgs(options) {
  assertGeminiSandbox(options.sandbox);
  void options.effort;
  const args = [
    "-p",
    options.prompt !== void 0 ? options.prompt : "",
    "--output-format",
    "stream-json",
    "-m",
    options.model
  ];
  if (options.sandbox === "workspace-write") {
    args.push("--approval-mode", "auto_edit");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--approval-mode", "yolo");
  }
  if (options.resume) {
    args.push("--resume", options.sessionId || "latest");
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var GeminiStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  streamText = "";
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    switch (kind) {
      case "init":
      case "session":
      case "system": {
        this.sink.updateActivity("Gemini session initialized");
        break;
      }
      case "message":
      case "assistant": {
        this.handleMessage(event);
        break;
      }
      case "thought":
      case "thinking": {
        const text = typeof event.text === "string" ? event.text : typeof event.content === "string" ? event.content : contentToText(event.content ?? event.message);
        if (text.trim()) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
        break;
      }
      case "tool_use":
      case "tool_call":
      case "function_call": {
        this.handleToolUse(event);
        break;
      }
      case "tool_result":
      case "function_response": {
        this.handleToolResult(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Gemini error.";
        const severity = typeof event.severity === "string" ? event.severity.trim().toLowerCase() : "";
        if (severity === "warning" || severity === "warn") {
          if (detail.trim()) {
            this.sink.addEvent("status", "Gemini warning", detail);
            this.sink.updateActivity(`Warning: ${detail.slice(0, 120)}`);
          }
          break;
        }
        this.setError(detail);
        break;
      }
      default: {
        this.ingestUsage(event.usage ?? event.stats ?? event);
        break;
      }
    }
  }
  finalize() {
    if (this.hasTerminalResult) {
      this.streamText = "";
      return;
    }
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
  }
  extractSessionId(event) {
    for (const value of [event.session_id, event.sessionId, event.thread_id]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }
  handleMessage(event) {
    const role = typeof event.role === "string" ? event.role : "assistant";
    if (role !== "assistant" && role !== "model") return;
    const raw = event.content ?? event.text ?? event.message ?? event.delta;
    const text = typeof raw === "string" ? raw : raw !== void 0 ? contentToText(raw) : "";
    if (!text) return;
    this.sink.markFirstToken?.();
    if (event.delta === true) {
      this.streamText += text;
      this.sink.updateActivity(`Writing: ${this.streamText.trim().slice(0, 120)}`);
      return;
    }
    const combined = this.streamText ? `${this.streamText}${text}` : text;
    this.streamText = "";
    this.finalMessage = combined.trim();
    this.emitMessage(this.finalMessage);
  }
  handleToolUse(event) {
    const nested = event.tool && typeof event.tool === "object" ? event.tool : {};
    const name = typeof event.tool_name === "string" && event.tool_name || typeof event.name === "string" && event.name || typeof nested.name === "string" && nested.name || "tool";
    const id = typeof event.tool_id === "string" && event.tool_id || typeof event.id === "string" && event.id || typeof event.call_id === "string" && event.call_id || "";
    if (id) this.toolNames.set(id, name);
    const args = event.parameters ?? event.args ?? event.input ?? event.arguments ?? nested.args ?? {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args)
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolResult(event) {
    const id = typeof event.tool_id === "string" && event.tool_id || typeof event.tool_use_id === "string" && event.tool_use_id || typeof event.id === "string" && event.id || typeof event.call_id === "string" && event.call_id || "";
    const name = typeof event.tool_name === "string" && event.tool_name || typeof event.name === "string" && event.name || (id ? this.toolNames.get(id) : void 0) || "tool";
    const isError = event.is_error === true || event.isError === true || event.status === "error" || event.status === "failed";
    const text = contentToText(
      event.output ?? event.result ?? event.content ?? event.response ?? ""
    ) || (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  handleResult(event) {
    this.sink.markGenerationEnd?.();
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.response === "string") text = event.response.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (event.result !== void 0) text = contentToText(event.result).trim();
    else if (event.message !== void 0) text = contentToText(event.message).trim();
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    }
    const isError = event.is_error === true || event.isError === true || event.status === "error" || event.status === "failed" || Boolean(event.error);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(event.error ?? event.message ?? event.result) || "Gemini error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Gemini error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/opencode.ts
function commandOverride3(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function findOpencodeCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride3(source),
    "opencode",
    env,
    "OpenCode"
  ).command;
}
function assertOpencodeSandbox(sandbox) {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `OpenCode CLI does not support or enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported because OpenCode cannot enforce read-only or workspace-write sandboxes.`
  );
}
function buildOpencodeArgs(options) {
  assertOpencodeSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "OpenCode CLI does not support reasoning_effort/--effort; omit reasoning_effort or configure a model that handles effort internally."
    );
  }
  const args = ["run", "--format", "json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--session", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var OpenCodeStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  streamText = "";
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const partRaw = event.part;
    const part = partRaw && typeof partRaw === "object" && !Array.isArray(partRaw) ? partRaw : {};
    const kind = typeof event.type === "string" && event.type || typeof part.type === "string" && part.type || "";
    const session = this.extractSessionId(event, part);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    const isStepFinish = kind === "step_finish" || kind === "step-finish";
    if (!isStepFinish) {
      this.ingestUsage(event.usage ?? event.tokens);
      this.ingestUsage(part.usage ?? part.tokens);
    }
    if (kind === "text" || kind === "output") {
      this.handleText(event, part);
      return;
    }
    if (kind === "reasoning" || kind === "thinking") {
      const text = typeof part.text === "string" && part.text || typeof event.text === "string" && event.text || "";
      if (text.trim()) {
        this.sink.addEvent("thinking", "Thinking", text.trim());
        this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
      }
      return;
    }
    if (kind === "tool" || kind === "tool_call" || kind === "tool_use") {
      this.hasTerminalResult = false;
      this.handleTool(event, part);
      return;
    }
    if (kind === "tool_result" || kind === "tool-result") {
      this.handleToolResultEvent(event, part);
      return;
    }
    if (kind === "step_finish" || kind === "step-finish") {
      this.ingestStepUsage(
        part.tokens ?? part.usage ?? event.tokens ?? event.usage ?? event
      );
      this.sink.updateActivity("OpenCode step finished");
      return;
    }
    if (kind === "finish" || kind === "usage") {
      this.ingestUsage(part.tokens ?? part.usage ?? event);
      this.sink.updateActivity("OpenCode step finished");
      return;
    }
    if (kind === "result" || kind === "final") {
      const text = this.extractText(event, part);
      if (text) {
        if (this.streamText) {
          this.finalMessage = `${this.streamText}${text}`.trim();
          this.streamText = "";
        } else {
          this.finalMessage = text;
        }
        this.emitMessage(this.finalMessage);
      } else if (this.streamText.trim()) {
        this.finalMessage = this.streamText.trim();
        this.streamText = "";
        this.emitMessage(this.finalMessage);
      }
      this.ingestUsage(part.tokens ?? event.tokens ?? event);
      if (!this.error) this.hasTerminalResult = true;
      return;
    }
    if (kind === "error" || event.error !== void 0) {
      const detail = extractErrorDetail(event.error ?? event.message ?? part.text ?? event) || "OpenCode error.";
      this.setError(detail);
      return;
    }
    if (typeof part.text === "string" && part.text.trim()) {
      this.handleText(event, part);
      return;
    }
    if (event.error) {
      this.setError(
        extractErrorDetail(event.error) || "OpenCode error."
      );
    }
  }
  finalize() {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
    }
  }
  extractSessionId(event, part) {
    for (const value of [
      event.sessionID,
      event.sessionId,
      event.session_id,
      part.sessionID,
      part.sessionId
    ]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  }
  extractText(event, part) {
    const raw = part.text ?? event.text ?? event.content ?? event.message ?? event.delta;
    if (typeof raw === "string") return raw;
    if (raw !== void 0) return contentToText(raw);
    return "";
  }
  handleText(event, part) {
    const text = this.extractText(event, part);
    if (!text) return;
    if (event.delta === true) {
      this.streamText += text;
      this.sink.updateActivity(`Writing: ${this.streamText.trim().slice(0, 120)}`);
      return;
    }
    const combined = this.streamText ? `${this.streamText}${text}` : text;
    this.streamText = "";
    this.finalMessage = combined.trim();
    this.emitMessage(this.finalMessage);
  }
  handleTool(event, part) {
    const stateRaw = part.state ?? event.state;
    const state = stateRaw && typeof stateRaw === "object" && !Array.isArray(stateRaw) ? stateRaw : {};
    const name = typeof part.tool === "string" && part.tool || typeof part.name === "string" && part.name || typeof event.tool === "string" && event.tool || typeof event.name === "string" && event.name || "tool";
    const id = typeof part.callID === "string" && part.callID || typeof part.callId === "string" && part.callId || typeof part.id === "string" && part.id || typeof event.callID === "string" && event.callID || typeof event.id === "string" && event.id || "";
    if (id) this.toolNames.set(id, name);
    const status = typeof state.status === "string" ? state.status : typeof event.status === "string" ? event.status : "running";
    const key = id || `${name}:${JSON.stringify(state.input ?? part.input ?? {})}`;
    if (status === "completed" || status === "error" || status === "failed") {
      this.emitToolResult(
        key,
        name,
        status !== "completed",
        state.output ?? state.error ?? part.output ?? part.result ?? event.output
      );
      return;
    }
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const input = state.input ?? part.input ?? event.args ?? event.input ?? {};
    const stateTitle = typeof state.title === "string" ? state.title.trim() : "";
    let formattedInput;
    if (typeof input === "string") {
      formattedInput = input;
    } else if (stateTitle && input && typeof input === "object" && !Array.isArray(input)) {
      const rec = input;
      const hasSummary = typeof rec.toolSummary === "string" && rec.toolSummary.trim() || typeof rec.description === "string" && rec.description.trim() || typeof rec.summary === "string" && rec.summary.trim() || typeof rec.title === "string" && rec.title.trim();
      formattedInput = hasSummary ? formatToolArgs(rec) : formatToolArgs({ title: stateTitle, ...rec });
    } else {
      formattedInput = formatToolArgs(input);
    }
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      formattedInput
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolResultEvent(event, part) {
    const name = typeof part.tool === "string" && part.tool || typeof part.name === "string" && part.name || typeof event.tool === "string" && event.tool || typeof event.name === "string" && event.name || "tool";
    const id = typeof part.callID === "string" && part.callID || typeof event.callID === "string" && event.callID || typeof event.id === "string" && event.id || `${name}:${part.output ?? event.output ?? ""}`;
    const isError = event.is_error === true || event.isError === true || event.status === "error" || event.status === "failed";
    this.emitToolResult(
      id,
      name,
      isError,
      part.output ?? event.output ?? event.result ?? event.content
    );
  }
  emitToolResult(key, name, isError, rawOutput) {
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    const text = contentToText(rawOutput ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  ingestStepUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const summed = { ...this.usage ?? {} };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_creation_tokens",
      "reasoning_tokens",
      "total_tokens"
    ]) {
      const value = normalized[key];
      if (value !== void 0) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }
    this.usage = summed;
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "OpenCode error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/dsh.ts
import fs5 from "node:fs";
import os3 from "node:os";
import path5 from "node:path";
import { spawnSync as spawnSync2 } from "node:child_process";
var DSH_CLI_RELATIVE = path5.join(
  "dsh",
  "node_modules",
  "@deepseek-ai",
  "dsh-desktop-host",
  "lib",
  "cli.js"
);
var DSH_ELECTRON_ENV = {
  ELECTRON_RUN_AS_NODE: "1"
};
var DSH_APP_BASENAME = /^DeepSeek Harness(?:\.exe)?$/i;
function homeDirFromEnv(env) {
  return env.USERPROFILE?.trim() || env.HOME?.trim() || (env.HOMEDRIVE && env.HOMEPATH ? path5.join(env.HOMEDRIVE, env.HOMEPATH) : "") || os3.homedir();
}
function asarPathForInstallDir(installDir) {
  if (process.platform === "darwin") {
    if (path5.extname(installDir).toLowerCase() === ".app") {
      return path5.join(installDir, "Contents", "Resources", "app.asar");
    }
    const macOsDir = path5.dirname(installDir);
    if (path5.basename(macOsDir).toLowerCase() === "macos" && path5.basename(path5.dirname(macOsDir)).toLowerCase() === "contents") {
      return path5.join(
        path5.dirname(macOsDir),
        "Resources",
        "app.asar"
      );
    }
  }
  return path5.join(installDir, "resources", "app.asar");
}
function exePathForInstallDir(installDir) {
  if (process.platform === "darwin") {
    if (path5.extname(installDir).toLowerCase() === ".app") {
      return path5.join(
        installDir,
        "Contents",
        "MacOS",
        "DeepSeek Harness"
      );
    }
    if (path5.basename(path5.dirname(installDir)).toLowerCase() === "macos" && path5.basename(path5.dirname(path5.dirname(installDir))).toLowerCase() === "contents") {
      return installDir;
    }
  }
  if (process.platform === "win32") {
    return path5.join(installDir, "DeepSeek Harness.exe");
  }
  return path5.join(installDir, "DeepSeek Harness");
}
function electronCommandForLayout(exePath, asarPath) {
  if (!isFile(exePath) || !isFile(asarPath)) return null;
  const cliJs = path5.join(asarPath, DSH_CLI_RELATIVE);
  return {
    command: [exePath, "--expose-internals", cliJs],
    resolvedPath: exePath,
    env: { ...DSH_ELECTRON_ENV }
  };
}
function resolveInstallDir(installDir) {
  return electronCommandForLayout(
    exePathForInstallDir(installDir),
    asarPathForInstallDir(installDir)
  );
}
function ascendForInstallDir(startDir) {
  let current = path5.resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    const resolved = resolveInstallDir(current);
    if (resolved) return resolved;
    const parent = path5.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
function resolveDshCandidate(foundPath, env) {
  void env;
  const normalized = path5.resolve(foundPath);
  if (/\.(cmd|bat)$/i.test(normalized)) {
    const resolved = ascendForInstallDir(path5.dirname(normalized));
    if (resolved) return resolved;
    throw new Error(
      `Could not unwrap DeepSeek Harness command shim '${foundPath}': expected a bundled 'DeepSeek Harness.exe' with 'resources/app.asar' in a parent directory. Refusing to invoke cmd.exe.`
    );
  }
  const baseName = path5.basename(normalized);
  if (DSH_APP_BASENAME.test(baseName)) {
    let asarPath;
    if (process.platform === "darwin" && path5.basename(path5.dirname(normalized)).toLowerCase() === "macos" && path5.basename(path5.dirname(path5.dirname(normalized))).toLowerCase() === "contents") {
      asarPath = path5.join(
        path5.dirname(path5.dirname(normalized)),
        "Resources",
        "app.asar"
      );
    } else {
      asarPath = path5.join(
        path5.dirname(normalized),
        "resources",
        "app.asar"
      );
    }
    const resolved = electronCommandForLayout(normalized, asarPath);
    if (resolved) return resolved;
    throw new Error(
      `Could not locate DeepSeek Harness app.asar next to '${foundPath}' (expected '${asarPath}' or macOS Contents/Resources/app.asar).`
    );
  }
  if (/\.(?:c|m)?js$/i.test(normalized)) {
    const segments = normalized.split(path5.sep);
    const asarIndex = segments.findIndex(
      (segment) => segment.toLowerCase().endsWith("app.asar")
    );
    if (asarIndex > 0) {
      const asarPath = segments.slice(0, asarIndex + 1).join(path5.sep);
      const exePath = path5.join(
        path5.dirname(asarPath),
        "..",
        ...process.platform === "darwin" ? ["MacOS", "DeepSeek Harness"] : process.platform === "win32" ? ["DeepSeek Harness.exe"] : ["DeepSeek Harness"]
      );
      const resolved = electronCommandForLayout(path5.normalize(exePath), asarPath);
      if (resolved) return resolved;
    }
    return {
      command: [process.execPath, normalized],
      resolvedPath: normalized
    };
  }
  return { command: [normalized], resolvedPath: normalized };
}
function findDshOnPath(env) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const dirs = pathValue.split(path5.delimiter).filter(Boolean);
  const candidateNames2 = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh.bat", "dsh"] : ["dsh"];
  for (const dir of dirs) {
    for (const name of candidateNames2) {
      const candidate = path5.join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}
function defaultInstallDirs(env) {
  if (process.platform === "win32") {
    const dirs2 = [];
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      dirs2.push(path5.join(localAppData, "Programs", "DeepSeek Harness"));
    }
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || "";
    if (programFiles) {
      dirs2.push(path5.join(programFiles, "DeepSeek Harness"));
    }
    return dirs2;
  }
  if (process.platform === "darwin") {
    const dirs2 = ["/Applications/DeepSeek Harness.app"];
    const home2 = homeDirFromEnv(env);
    if (home2) {
      dirs2.push(path5.join(home2, "Applications", "DeepSeek Harness.app"));
    }
    return dirs2;
  }
  const dirs = ["/opt/DeepSeek Harness"];
  const home = homeDirFromEnv(env);
  if (home) {
    dirs.push(path5.join(home, ".local", "share", "DeepSeek Harness"));
  }
  return dirs;
}
function findDshCommand(env = process.env, source) {
  const commandOverride11 = typeof source === "string" ? source : source?.command;
  const override = commandOverride11?.trim();
  if (override) {
    const found = findExecutablePath(override, env);
    if (!found) {
      throw new Error(
        `Could not locate DeepSeek Harness CLI: configured command '${override}' was not found.`
      );
    }
    return resolveDshCandidate(found, env);
  }
  const envCliPath = env.DSH_CLI_PATH?.trim();
  if (envCliPath) {
    const found = findExecutablePath(envCliPath, env);
    if (!found) {
      throw new Error(
        `Could not locate DeepSeek Harness CLI: DSH_CLI_PATH '${envCliPath}' was not found.`
      );
    }
    return resolveDshCandidate(found, env);
  }
  const onPath = findDshOnPath(env);
  if (onPath) return resolveDshCandidate(onPath, env);
  for (const installDir of defaultInstallDirs(env)) {
    const resolved = resolveInstallDir(installDir);
    if (resolved) return resolved;
  }
  throw new Error(
    "Could not locate DeepSeek Harness CLI (dsh). Install DeepSeek Harness, add 'dsh' to PATH, set DSH_CLI_PATH, or configure a command override for the harness."
  );
}
function parseDshModelSpec(rawModel) {
  const raw = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!raw || raw.toLowerCase() === "default") return null;
  const slash = raw.indexOf("/");
  if (slash > 0) {
    const provider = raw.slice(0, slash).trim();
    const model = raw.slice(slash + 1).trim();
    if (provider && model) {
      return { provider, model };
    }
  }
  return { provider: "deepseek-official", model: raw };
}
function leadingIndent(line) {
  let count = 0;
  while (count < line.length && (line[count] === " " || line[count] === "	")) {
    count += 1;
  }
  return count;
}
var EXECUTABLE_YAML_TAG_RE = /(?:(?:!!|!<tag:yaml\.org,2002:|tag:yaml\.org,2002:)\s*(?:js|python|ruby|perl|php|exec)(?:\/|>|\b))/i;
function extractLlmPiAiBlock(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^- id:\s*(?:llm-pi-ai|"llm-pi-ai"|'llm-pi-ai')\s*(?:#.*)?$/.test(
      lines[i] ?? ""
    )) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  const block = [];
  let skipIndent = null;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (i > start && /^- /.test(line)) break;
    if (skipIndent !== null) {
      if (line.trim() === "" || leadingIndent(line) > skipIndent) {
        continue;
      }
      skipIndent = null;
    }
    if (EXECUTABLE_YAML_TAG_RE.test(line)) {
      skipIndent = leadingIndent(line);
      continue;
    }
    block.push(line);
  }
  while (block.length > 0 && !(block[block.length - 1] ?? "").trim()) {
    block.pop();
  }
  return block.length > 0 ? block.join("\n") : null;
}
function buildDshOverlayYaml(options = {}) {
  const env = options.env ?? process.env;
  const entries = [];
  if (options.inheritLocalCredentials === true || env.DSH_HEADLESS_LOCAL_CREDENTIALS === "1") {
    entries.push("- id: credentials\n  disabled: false");
  }
  if (options.inheritDesktopProviders === true || env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS === "1" || env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS?.toLowerCase() === "true") {
    const home = options.homeDir?.trim() || homeDirFromEnv(env);
    const rawDshHome = options.dshHome?.trim() || env.DSH_HOME?.trim() || path5.join(home, ".dsh");
    const dshHome = rawDshHome === "~" ? home : rawDshHome.startsWith("~/") || rawDshHome.startsWith("~\\") ? path5.join(home, rawDshHome.slice(2)) : rawDshHome;
    const desktopPatch = path5.join(
      dshHome,
      "profiles",
      "desktop",
      "cordis.patch.yml"
    );
    if (isFile(desktopPatch)) {
      try {
        const text = fs5.readFileSync(desktopPatch, "utf8");
        const block = extractLlmPiAiBlock(text);
        if (block) entries.push(block);
      } catch {
      }
    }
  }
  const spec = parseDshModelSpec(options.model);
  if (spec) {
    const lines = [
      "- id: agent-default-model",
      "  config:",
      `    provider: ${JSON.stringify(spec.provider)}`,
      `    model: ${JSON.stringify(spec.model)}`
    ];
    const effort = typeof options.effort === "string" ? options.effort.trim() : "";
    if (effort) {
      lines.push(`    reasoningEffort: ${JSON.stringify(effort)}`);
    }
    entries.push(lines.join("\n"));
  }
  if (entries.length === 0) return "[]\n";
  return `${entries.join("\n")}
`;
}
var DSH_SANDBOX_MODES = [
  "read-only",
  "workspace-write",
  "danger-full-access"
];
var DSH_RESUME_SESSION_REQUIRED_ERROR = "DeepSeek Harness (dsh) resume requires an explicit non-empty session_id; 'dsh --profile headless' does not support --continue/--last.";
function assertDshSandbox(sandbox) {
  if (!DSH_SANDBOX_MODES.includes(sandbox)) {
    throw new Error(
      `DeepSeek Harness (dsh) does not support sandbox '${sandbox}'. Supported sandboxes: ${DSH_SANDBOX_MODES.join(", ")}.`
    );
  }
}
function buildDshArgs(options) {
  const sandbox = options.sandbox ?? "danger-full-access";
  assertDshSandbox(sandbox);
  const sessionId = typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  if (options.resume && !sessionId) {
    throw new Error(DSH_RESUME_SESSION_REQUIRED_ERROR);
  }
  const args = [
    "--profile",
    "headless",
    "--patch",
    options.patchFile,
    "--json",
    "--permission-mode",
    sandbox,
    "--approval-policy",
    "never"
  ];
  for (const addDir of options.addDirs ?? []) {
    if (typeof addDir === "string" && addDir.trim()) {
      args.push("--add-dir", addDir);
    }
  }
  if (options.resume) {
    args.push("--session-id", sessionId);
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  args.push("-");
  return args;
}
function resolveDshWorktreeAddDir(worktreeCwd) {
  try {
    const result = spawnSync2(
      "git",
      ["-C", worktreeCwd, "rev-parse", "--git-common-dir"],
      {
        encoding: "utf8",
        timeout: 1e4,
        windowsHide: true
      }
    );
    if (result.error || result.status !== 0) return null;
    const raw = (result.stdout || "").trim();
    if (!raw) return null;
    const resolved = path5.resolve(worktreeCwd, raw);
    return resolved || null;
  } catch {
    return null;
  }
}
function asRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}
function dshReasonErrorDetail(reason, fallback) {
  const record = asRecord(reason);
  if (record) {
    if (record.error !== void 0 && record.error !== null && record.error !== false) {
      const detail2 = extractErrorDetail(record.error).trim();
      if (detail2) return detail2;
    }
    const code = typeof record.code === "string" ? record.code.trim() : typeof record.code === "number" ? String(record.code) : "";
    const message = typeof record.message === "string" ? record.message.trim() : "";
    if (code && message) return `${code}: ${message}`;
    if (message) return message;
    if (code) return code;
    const detail = extractErrorDetail(record).trim();
    if (detail && detail !== "{}" && detail !== "null") return detail;
    if (typeof record.kind === "string" && record.kind && record.kind !== "completed") {
      return `${fallback} (${record.kind})`;
    }
    return fallback;
  }
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return fallback;
}
var DshStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    switch (kind) {
      case "session": {
        const sessionId = typeof event.sessionId === "string" && event.sessionId.trim() || typeof event.session_id === "string" && event.session_id.trim() || "";
        if (sessionId) {
          this.setSessionId(sessionId);
          this.sink.updateActivity(`Session ${sessionId}`);
        }
        break;
      }
      case "status": {
        this.handleStatus(event);
        break;
      }
      case "thinking": {
        const text = typeof event.text === "string" ? event.text.trim() : "";
        if (text) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
        break;
      }
      case "text": {
        const text = typeof event.text === "string" ? event.text : "";
        if (text.trim()) {
          this.sink.markFirstToken?.();
          this.finalMessage = text;
          this.emitMessage(text);
          this.sink.updateActivity(`Message: ${text.trim().slice(0, 120)}`);
        }
        break;
      }
      case "tool_call": {
        this.handleToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleToolResult(event);
        break;
      }
      case "final": {
        this.handleFinal(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.message ?? event.error ?? event) || "DeepSeek Harness error.";
        this.setError(detail, true);
        break;
      }
      default:
        break;
    }
  }
  finalize() {
    if (this.finalMessage && this.finalMessage !== this.lastEmittedMessage) {
      this.emitMessage(this.finalMessage);
    }
    if (this.error && this.error !== this.emittedError) {
      this.setError(this.error, true);
    }
  }
  setSessionId(sessionId) {
    if (!sessionId || sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.sink.setSessionId(sessionId);
  }
  handleStatus(event) {
    const phase = typeof event.phase === "string" ? event.phase : "";
    const turn = typeof event.turn === "number" || typeof event.turn === "string" ? event.turn : "";
    const step = typeof event.step === "number" || typeof event.step === "string" ? event.step : "";
    if (phase === "turn_start") {
      this.sink.updateActivity(
        turn !== "" ? `Turn ${turn} started` : "Turn started"
      );
      return;
    }
    if (phase === "step_start") {
      this.sink.updateActivity(
        step !== "" ? `Turn ${turn} step ${step}` : "Step started"
      );
      return;
    }
    if (phase === "step_end") {
      this.accumulateUsage(event.usage);
      this.sink.updateActivity(
        step !== "" ? `Turn ${turn} step ${step} finished` : "Step finished"
      );
      return;
    }
    if (phase === "turn_end") {
      const reason = event.reason;
      const reasonRecord = asRecord(reason);
      const reasonKind = reasonRecord && typeof reasonRecord.kind === "string" ? reasonRecord.kind : "";
      if (reasonKind === "error") {
        this.setError(
          dshReasonErrorDetail(reason, "DeepSeek Harness turn failed."),
          false
        );
      } else if (reasonKind === "completed") {
        if (this.error) this.clearError();
      }
      if (reasonRecord || typeof reason === "string") {
        if (reasonKind !== "error") {
          this.sink.updateActivity(
            reasonKind === "completed" ? `Turn ${turn} completed` : "Turn ended"
          );
        }
      }
      return;
    }
  }
  accumulateUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    const summed = { ...this.usage ?? {} };
    for (const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "reasoning_tokens",
      "total_tokens"
    ]) {
      const value = normalized[key];
      if (value !== void 0) {
        summed[key] = (summed[key] ?? 0) + value;
      }
    }
    this.usage = summed;
    this.sink.setUsage?.(this.usage);
  }
  handleToolCall(event) {
    const callId = typeof event.callId === "string" && event.callId.trim() || typeof event.call_id === "string" && event.call_id.trim() || "";
    const name = typeof event.tool === "string" && event.tool.trim() || typeof event.name === "string" && event.name.trim() || typeof event.tool_name === "string" && event.tool_name.trim() || "tool";
    if (callId) this.toolNames.set(callId, name);
    const input = event.input ?? event.args ?? {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof input === "string" ? input : formatToolArgs(input)
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolResult(event) {
    const callId = typeof event.callId === "string" && event.callId.trim() || typeof event.call_id === "string" && event.call_id.trim() || "";
    const name = (callId ? this.toolNames.get(callId) : void 0) || typeof event.tool === "string" && event.tool.trim() || typeof event.name === "string" && event.name.trim() || "tool";
    const isError = event.status === "error" || event.status === "failed" || event.isError === true || event.is_error === true;
    let text = "";
    if (isError) {
      if (event.error !== void 0 && event.error !== null) {
        text = typeof event.error === "string" ? event.error.trim() : extractErrorDetail(event.error).trim();
      }
      if (!text && event.result !== void 0) text = formatJsonText(event.result);
    } else {
      const raw = event.result ?? event.output ?? event.error;
      text = formatResultText(raw);
    }
    if (!text) {
      text = isError ? "Tool returned an error." : "Tool completed.";
    }
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  handleFinal(event) {
    this.sink.markGenerationEnd?.();
    const sessionId = typeof event.sessionId === "string" && event.sessionId.trim() || typeof event.session_id === "string" && event.session_id.trim() || "";
    if (sessionId) this.setSessionId(sessionId);
    if (typeof event.text === "string" && event.text.trim()) {
      this.finalMessage = event.text;
      this.emitMessage(event.text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const reason = event.reason;
    const reasonRecord = asRecord(reason);
    if (reasonRecord) {
      const kind = typeof reasonRecord.kind === "string" ? reasonRecord.kind : "";
      if (kind === "completed") {
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
      } else {
        this.hasTerminalResult = false;
        const fallback = kind === "error" ? "DeepSeek Harness error." : kind ? `DeepSeek Harness ended: ${kind}` : "DeepSeek Harness run did not complete.";
        this.setError(dshReasonErrorDetail(reasonRecord, fallback), true);
      }
    } else if (typeof reason === "string" && reason.trim()) {
      if (reason.trim() === "completed") {
        if (this.error) this.clearError();
        this.hasTerminalResult = true;
      } else {
        this.hasTerminalResult = false;
        this.setError(reason.trim(), true);
      }
    } else if (!this.error) {
      this.hasTerminalResult = true;
    }
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
  }
  emittedError = "";
  setError(detail, emit) {
    const normalized = detail.trim();
    if (!normalized) return;
    this.error = normalized;
    if (emit && normalized !== this.emittedError) {
      this.emittedError = normalized;
      this.sink.addEvent("error", "DeepSeek Harness error", normalized);
    }
    this.sink.updateActivity(`Error: ${normalized}`);
  }
  clearError() {
    this.error = "";
    this.emittedError = "";
  }
};
function formatResultText(raw) {
  if (typeof raw === "string") return raw;
  if (raw === void 0 || raw === null) return "";
  if (Array.isArray(raw)) {
    const parts = raw.map((part) => {
      if (typeof part === "string") return part;
      const record2 = asRecord(part);
      if (!record2) return "";
      if (typeof record2.text === "string") return record2.text;
      if (typeof record2.content === "string") return record2.content;
      return "";
    }).filter((part) => part.trim().length > 0);
    if (parts.length > 0) return parts.join("\n");
  }
  const record = asRecord(raw);
  if (record) {
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    if (record.content !== void 0) {
      const nested = formatResultText(record.content);
      if (nested.trim()) return nested;
    }
    if (typeof record.output === "string") return record.output;
    if (record.output !== void 0) {
      const nested = formatResultText(record.output);
      if (nested.trim()) return nested;
    }
  }
  return formatJsonText(raw);
}

// mcp-server/src/backends/copilot.ts
function commandOverride4(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord2(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function findCopilotCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride4(source),
    "copilot",
    env,
    "Copilot"
  ).command;
}
function assertCopilotSandbox(sandbox) {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Copilot CLI headless mode requires --allow-all and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`
  );
}
function buildCopilotArgs(options) {
  assertCopilotSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "Copilot CLI does not support reasoning_effort/--effort; omit reasoning_effort or configure a model that handles effort internally."
    );
  }
  const args = [
    "-p",
    options.prompt ?? "",
    "--output-format",
    "json"
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--allow-all");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var CopilotStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  streamText = "";
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const data = asRecord2(event.data);
    const session = this.extractSessionId(event, data);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    this.ingestUsage(data.usage);
    switch (kind) {
      case "session.start":
      case "session.resume": {
        this.sink.updateActivity("Copilot session initialized");
        break;
      }
      case "assistant.message_delta": {
        this.handleDelta(event, data);
        break;
      }
      case "assistant.message": {
        this.handleAssistantMessage(event, data);
        break;
      }
      case "tool.execution_start": {
        this.handleToolStart(event, data);
        break;
      }
      case "tool.execution_complete": {
        this.handleToolComplete(event, data);
        break;
      }
      case "result":
      case "session.shutdown": {
        this.handleResult(event, data);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(
          event.error ?? event.message ?? data.error ?? data.message ?? event
        ) || "Copilot error.";
        this.setError(detail);
        break;
      }
      // Claude-compatible shapes emitted by some Copilot builds.
      case "assistant": {
        this.handleClaudeAssistant(event);
        break;
      }
      case "user": {
        this.handleClaudeUser(event);
        break;
      }
      case "tool_call": {
        this.handleGenericToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleGenericToolResult(event);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
  }
  extractSessionId(event, data) {
    const session = firstString(
      data.sessionId,
      data.session_id,
      event.sessionId,
      event.session_id
    );
    return session || null;
  }
  handleDelta(event, data) {
    const raw = data.deltaContent ?? data.delta ?? data.text ?? event.deltaContent ?? event.delta ?? event.text;
    const text = typeof raw === "string" ? raw : raw !== void 0 ? contentToText(raw) : "";
    if (!text) return;
    this.sink.markFirstToken?.();
    this.streamText += text;
    this.sink.updateActivity(
      `Writing: ${this.streamText.trim().slice(0, 120)}`
    );
  }
  handleAssistantMessage(event, data) {
    this.ingestUsage(data.usage ?? event.usage);
    const reasoning = firstString(
      data.reasoningText,
      data.reasoning,
      event.reasoningText,
      event.reasoning
    );
    const contentRaw = data.content ?? event.content;
    const contentText = typeof contentRaw === "string" ? contentRaw.trim() : contentRaw !== void 0 ? contentToText(contentRaw).trim() : "";
    const toolRequestsRaw = data.toolRequests ?? event.toolRequests;
    const toolRequests = Array.isArray(toolRequestsRaw) ? toolRequestsRaw : [];
    const fingerprint = `${firstString(data.messageId, event.messageId, event.id)}|${safeStringify(contentRaw)}|${safeStringify(toolRequestsRaw)}|${reasoning}`;
    if (contentRaw !== void 0 || reasoning || toolRequests.length > 0) {
      if (this.seenAssistant.has(fingerprint)) return;
      this.seenAssistant.add(fingerprint);
      if (this.seenAssistant.size > 200) {
        const oldest = this.seenAssistant.values().next().value;
        if (oldest !== void 0) this.seenAssistant.delete(oldest);
      }
    }
    if (reasoning) {
      this.sink.markFirstToken?.();
      this.sink.addEvent("thinking", "Thinking", reasoning);
      this.sink.updateActivity("Thinking...");
    }
    let text = contentText;
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.sink.markFirstToken?.();
      this.finalMessage = text;
      this.emitMessage(text);
    }
    for (const rawRequest of toolRequests) {
      const request = asRecord2(rawRequest);
      const name = firstString(
        request.name,
        request.toolName,
        request.tool,
        "tool"
      );
      const id = firstString(
        request.id,
        request.toolCallId,
        request.callId
      );
      const args = request.arguments ?? request.args ?? request.input ?? request.parameters ?? {};
      this.emitToolCall(id, name, args);
    }
  }
  handleToolStart(event, data) {
    const name = firstString(
      data.toolName,
      data.name,
      event.toolName,
      event.name,
      "tool"
    );
    const id = firstString(
      data.toolCallId,
      data.toolCallID,
      data.id,
      event.toolCallId,
      event.id
    );
    const args = data.arguments ?? data.args ?? data.input ?? event.arguments ?? event.args ?? event.input ?? {};
    this.emitToolCall(id, name, args);
  }
  handleToolComplete(event, data) {
    const id = firstString(
      data.toolCallId,
      data.toolCallID,
      data.callId,
      event.toolCallId,
      event.id
    );
    const name = firstString(
      data.toolName,
      data.name,
      event.toolName,
      event.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = data.success === false || data.isError === true || data.is_error === true || event.success === false || event.isError === true || event.is_error === true;
    const raw = isError ? data.error ?? data.result ?? data.output ?? event.error ?? event.result ?? event.output : data.result ?? data.output ?? data.error ?? event.result ?? event.output ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleResult(event, data) {
    this.sink.markGenerationEnd?.();
    this.ingestUsage(
      event.usage ?? data.usage ?? event.stats ?? data.stats ?? event
    );
    const raw = event.result ?? data.result ?? event.content ?? data.content;
    let text = "";
    if (typeof raw === "string") text = raw.trim();
    else if (raw !== void 0) text = contentToText(raw).trim();
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? data.error ?? event.message ?? event.result
      ) || (text ? `Copilot error: ${text}` : "Copilot error.");
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  handleClaudeAssistant(event) {
    const message = event.message && typeof event.message === "object" ? event.message : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
    const fingerprint = `${safeStringify(message.id ?? "")}|${safeStringify(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = firstString(part.thinking, part.text);
        if (text) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          this.sink.markFirstToken?.();
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString(part.name, "tool");
        this.emitToolCall(id, name, part.input ?? {});
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleClaudeUser(event) {
    const message = event.message && typeof event.message === "object" ? event.message : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part;
      if (record.type !== "tool_result") continue;
      const id = typeof record.tool_use_id === "string" ? record.tool_use_id : "";
      const name = (id ? this.toolNames.get(id) : void 0) || typeof record.name === "string" && record.name || "tool";
      const isError = record.is_error === true;
      const text = contentToText(record.content) || (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
    }
  }
  handleGenericToolCall(event) {
    const data = asRecord2(event.data);
    const name = firstString(
      event.toolName,
      event.name,
      event.tool,
      data.toolName,
      data.name,
      "tool"
    );
    const id = firstString(
      event.toolCallId,
      event.tool_call_id,
      event.call_id,
      event.id,
      data.toolCallId,
      data.id
    );
    const args = event.arguments ?? event.args ?? event.input ?? event.parameters ?? data.arguments ?? data.args ?? data.input ?? {};
    this.emitToolCall(id, name, args);
  }
  handleGenericToolResult(event) {
    const data = asRecord2(event.data);
    const id = firstString(
      event.toolCallId,
      event.tool_use_id,
      event.toolCallID,
      event.call_id,
      event.id,
      data.toolCallId,
      data.id
    );
    const name = firstString(
      event.toolName,
      event.name,
      event.tool,
      data.toolName,
      data.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.isError === true || event.is_error === true || event.success === false || data.isError === true || data.is_error === true || data.success === false;
    const raw = event.result ?? event.output ?? event.content ?? event.error ?? data.result ?? data.output ?? data.content ?? data.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.markGenerationEnd?.();
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Copilot error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/cursor.ts
function commandOverride5(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord3(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString2(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify2(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var CURSOR_FORBIDDEN_SANDBOX_FLAGS = [
  "--yolo",
  "--force",
  "-f",
  "--sandbox",
  "--mode"
];
function assertCursorExtraArgsAllowed(extraArgs, sandbox) {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = CURSOR_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`)
    );
    if (match) {
      throw new Error(
        `Cursor CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`
      );
    }
  }
}
function extractPayloadText(raw) {
  if (raw === void 0 || raw === null) return "";
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) return contentToText(raw).trim();
  if (typeof raw === "object") {
    const record = raw;
    const hasExtractableText = typeof record.text === "string" || typeof record.content === "string" || typeof record.output === "string" || record.content !== void 0 && contentToText(record.content).trim() !== "" || record.output !== void 0 && contentToText(record.output).trim() !== "";
    if (!hasExtractableText) return "";
    return contentToText(raw).trim();
  }
  return contentToText(raw).trim();
}
function findCursorCommand(env = process.env, source) {
  const override = commandOverride5(source)?.trim();
  if (override) {
    return resolveExecutableOrThrow(override, "cursor-agent", env, "Cursor").command;
  }
  const cursorAgent = resolveExecutable(void 0, "cursor-agent", env);
  if (cursorAgent) return cursorAgent.command;
  const agent = resolveExecutable(void 0, "agent", env);
  if (agent) return agent.command;
  throw new Error(
    "Could not locate Cursor CLI (add 'cursor-agent' or 'agent' to PATH, or set a command override for the harness)."
  );
}
function buildCursorArgs(options) {
  assertCursorExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = ["-p", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  const lowered = model.toLowerCase();
  if (model && lowered !== "default" && lowered !== "auto") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "read-only") {
    args.push("--mode", "ask");
  } else if (options.sandbox === "workspace-write") {
    args.push("--force", "--sandbox", "enabled");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--force", "--sandbox", "disabled");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var CursorStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    this.ingestUsage(asRecord3(event.data).usage);
    switch (kind) {
      case "system":
      case "init": {
        this.sink.updateActivity("Cursor session initialized");
        break;
      }
      case "thinking": {
        const text = firstString2(event.text, event.thinking) || contentToText(event.content ?? event.message ?? event.delta);
        if (text.trim()) {
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
        break;
      }
      case "assistant": {
        this.handleAssistant(event);
        break;
      }
      case "tool_call": {
        this.handleToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleToolResult(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Cursor error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event) {
    const session = firstString2(
      event.session_id,
      event.sessionId,
      asRecord3(event.message).session_id
    );
    return session || null;
  }
  handleAssistant(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
    const fingerprint = `${safeStringify2(message.id ?? "")}|${safeStringify2(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = firstString2(part.thinking, part.text);
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use" || part.type === "tool_call") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString2(part.name, "tool");
        const args = part.input ?? part.arguments ?? part.args ?? {};
        this.emitToolCall(id, name, args);
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleToolCall(event) {
    const subtype = typeof event.subtype === "string" ? event.subtype.toLowerCase() : "";
    const toolCallRaw = event.tool_call;
    let nestedName = "";
    let nested = {};
    if (toolCallRaw && typeof toolCallRaw === "object" && !Array.isArray(toolCallRaw)) {
      const direct = toolCallRaw;
      if (typeof direct.name === "string" || typeof direct.toolName === "string" || typeof direct.args === "object") {
        nested = direct;
      } else {
        for (const [key, value] of Object.entries(direct)) {
          if (value && typeof value === "object" && !Array.isArray(value)) {
            nestedName = key;
            nested = value;
            break;
          }
        }
      }
    }
    const name = firstString2(
      event.toolName,
      event.tool_name,
      event.name,
      event.tool,
      nestedName,
      nested.name,
      nested.toolName,
      "tool"
    );
    const id = firstString2(
      event.call_id,
      event.tool_call_id,
      event.toolCallId,
      event.id,
      event.callId,
      nested.id
    );
    if (id) this.toolNames.set(id, name);
    const args = nested.args ?? nested.arguments ?? nested.parameters ?? nested.input ?? event.args ?? event.arguments ?? event.input ?? event.parameters ?? {};
    const result = nested.result ?? event.result ?? event.output ?? event.content;
    const isError = event.isError === true || event.is_error === true || nested.isError === true || nested.is_error === true || typeof nested.status === "string" && /error|fail/i.test(nested.status) || result && typeof result === "object" && !Array.isArray(result) && result.success === false;
    if (subtype === "completed" || subtype === "complete") {
      const raw = isError ? nested.error ?? event.error ?? result : result;
      const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
      return;
    }
    this.emitToolCall(id, name, args);
  }
  handleToolResult(event) {
    const data = asRecord3(event.data);
    const id = firstString2(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id,
      data.tool_call_id,
      data.toolCallId
    );
    const name = firstString2(
      event.toolName,
      event.tool_name,
      event.name,
      event.tool,
      data.toolName,
      data.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.isError === true || event.is_error === true || event.success === false || data.isError === true || data.is_error === true;
    const raw = event.result ?? event.output ?? event.content ?? event.value ?? event.error ?? data.result ?? data.output ?? data.content ?? data.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleResult(event) {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw = event.result ?? event.text ?? event.content ?? event.message;
    const text = extractPayloadText(raw);
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(event.error ?? event.message ?? event.result) || (text ? `Cursor error: ${text}` : "Cursor error.");
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify2(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Cursor error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/qwen.ts
function commandOverride6(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord4(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString3(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify3(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var QWEN_FORBIDDEN_SANDBOX_FLAGS = [
  "--yolo",
  "-y",
  "--approval-mode"
];
function assertQwenExtraArgsAllowed(extraArgs, sandbox) {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = QWEN_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`)
    );
    if (match) {
      throw new Error(
        `Qwen CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`
      );
    }
  }
}
function findQwenCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride6(source),
    "qwen",
    env,
    "Qwen"
  ).command;
}
function buildQwenArgs(options) {
  assertQwenExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = [
    "-p",
    options.prompt !== void 0 ? options.prompt : "",
    "--output-format",
    "stream-json"
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
  }
  if (options.sandbox === "read-only") {
    args.push("--approval-mode", "plan");
  } else if (options.sandbox === "workspace-write") {
    args.push("--approval-mode", "auto-edit");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--yolo");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--resume", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var QwenStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  streamText = "";
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    this.ingestUsage(event.stats);
    switch (kind) {
      case "init":
      case "session":
      case "system": {
        this.sink.updateActivity("Qwen session initialized");
        break;
      }
      case "thought":
      case "thinking": {
        this.handleThinking(event);
        break;
      }
      case "message": {
        this.handleGeminiMessage(event);
        break;
      }
      case "assistant": {
        this.handleClaudeAssistant(event);
        break;
      }
      case "user": {
        this.handleClaudeUser(event);
        break;
      }
      case "tool_use":
      case "tool_call":
      case "function_call": {
        this.handleToolUse(event);
        break;
      }
      case "tool_result":
      case "function_response": {
        this.handleToolResult(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Qwen error.";
        const severity = typeof event.severity === "string" ? event.severity.trim().toLowerCase() : "";
        if (severity === "warning" || severity === "warn") {
          if (detail.trim()) {
            this.sink.addEvent("status", "Qwen warning", detail);
            this.sink.updateActivity(`Warning: ${detail.slice(0, 120)}`);
          }
          break;
        }
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
  }
  extractSessionId(event) {
    const session = firstString3(
      event.session_id,
      event.sessionId,
      event.thread_id,
      asRecord4(event.message).session_id
    );
    return session || null;
  }
  handleThinking(event) {
    const text = firstString3(event.text, event.thinking, event.thought) || contentToText(event.content ?? event.message ?? "");
    const trimmed = text.trim();
    if (!trimmed) return;
    this.sink.markFirstToken?.();
    this.sink.addEvent("thinking", "Thinking", trimmed);
    this.sink.updateActivity(`Thinking: ${trimmed.slice(0, 120)}`);
  }
  handleGeminiMessage(event) {
    const role = typeof event.role === "string" ? event.role : "assistant";
    if (role !== "assistant" && role !== "model") return;
    const raw = event.content ?? event.text ?? event.message ?? event.delta;
    const text = typeof raw === "string" ? raw : raw !== void 0 ? contentToText(raw) : "";
    if (!text) return;
    this.sink.markFirstToken?.();
    if (event.delta === true) {
      this.streamText += text;
      this.sink.updateActivity(
        `Writing: ${this.streamText.trim().slice(0, 120)}`
      );
      return;
    }
    const combined = this.streamText ? `${this.streamText}${text}` : text;
    this.streamText = "";
    this.finalMessage = combined.trim();
    this.emitMessage(this.finalMessage);
  }
  handleClaudeAssistant(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
    const fingerprint = `${safeStringify3(message.id ?? "")}|${safeStringify3(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = firstString3(part.thinking, part.text);
        if (text) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          this.sink.markFirstToken?.();
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use" || part.type === "tool_call") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString3(part.name, "tool");
        this.emitToolCall(id, name, part.input ?? {});
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleClaudeUser(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part;
      if (record.type !== "tool_result") continue;
      const id = typeof record.tool_use_id === "string" ? record.tool_use_id : "";
      const name = (id ? this.toolNames.get(id) : void 0) || typeof record.name === "string" && record.name || "tool";
      const isError = record.is_error === true;
      const text = contentToText(record.content) || (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
    }
  }
  handleToolUse(event) {
    const nested = asRecord4(event.tool);
    const name = firstString3(
      event.tool_name,
      event.name,
      nested.name,
      event.tool,
      "tool"
    );
    const id = firstString3(
      event.tool_id,
      event.id,
      event.call_id,
      event.tool_call_id
    );
    const args = event.parameters ?? event.args ?? event.input ?? event.arguments ?? nested.args ?? {};
    this.emitToolCall(id, name, args);
  }
  handleToolResult(event) {
    const id = firstString3(
      event.tool_id,
      event.tool_use_id,
      event.tool_call_id,
      event.call_id,
      event.id
    );
    const name = firstString3(
      event.tool_name,
      event.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.is_error === true || event.isError === true || event.success === false || event.status === "error" || event.status === "failed";
    const raw = event.output ?? event.result ?? event.content ?? event.response ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleResult(event) {
    this.sink.markGenerationEnd?.();
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.response === "string") text = event.response.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (typeof event.message === "string") text = event.message.trim();
    else if (typeof event.text === "string") text = event.text.trim();
    else if (event.result !== void 0) {
      text = contentToText(event.result).trim();
    }
    if (!text && this.streamText.trim()) {
      text = this.streamText.trim();
    }
    this.streamText = "";
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? event.message ?? event.result ?? event.text
      ) || "Qwen error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify3(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.markGenerationEnd?.();
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Qwen error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/kimi.ts
function commandOverride7(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord5(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString4(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify4(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function findKimiCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride7(source),
    "kimi",
    env,
    "Kimi"
  ).command;
}
function assertKimiSandbox(sandbox) {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Kimi CLI print mode only supports --yolo and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`
  );
}
function buildKimiArgs(options) {
  assertKimiSandbox(options.sandbox);
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    "--prompt",
    options.prompt ?? ""
  ];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--yolo");
  }
  if (options.resume) {
    if (options.sessionId) {
      args.push("--session", options.sessionId);
    } else {
      args.push("--continue");
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var KimiStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const role = typeof event.role === "string" ? event.role : "";
    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    this.ingestUsage(asRecord5(event.message).usage);
    if (kind === "error") {
      const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Kimi error.";
      this.setError(detail);
      return;
    }
    if (kind === "session" || kind === "init") {
      this.sink.updateActivity("Kimi session initialized");
      return;
    }
    if (role === "assistant") {
      this.handleAssistant(event);
      return;
    }
    if (role === "tool") {
      this.handleToolRole(event);
      return;
    }
    switch (kind) {
      case "tool_call": {
        this.handleToolCallEvent(event);
        break;
      }
      case "tool_result": {
        this.handleToolResultEvent(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event, kind) {
    const direct = firstString4(
      event.session_id,
      event.sessionId,
      event.thread_id,
      asRecord5(event.message).session_id
    );
    if (direct) return direct;
    if (kind === "session" || kind === "init") {
      const id = firstString4(event.id);
      if (id) return id;
    }
    return null;
  }
  handleAssistant(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const toolCallsRaw = message.tool_calls ?? message.toolCalls ?? event.tool_calls ?? event.toolCalls;
    const toolCalls = Array.isArray(toolCallsRaw) ? toolCallsRaw : [];
    const fingerprint = `${safeStringify4(message.id ?? "")}|${safeStringify4(content)}|${safeStringify4(toolCallsRaw)}`;
    if (content !== void 0 || toolCalls.length > 0) {
      if (this.seenAssistant.has(fingerprint)) return;
      this.seenAssistant.add(fingerprint);
      if (this.seenAssistant.size > 200) {
        const oldest = this.seenAssistant.values().next().value;
        if (oldest !== void 0) this.seenAssistant.delete(oldest);
      }
    }
    const textParts = [];
    if (typeof content === "string") {
      if (content.trim()) textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawPart of content) {
        if (typeof rawPart === "string") {
          if (rawPart.trim()) textParts.push(rawPart);
          continue;
        }
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart;
        const partType = typeof part.type === "string" ? part.type.toLowerCase() : "";
        if (partType === "think" || partType === "thinking" || partType === "reasoning" || part.think !== void 0 || part.thinking !== void 0) {
          const thinkText = firstString4(
            part.think,
            part.thinking,
            part.text,
            part.content
          );
          if (thinkText) {
            this.sink.addEvent("thinking", "Thinking", thinkText);
            this.sink.updateActivity(`Thinking: ${thinkText.slice(0, 120)}`);
          }
          continue;
        }
        if (partType === "tool_use" || partType === "tool_call" || partType === "tool_use_block") {
          const id = firstString4(part.id, part.tool_call_id);
          const name = firstString4(part.name, part.toolName, "tool");
          const args = part.input ?? part.arguments ?? part.args ?? part.parameters ?? {};
          this.emitToolCall(id, name, args);
          continue;
        }
        const text = firstString4(part.text, part.content);
        if (text) textParts.push(text);
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
    for (const rawCall of toolCalls) {
      const call = asRecord5(rawCall);
      const fn = asRecord5(call.function);
      const name = firstString4(
        fn.name,
        call.name,
        call.toolName,
        call.tool_name,
        "tool"
      );
      const id = firstString4(call.id, call.tool_call_id, call.toolCallId);
      const args = fn.arguments ?? call.arguments ?? call.args ?? call.input ?? call.parameters ?? {};
      this.emitToolCall(id, name, args);
    }
  }
  handleToolRole(event) {
    const id = firstString4(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id
    );
    const name = firstString4(
      event.name,
      event.tool_name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.is_error === true || event.isError === true || event.status === "error" || event.status === "failed";
    const raw = event.content ?? event.result ?? event.output ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleToolCallEvent(event) {
    const name = firstString4(
      event.tool_name,
      event.toolName,
      event.name,
      event.tool,
      "tool"
    );
    const id = firstString4(
      event.tool_call_id,
      event.toolCallId,
      event.call_id,
      event.id
    );
    const args = event.arguments ?? event.args ?? event.input ?? event.parameters ?? {};
    this.emitToolCall(id, name, args);
  }
  handleToolResultEvent(event) {
    const id = firstString4(
      event.tool_call_id,
      event.toolCallId,
      event.tool_use_id,
      event.call_id,
      event.id
    );
    const name = firstString4(
      event.tool_name,
      event.toolName,
      event.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.is_error === true || event.isError === true || event.success === false || event.status === "error" || event.status === "failed";
    const raw = event.result ?? event.output ?? event.content ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleResult(event) {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.response === "string") text = event.response.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (typeof event.message === "string") text = event.message.trim();
    else if (typeof event.text === "string") text = event.text.trim();
    else if (event.result !== void 0) {
      text = contentToText(event.result).trim();
    }
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? event.message ?? event.result ?? event.text
      ) || "Kimi error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify4(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Kimi error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/droid.ts
function commandOverride8(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord6(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString5(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify5(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var DROID_FORBIDDEN_SANDBOX_FLAGS = ["--auto"];
function assertDroidExtraArgsAllowed(extraArgs, sandbox) {
  if (sandbox === "danger-full-access" || !extraArgs) return;
  for (const raw of extraArgs) {
    const arg = String(raw);
    const match = DROID_FORBIDDEN_SANDBOX_FLAGS.find(
      (flag) => arg === flag || arg.startsWith(`${flag}=`)
    );
    if (match) {
      throw new Error(
        `Droid CLI extraArgs cannot override sandbox/approval flag '${match}' when sandbox is '${sandbox ?? "default"}'; use sandbox: "danger-full-access" to opt in.`
      );
    }
  }
}
var DROID_RESUME_SESSION_REQUIRED_ERROR = "Droid CLI resume requires an explicit sessionId (--session-id).";
function extractPayloadText2(raw) {
  if (raw === void 0 || raw === null) return "";
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) return contentToText(raw).trim();
  if (typeof raw === "object") {
    const record = raw;
    const hasExtractableText = typeof record.text === "string" || typeof record.content === "string" || typeof record.output === "string" || record.content !== void 0 && contentToText(record.content).trim() !== "" || record.output !== void 0 && contentToText(record.output).trim() !== "";
    if (!hasExtractableText) return "";
    return contentToText(raw).trim();
  }
  return contentToText(raw).trim();
}
function findDroidCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride8(source),
    "droid",
    env,
    "Droid"
  ).command;
}
function buildDroidArgs(options) {
  if (options.resume && !options.sessionId) {
    throw new Error(DROID_RESUME_SESSION_REQUIRED_ERROR);
  }
  assertDroidExtraArgsAllowed(options.extraArgs, options.sandbox);
  const args = ["exec", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("-m", options.model);
  }
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    args.push("-r", effort);
  }
  if (options.sandbox === "workspace-write") {
    args.push("--auto", "medium");
  } else if (options.sandbox === "danger-full-access") {
    args.push("--auto", "high");
  }
  if (options.resume && options.sessionId) {
    args.push("--session-id", options.sessionId);
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var DroidStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    switch (kind) {
      case "system": {
        this.sink.updateActivity("Droid session initialized");
        break;
      }
      case "message": {
        this.handleMessage(event);
        break;
      }
      case "thinking": {
        const text = firstString5(event.text, event.thinking, event.content) || contentToText(event.message ?? "");
        if (text.trim()) {
          this.sink.addEvent("thinking", "Thinking", text.trim());
          this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
        }
        break;
      }
      case "tool_call": {
        this.handleToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleToolResult(event);
        break;
      }
      case "completion": {
        this.handleCompletion(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Droid error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event) {
    const session = firstString5(
      event.session_id,
      event.sessionId,
      asRecord6(event.message).session_id
    );
    return session || null;
  }
  handleMessage(event) {
    const msgRaw = event.message;
    const message = msgRaw && typeof msgRaw === "object" && !Array.isArray(msgRaw) ? msgRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const role = typeof message.role === "string" ? message.role : typeof event.role === "string" ? event.role : "assistant";
    if (role !== "assistant" && role !== "model") return;
    const content = message.content ?? event.content;
    if (content === void 0) return;
    const fingerprint = `${safeStringify5(message.id ?? "")}|${safeStringify5(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    if (typeof content === "string") {
      if (content.trim()) textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const rawPart of content) {
        if (typeof rawPart === "string") {
          if (rawPart.trim()) textParts.push(rawPart);
          continue;
        }
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart;
        const partType = typeof part.type === "string" ? part.type.toLowerCase() : "";
        if (partType === "thinking" || partType === "think" || partType === "reasoning" || part.thinking !== void 0) {
          const thinkText = firstString5(part.thinking, part.think, part.text);
          if (thinkText) {
            this.sink.addEvent("thinking", "Thinking", thinkText);
            this.sink.updateActivity("Thinking...");
          }
        } else if (partType === "tool_use" || partType === "tool_call") {
          const id = firstString5(part.id, part.tool_call_id);
          const name = firstString5(part.name, part.toolName, "tool");
          const args = part.input ?? part.arguments ?? part.args ?? part.parameters ?? {};
          this.emitToolCall(id, name, args);
        } else {
          const text = firstString5(part.text);
          if (text) textParts.push(text);
        }
      }
    } else {
      const text = contentToText(content).trim();
      if (text) textParts.push(text);
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleToolCall(event) {
    const name = firstString5(
      event.toolName,
      event.tool_name,
      event.name,
      event.tool,
      "tool"
    );
    const id = firstString5(
      event.toolCallId,
      event.tool_call_id,
      event.call_id,
      event.id
    );
    const args = event.parameters ?? event.arguments ?? event.args ?? event.input ?? {};
    this.emitToolCall(id, name, args);
  }
  handleToolResult(event) {
    const id = firstString5(
      event.toolCallId,
      event.tool_call_id,
      event.tool_use_id,
      event.call_id,
      event.id
    );
    const name = firstString5(
      event.toolName,
      event.tool_name,
      event.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.isError === true || event.is_error === true || event.success === false || event.status === "error" || event.status === "failed";
    const raw = event.value ?? event.result ?? event.output ?? event.content ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleCompletion(event) {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw = event.finalText ?? event.summary ?? event.result ?? event.text ?? event.message;
    let text = "";
    if (typeof raw === "string") text = raw.trim();
    else if (raw !== void 0) text = contentToText(raw).trim();
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
  }
  handleResult(event) {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    const raw = event.finalText ?? event.result ?? event.text ?? event.message ?? event.content;
    const text = extractPayloadText2(raw);
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? event.message ?? event.result ?? event.text
      ) || "Droid error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify5(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Droid error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/amp.ts
function commandOverride9(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function firstString6(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify6(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function findAmpCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride9(source),
    "amp",
    env,
    "Amp"
  ).command;
}
function assertAmpSandbox(sandbox) {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Amp CLI headless execute mode requires --dangerously-allow-all and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`
  );
}
var AMP_MODES = /* @__PURE__ */ new Set(["smart", "rush", "deep", "free", "large"]);
function buildAmpArgs(options) {
  assertAmpSandbox(options.sandbox);
  const effort = options.effort?.trim() ?? "";
  if (effort) {
    throw new Error(
      "Amp CLI does not support reasoning_effort/--effort; select an Amp mode via model (smart, rush, deep, free, large) instead."
    );
  }
  const args = [];
  if (options.resume) {
    args.push("threads", "continue");
    if (options.sessionId) args.push(options.sessionId);
    args.push("--execute", "--stream-json");
  } else {
    args.push("--execute", "--stream-json");
  }
  const model = options.model?.trim().toLowerCase() ?? "";
  if (model && AMP_MODES.has(model)) {
    args.push("--mode", model);
  }
  if (options.sandbox === "danger-full-access") {
    args.push("--dangerously-allow-all");
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var AmpStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    switch (kind) {
      case "system": {
        this.sink.updateActivity("Amp session initialized");
        break;
      }
      case "assistant": {
        this.handleAssistant(event);
        break;
      }
      case "user": {
        this.handleUser(event);
        break;
      }
      case "result": {
        this.handleResult(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Amp error.";
        this.setError(detail);
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event) {
    const session = firstString6(
      event.session_id,
      event.sessionId,
      event.message?.session_id
    );
    return session || null;
  }
  handleAssistant(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const content = message.content ?? event.content;
    const parts = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : [];
    const fingerprint = `${safeStringify6(message.id ?? "")}|${safeStringify6(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "thinking" || part.type === "redacted_thinking") {
        const text = firstString6(part.thinking, part.text);
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity("Thinking...");
        }
      } else if (part.type === "text") {
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text);
        }
      } else if (part.type === "tool_use") {
        const id = typeof part.id === "string" ? part.id : "";
        const name = firstString6(part.name, "tool");
        this.emitToolCall(id, name, part.input ?? {});
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleUser(event) {
    const messageRaw = event.message;
    const message = messageRaw && typeof messageRaw === "object" && !Array.isArray(messageRaw) ? messageRaw : event;
    const content = message.content ?? event.content;
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const record = part;
      if (record.type !== "tool_result") continue;
      const id = typeof record.tool_use_id === "string" ? record.tool_use_id : "";
      const name = (id ? this.toolNames.get(id) : void 0) || typeof record.name === "string" && record.name || "tool";
      const isError = record.is_error === true;
      const text = contentToText(record.content) || (isError ? "Tool returned an error." : "Tool completed.");
      this.emitToolResult(id, name, isError, text);
    }
  }
  handleResult(event) {
    this.ingestUsage(event.usage ?? event.stats ?? event);
    let text = "";
    if (typeof event.result === "string") text = event.result.trim();
    else if (typeof event.text === "string") text = event.text.trim();
    else if (typeof event.message === "string") text = event.message.trim();
    else if (typeof event.content === "string") text = event.content.trim();
    else if (event.result !== void 0) {
      text = contentToText(event.result).trim();
    }
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? event.message ?? event.result ?? event.text
      ) || "Amp error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify6(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Amp error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/goose.ts
function commandOverride10(source) {
  if (typeof source === "string") return source;
  return source?.command;
}
function asRecord7(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value;
  }
  return {};
}
function firstString7(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeStringify7(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function extractPayloadText3(raw) {
  if (raw === void 0 || raw === null) return "";
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) return contentToText(raw).trim();
  if (typeof raw === "object") {
    const record = raw;
    const hasExtractableText = typeof record.text === "string" || typeof record.content === "string" || typeof record.output === "string" || record.content !== void 0 && contentToText(record.content).trim() !== "" || record.output !== void 0 && contentToText(record.output).trim() !== "";
    if (!hasExtractableText) return "";
    return contentToText(raw).trim();
  }
  return contentToText(raw).trim();
}
function findGooseCommand(env = process.env, source) {
  return resolveExecutableOrThrow(
    commandOverride10(source),
    "goose",
    env,
    "Goose"
  ).command;
}
function assertGooseSandbox(sandbox) {
  if (!sandbox || sandbox === "danger-full-access") return;
  throw new Error(
    `Goose CLI headless mode requires GOOSE_MODE=auto and cannot enforce sandbox '${sandbox}'. Only 'danger-full-access' is supported.`
  );
}
function buildGooseArgs(options) {
  assertGooseSandbox(options.sandbox);
  const args = ["run", "-i", "-", "--output-format", "stream-json"];
  const model = options.model?.trim() ?? "";
  if (model && model.toLowerCase() !== "default") {
    args.push("--model", options.model);
  }
  if (options.resume) {
    args.push("--resume");
    if (options.sessionId) {
      args.push("--name", options.sessionId);
    }
  }
  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }
  return args;
}
var GooseStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  toolNames = /* @__PURE__ */ new Map();
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  seenAssistant = /* @__PURE__ */ new Set();
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      event = parsed;
    } catch {
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(event) {
    const kind = typeof event.type === "string" ? event.type : "";
    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    this.ingestUsage(event.usage);
    this.ingestUsage(asRecord7(event.message).usage);
    switch (kind) {
      case "message": {
        this.handleMessage(event);
        break;
      }
      case "complete":
      case "result": {
        this.handleComplete(event);
        break;
      }
      case "notification": {
        this.handleNotification(event);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(event.error ?? event.message ?? event) || "Goose error.";
        this.setError(detail);
        break;
      }
      case "tool_call":
      case "tool_use": {
        this.handleDirectToolCall(event);
        break;
      }
      case "tool_result": {
        this.handleDirectToolResult(event);
        break;
      }
      case "session":
      case "init":
      case "system": {
        this.sink.updateActivity("Goose session initialized");
        break;
      }
      default: {
        break;
      }
    }
  }
  finalize() {
  }
  extractSessionId(event, kind) {
    const direct = firstString7(
      event.session_id,
      event.sessionId,
      asRecord7(event.message).session_id,
      asRecord7(event.message).sessionId
    );
    if (direct) return direct;
    if (kind === "session" || kind === "init") {
      const id = firstString7(event.id);
      if (id) return id;
    }
    return null;
  }
  handleMessage(event) {
    const msgRaw = event.message;
    const message = msgRaw && typeof msgRaw === "object" && !Array.isArray(msgRaw) ? msgRaw : event;
    this.ingestUsage(message.usage);
    this.ingestUsage(event.usage);
    const role = typeof message.role === "string" ? message.role : typeof event.role === "string" ? event.role : "assistant";
    const allowText = role === "assistant" || role === "model" || role === "";
    const content = message.content ?? event.content;
    if (content === void 0) return;
    const fingerprint = `${safeStringify7(message.id ?? "")}|${safeStringify7(content)}`;
    if (this.seenAssistant.has(fingerprint)) return;
    this.seenAssistant.add(fingerprint);
    if (this.seenAssistant.size > 200) {
      const oldest = this.seenAssistant.values().next().value;
      if (oldest !== void 0) this.seenAssistant.delete(oldest);
    }
    const textParts = [];
    const items = Array.isArray(content) ? content : [content];
    for (const item of items) {
      if (typeof item === "string") {
        if (allowText && item.trim()) textParts.push(item);
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const block = item;
      const blockType = typeof block.type === "string" ? block.type.toLowerCase() : "";
      if (blockType === "thinking" || blockType === "think" || blockType === "reasoning" || block.thinking !== void 0) {
        const text = firstString7(block.thinking, block.think, block.text);
        if (text) {
          this.sink.addEvent("thinking", "Thinking", text);
          this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
        }
        continue;
      }
      if (blockType === "toolrequest" || blockType === "tool_request" || blockType === "tool_call" || blockType === "tool_use") {
        this.handleToolRequestBlock(block);
        continue;
      }
      if (blockType === "toolresponse" || blockType === "tool_response" || blockType === "tool_result") {
        this.handleToolResponseBlock(block);
        continue;
      }
      if (blockType === "text" || typeof block.text === "string") {
        if (allowText && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text);
        }
      }
    }
    const joined = textParts.join("\n").trim();
    if (joined) {
      this.finalMessage = joined;
      this.emitMessage(joined);
    }
  }
  handleToolRequestBlock(block) {
    const toolCall = asRecord7(block.toolCall ?? block.tool_call);
    const value = asRecord7(toolCall.value);
    const call = value.name !== void 0 || value.arguments !== void 0 ? value : toolCall;
    const id = firstString7(
      block.id,
      block.toolCallId,
      block.tool_call_id,
      toolCall.id,
      call.id
    );
    const name = firstString7(
      call.name,
      call.toolName,
      block.name,
      block.toolName,
      "tool"
    );
    const args = call.arguments ?? call.args ?? call.input ?? call.parameters ?? block.arguments ?? block.args ?? block.input ?? block.parameters ?? {};
    this.emitToolCall(id, name, args);
  }
  handleToolResponseBlock(block) {
    const toolResult = asRecord7(block.toolResult ?? block.tool_result);
    const value = asRecord7(toolResult.value);
    const id = firstString7(
      block.id,
      block.toolCallId,
      block.tool_call_id,
      toolResult.id
    );
    const name = firstString7(
      block.name,
      block.toolName,
      toolResult.name,
      toolResult.toolName,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const status = firstString7(block.status, toolResult.status);
    const isError = block.isError === true || block.is_error === true || toolResult.isError === true || toolResult.is_error === true || /error|fail/i.test(status);
    const raw = block.result ?? block.value ?? block.output ?? block.content ?? block.error ?? toolResult.result ?? value.output ?? value.result ?? toolResult.value ?? toolResult.output ?? toolResult.content ?? toolResult.error ?? block.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  handleComplete(event) {
    this.ingestUsage(
      event.usage ?? event.stats ?? event.message ?? event
    );
    const raw = event.finalText ?? event.finalMessage ?? event.result ?? event.text ?? event.message ?? event.content;
    const text = extractPayloadText3(raw);
    if (text) {
      this.finalMessage = text;
      this.emitMessage(text);
    } else if (this.finalMessage) {
      this.emitMessage(this.finalMessage);
    }
    const subtype = typeof event.subtype === "string" ? event.subtype : "";
    const isError = event.is_error === true || event.isError === true || event.success === false || Boolean(event.error) || /error|fail/i.test(subtype) || typeof event.status === "string" && /error|fail/i.test(event.status);
    if (isError) {
      this.hasTerminalResult = false;
      const detail = extractErrorDetail(
        event.error ?? event.message ?? event.result ?? event.text
      ) || "Goose error.";
      this.setError(detail);
    } else {
      this.hasTerminalResult = true;
    }
  }
  handleNotification(event) {
    const detail = extractErrorDetail(
      event.message ?? event.text ?? event.notification ?? event.data ?? event
    ) || "Notification";
    this.sink.addEvent("status", "Goose notification", detail);
    this.sink.updateActivity(`Notification: ${detail.slice(0, 120)}`);
  }
  handleDirectToolCall(event) {
    const toolCall = asRecord7(event.toolCall ?? event.tool_call);
    const value = asRecord7(toolCall.value);
    const call = value.name !== void 0 ? value : toolCall;
    const id = firstString7(
      event.id,
      event.tool_call_id,
      event.toolCallId,
      toolCall.id
    );
    const name = firstString7(
      event.toolName,
      event.name,
      event.tool_name,
      call.name,
      call.toolName,
      "tool"
    );
    const args = event.arguments ?? event.args ?? event.input ?? event.parameters ?? call.arguments ?? call.args ?? call.input ?? call.parameters ?? {};
    this.emitToolCall(id, name, args);
  }
  handleDirectToolResult(event) {
    const id = firstString7(
      event.tool_call_id,
      event.toolCallId,
      event.tool_use_id,
      event.call_id,
      event.id
    );
    const name = firstString7(
      event.toolName,
      event.tool_name,
      event.name,
      id ? this.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = event.isError === true || event.is_error === true || event.success === false || event.status === "error" || event.status === "failed";
    const raw = event.result ?? event.output ?? event.content ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.emitToolResult(id, name, isError, text);
  }
  emitToolCall(id, name, rawArgs) {
    if (id) this.toolNames.set(id, name);
    const key = id || `${name}:${safeStringify7(rawArgs)}`;
    if (this.seenToolCalls.has(key)) return;
    this.seenToolCalls.add(key);
    const formatted = typeof rawArgs === "string" ? rawArgs : formatToolArgs(rawArgs);
    this.sink.addEvent("tool_call", `Tool call: ${name}`, formatted);
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  emitToolResult(id, name, isError, text) {
    const key = id || `${name}:${text}`;
    if (this.seenToolResults.has(key)) return;
    this.seenToolResults.add(key);
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Goose error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};

// mcp-server/src/backends/acp.ts
import fs6 from "node:fs";
import path6 from "node:path";
var MAX_THOUGHT_BUFFER_BYTES = 64 * 1024;
var MAX_STREAM_BUFFER_BYTES = 2 * 1024 * 1024;
var MAX_TRACKED_TOOLS = 2e3;
function sliceToByteLimit(text, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}
function appendBoundedText(current, addition, maxBytes) {
  if (!addition) return { value: current, truncated: false };
  const currentBytes = Buffer.byteLength(current, "utf8");
  if (currentBytes >= maxBytes) {
    return { value: current, truncated: true };
  }
  const remaining = maxBytes - currentBytes;
  if (Buffer.byteLength(addition, "utf8") <= remaining) {
    return { value: current + addition, truncated: false };
  }
  return {
    value: current + sliceToByteLimit(addition, remaining),
    truncated: true
  };
}
function findAcpCommand(harness, env = process.env) {
  const command = harness.command?.trim();
  if (!command) {
    throw new Error(
      `Harness '${harness.id}' (acp) requires a 'command' override in config.json.`
    );
  }
  const resolved = resolveExecutableOrThrow(
    command,
    command,
    env,
    harness.displayName || harness.id
  ).command;
  if (resolved.length === 1) {
    assertWindowsCommandSafe(resolved[0], env);
  }
  return resolved;
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function extractOptions(params) {
  const raw = params.options;
  if (!Array.isArray(raw)) return [];
  const options = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim()) options.push({ optionId: entry });
      continue;
    }
    if (!isPlainObject(entry)) continue;
    const id = (typeof entry.optionId === "string" && entry.optionId.trim() ? entry.optionId : void 0) ?? (typeof entry.id === "string" && entry.id.trim() ? entry.id : void 0);
    if (!id) continue;
    options.push({
      optionId: id,
      kind: typeof entry.kind === "string" ? entry.kind : void 0,
      name: typeof entry.name === "string" ? entry.name : void 0
    });
  }
  return options;
}
function pickAllow(options, allowPersistent = false) {
  if (allowPersistent) {
    const exact = options.find((option) => {
      const kind = option.kind?.toLowerCase();
      return kind === "allow_always" || kind === "allow_once";
    });
    if (exact) return exact;
    return options.find((option) => /allow/i.test(option.optionId)) ?? null;
  }
  const once = options.find(
    (option) => option.kind?.toLowerCase() === "allow_once"
  );
  if (once) return once;
  return options.find(
    (option) => option.kind?.toLowerCase() !== "allow_always" && /allow/i.test(option.optionId) && !/always/i.test(option.optionId)
  ) ?? null;
}
function pickReject(options) {
  const exact = options.find((option) => {
    const kind = option.kind?.toLowerCase();
    return kind === "reject_once" || kind === "reject_always";
  });
  if (exact) return exact;
  return options.find((option) => /reject|deny/i.test(option.optionId)) ?? null;
}
function allowDecision(options, allowPersistent = false) {
  const option = pickAllow(options, allowPersistent);
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}
function rejectDecision(options) {
  const option = pickReject(options);
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}
function realpathOrResolve(target) {
  const resolved = path6.resolve(target);
  try {
    return fs6.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function resolveRealTarget(candidate, cwd) {
  const absolute = path6.resolve(cwd, candidate);
  const suffix = [];
  let current = absolute;
  for (; ; ) {
    try {
      const real = fs6.realpathSync(current);
      return suffix.length > 0 ? path6.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path6.dirname(current);
      if (parent === current) return null;
      suffix.push(path6.basename(current));
      current = parent;
    }
  }
}
function isPathInsideRealCwd(realCwd, resolvedTarget) {
  const from = process.platform === "win32" ? realCwd.toLowerCase() : realCwd;
  const to = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path6.relative(from, to);
  if (!relative) return true;
  if (path6.isAbsolute(relative)) return false;
  if (relative === "..") return false;
  if (relative.startsWith(`..${path6.sep}`)) return false;
  if (relative.startsWith("../") || relative.startsWith("..\\")) {
    return false;
  }
  return true;
}
var KNOWN_ACP_PATH_KEYS = /* @__PURE__ */ new Set([
  "path",
  "file_path",
  "filePath",
  "Path",
  "file",
  "files",
  "paths",
  "destination",
  "dest",
  "dst",
  "target",
  "target_path",
  "targetPath",
  "new_path",
  "newPath",
  "old_path",
  "oldPath",
  "source",
  "src",
  "source_path",
  "sourcePath",
  "from",
  "to"
]);
var PATH_LIKE_KEY_RE = /(?:path|dest|dst|target|dir|file|src|source|from|to)/i;
function extractLocationPaths(toolCall) {
  const paths = [];
  let hasUnvalidatedPathKey = false;
  if (Array.isArray(toolCall.locations)) {
    for (const location of toolCall.locations) {
      if (typeof location === "string") {
        if (location.trim()) paths.push(location);
        continue;
      }
      if (isPlainObject(location)) {
        if (typeof location.path === "string" && location.path.trim()) {
          paths.push(location.path);
        }
      }
    }
  }
  if (isPlainObject(toolCall.rawInput)) {
    for (const [key, value] of Object.entries(toolCall.rawInput)) {
      if (KNOWN_ACP_PATH_KEYS.has(key)) {
        if (typeof value === "string" && value.trim()) {
          paths.push(value);
        } else if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === "string" && item.trim()) {
              paths.push(item);
            } else if (item !== void 0 && item !== null) {
              hasUnvalidatedPathKey = true;
            }
          }
        } else if (value !== void 0 && value !== null) {
          hasUnvalidatedPathKey = true;
        }
      } else if (PATH_LIKE_KEY_RE.test(key) && value !== void 0 && value !== null && value !== "") {
        hasUnvalidatedPathKey = true;
      }
    }
  }
  return { paths, hasUnvalidatedPathKey };
}
function chooseAcpPermissionOption(params, sandbox, cwd) {
  const options = extractOptions(params);
  const rawToolCall = isPlainObject(params.toolCall) ? params.toolCall : {};
  const toolCall = {
    kind: typeof rawToolCall.kind === "string" ? rawToolCall.kind : void 0,
    title: typeof rawToolCall.title === "string" ? rawToolCall.title : void 0,
    locations: Array.isArray(rawToolCall.locations) ? rawToolCall.locations : void 0,
    rawInput: rawToolCall.rawInput
  };
  const kind = toolCall.kind?.toLowerCase() ?? "";
  if (sandbox === "danger-full-access") {
    return allowDecision(options, true);
  }
  const readKinds = /* @__PURE__ */ new Set(["read", "search", "think"]);
  if (sandbox === "read-only") {
    if (readKinds.has(kind)) {
      const allow = pickAllow(options, false);
      if (allow) return { outcome: "selected", optionId: allow.optionId };
      return rejectDecision(options);
    }
    return rejectDecision(options);
  }
  if (readKinds.has(kind)) {
    const allow = pickAllow(options, false);
    if (allow) return { outcome: "selected", optionId: allow.optionId };
    return rejectDecision(options);
  }
  if (kind === "execute") {
    return rejectDecision(options);
  }
  const writeKinds = /* @__PURE__ */ new Set(["edit", "delete", "move"]);
  if (writeKinds.has(kind)) {
    const { paths: locationPaths, hasUnvalidatedPathKey } = extractLocationPaths(toolCall);
    if (locationPaths.length === 0) {
      return rejectDecision(options);
    }
    if ((kind === "move" || kind === "delete") && hasUnvalidatedPathKey) {
      return rejectDecision(options);
    }
    const realCwd = realpathOrResolve(cwd);
    for (const locationPath of locationPaths) {
      const resolvedTarget = resolveRealTarget(locationPath, cwd);
      if (!resolvedTarget || !isPathInsideRealCwd(realCwd, resolvedTarget)) {
        return rejectDecision(options);
      }
    }
    const allow = pickAllow(options, false);
    if (allow) return { outcome: "selected", optionId: allow.optionId };
    return rejectDecision(options);
  }
  return rejectDecision(options);
}
function chunkText(value) {
  if (typeof value === "string") return value;
  if (value === void 0 || value === null) return "";
  return contentToText(value);
}
function toolOutputText(value) {
  if (value === void 0 || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return contentToText(value);
  if (isPlainObject(value)) {
    if (value.text !== void 0 || value.content !== void 0 || value.output !== void 0) {
      return contentToText(value);
    }
    return formatToolArgs(value);
  }
  return contentToText(value);
}
var AcpSessionDriver = class {
  sessionId = null;
  finalMessage = "";
  error = "";
  usage = null;
  sink;
  prompt;
  cwd;
  sandbox;
  model;
  resumeSessionId;
  sendMessage;
  onDone;
  initId = 1;
  sessionIdReqId = 2;
  setModelId = 3;
  promptId = 4;
  done = false;
  replayingHistory = false;
  promptSent = false;
  thoughtBuffer = "";
  streamText = "";
  fullText = "";
  bufferTruncationNotified = false;
  lastEmittedMessage = "";
  toolCallSeq = 0;
  toolNames = /* @__PURE__ */ new Map();
  seenToolResults = /* @__PURE__ */ new Set();
  constructor(options) {
    this.sink = options.sink;
    this.prompt = options.prompt;
    this.cwd = options.cwd;
    this.sandbox = options.sandbox;
    this.model = typeof options.model === "string" ? options.model : "";
    this.resumeSessionId = typeof options.resumeSessionId === "string" && options.resumeSessionId.trim() ? options.resumeSessionId : null;
    this.sendMessage = options.sendMessage;
    this.onDone = options.onDone;
  }
  start() {
    this.sendMessage({
      jsonrpc: "2.0",
      id: this.initId,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: {
          name: "harnesses-orchestrator",
          version: SERVER_INFO.version
        },
        clientCapabilities: {}
      }
    });
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isPlainObject(parsed)) return;
    this.feedMessage(parsed);
  }
  feedMessage(msg) {
    const hasId = msg.id !== void 0 && msg.id !== null;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (method && hasId) {
      this.handleReverseRequest(msg, method);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.initId)) {
      this.handleInitializeResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.sessionIdReqId)) {
      this.handleSessionResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.setModelId)) {
      this.handleSetModelResponse(msg);
      return;
    }
    if (hasId && this.matchesRequestId(msg.id, this.promptId)) {
      this.handlePromptResponse(msg);
      return;
    }
    if (method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }
  cancel() {
    if (!this.sessionId || this.done) return;
    this.sendMessage({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionId }
    });
  }
  finalize() {
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text && !this.finalMessage) this.finalMessage = text;
  }
  matchesRequestId(id, expected) {
    return id === expected || String(id) === String(expected);
  }
  handleInitializeResponse(msg) {
    if (msg.error !== void 0 && msg.error !== null) {
      this.fail(
        extractErrorDetail(msg.error) || "ACP initialize failed."
      );
      return;
    }
    const result = isPlainObject(msg.result) ? msg.result : {};
    const agentCapabilities = isPlainObject(result.agentCapabilities) ? result.agentCapabilities : {};
    const loadSession = agentCapabilities.loadSession;
    if (this.resumeSessionId) {
      if (loadSession === false) {
        this.fail("ACP agent does not advertise session/load capability.");
        return;
      }
      this.replayingHistory = true;
      this.sendMessage({
        jsonrpc: "2.0",
        id: this.sessionIdReqId,
        method: "session/load",
        params: {
          sessionId: this.resumeSessionId,
          cwd: this.cwd,
          mcpServers: []
        }
      });
      return;
    }
    this.sendMessage({
      jsonrpc: "2.0",
      id: this.sessionIdReqId,
      method: "session/new",
      params: {
        cwd: this.cwd,
        mcpServers: []
      }
    });
  }
  handleSessionResponse(msg) {
    if (msg.error !== void 0 && msg.error !== null) {
      this.fail(
        extractErrorDetail(msg.error) || "ACP session setup failed."
      );
      return;
    }
    const result = isPlainObject(msg.result) ? msg.result : {};
    const candidate = typeof result.sessionId === "string" && result.sessionId.trim() ? result.sessionId : this.resumeSessionId;
    if (!candidate) {
      this.fail("ACP session did not return a sessionId.");
      return;
    }
    this.replayingHistory = false;
    this.sessionId = candidate;
    this.sink.setSessionId(candidate);
    this.sink.updateActivity(`Session ${candidate}`);
    const model = this.model.trim();
    if (model && model.toLowerCase() !== "default") {
      this.sendMessage({
        jsonrpc: "2.0",
        id: this.setModelId,
        method: "session/set_model",
        params: {
          sessionId: candidate,
          modelId: model
        }
      });
      return;
    }
    this.sendPrompt();
  }
  handleSetModelResponse(msg) {
    if (msg.error !== void 0 && msg.error !== null) {
      const errorRecord = isPlainObject(msg.error) ? msg.error : {};
      if (errorRecord.code === -32601 || errorRecord.code === "-32601") {
        const detail = "ACP agent does not support session/set_model (-32601); using the agent default model.";
        this.sink.addEvent("status", "ACP model selection", detail);
        this.sink.updateActivity(detail);
        this.sendPrompt();
        return;
      }
      this.fail(
        extractErrorDetail(msg.error) || "ACP session/set_model failed."
      );
      return;
    }
    this.sendPrompt();
  }
  sendPrompt() {
    if (!this.sessionId || this.done) return;
    this.promptSent = true;
    this.sendMessage({
      jsonrpc: "2.0",
      id: this.promptId,
      method: "session/prompt",
      params: {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: this.prompt }]
      }
    });
  }
  handlePromptResponse(msg) {
    this.sink.markGenerationEnd?.();
    const result = isPlainObject(msg.result) ? msg.result : {};
    if (result.usage !== void 0) {
      this.ingestUsage(result.usage);
    }
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text) this.finalMessage = text;
    if (msg.error !== void 0 && msg.error !== null) {
      const detail = extractErrorDetail(msg.error) || "ACP prompt failed.";
      this.setError(detail);
      this.finish();
      return;
    }
    const stopReason = typeof result.stopReason === "string" ? result.stopReason : void 0;
    const normalizedStop = stopReason?.trim().toLowerCase() ?? "";
    if (normalizedStop === "refusal") {
      this.setError("ACP agent refused the request.");
    } else if (normalizedStop === "cancelled" || normalizedStop === "canceled") {
      this.setError("ACP prompt cancelled.");
    } else if (normalizedStop && normalizedStop !== "end_turn" && normalizedStop !== "stop_sequence" && normalizedStop !== "completed" && normalizedStop !== "stop") {
      this.setError(
        `ACP prompt ended with non-success stopReason '${stopReason}'.`
      );
    }
    this.finish(stopReason);
  }
  handleReverseRequest(msg, method) {
    if (method === "session/request_permission") {
      const params = isPlainObject(msg.params) ? msg.params : {};
      const decision = chooseAcpPermissionOption(
        params,
        this.sandbox,
        this.cwd
      );
      this.sendMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: decision }
      });
      return;
    }
    this.sendMessage({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: "Method not supported by client"
      }
    });
  }
  handleSessionUpdate(rawParams) {
    if (this.replayingHistory || !this.promptSent) return;
    const params = isPlainObject(rawParams) ? rawParams : {};
    const update = isPlainObject(params.update) ? params.update : params;
    const kindRaw = update.sessionUpdate ?? update.type ?? "";
    const kind = typeof kindRaw === "string" ? kindRaw : "";
    if (isPlainObject(update.usage)) {
      this.ingestUsage(update.usage);
    }
    if (kind === "agent_thought_chunk" || kind === "thought") {
      const text = chunkText(update.content ?? update.text);
      if (text) {
        this.sink.markFirstToken?.();
        const appended = appendBoundedText(
          this.thoughtBuffer,
          text,
          MAX_THOUGHT_BUFFER_BYTES
        );
        this.thoughtBuffer = appended.value;
        if (appended.truncated) this.notifyBufferTruncation();
        this.sink.updateActivity("Thinking...");
      }
      return;
    }
    if (kind === "agent_message_chunk" || kind === "textDelta") {
      const text = chunkText(update.content ?? update.text);
      if (!text) return;
      this.sink.markFirstToken?.();
      this.flushThought();
      const streamAppended = appendBoundedText(
        this.streamText,
        text,
        MAX_STREAM_BUFFER_BYTES
      );
      this.streamText = streamAppended.value;
      const fullAppended = appendBoundedText(
        this.fullText,
        text,
        MAX_STREAM_BUFFER_BYTES
      );
      this.fullText = fullAppended.value;
      if (streamAppended.truncated || fullAppended.truncated) {
        this.notifyBufferTruncation();
      }
      this.sink.updateActivity(
        `Writing: ${this.streamText.trim().slice(0, 120)}`
      );
      return;
    }
    if (kind === "tool_call") {
      this.handleToolCallUpdate(update);
      return;
    }
    if (kind === "tool_call_update") {
      this.handleToolCallStatusUpdate(update);
      return;
    }
    if (kind === "usage_update") {
      this.ingestUsage(update.usage ?? update.tokens ?? update);
      return;
    }
  }
  handleToolCallUpdate(update) {
    this.flushThought();
    this.flushMessage();
    const rawName = update.kind ?? update.name ?? update.title ?? "tool";
    const name = typeof rawName === "string" && rawName.trim() ? rawName : "tool";
    const rawId = update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
    const id = typeof rawId === "string" && rawId.trim() ? rawId : String(rawId ?? `tool-${++this.toolCallSeq}`);
    this.setToolName(id, name);
    let payload = {};
    if (typeof update.title === "string" && update.title.trim()) {
      payload.title = update.title;
    }
    const rawInput = update.rawInput;
    if (isPlainObject(rawInput)) {
      payload = { ...payload, ...rawInput };
    } else if (rawInput !== void 0) {
      payload = { ...payload, input: rawInput };
    }
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      formatToolArgs(payload)
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolCallStatusUpdate(update) {
    const statusRaw = update.status;
    const status = typeof statusRaw === "string" ? statusRaw.toLowerCase() : "";
    const terminal = status === "completed" || status === "failed" || status === "error";
    const rawOutput = update.rawOutput ?? update.content ?? update.output ?? update.result;
    if (!terminal && (rawOutput === void 0 || status === "in_progress")) {
      return;
    }
    if (!terminal && rawOutput === void 0) return;
    const rawId = update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
    const id = typeof rawId === "string" && rawId.trim() ? rawId : rawId !== void 0 && rawId !== null ? String(rawId) : "";
    const mappedName = id ? this.toolNames.get(id) : void 0;
    const fallbackName = typeof update.kind === "string" && update.kind || typeof update.name === "string" && update.name || typeof update.title === "string" && update.title || "tool";
    const resolvedName = mappedName || fallbackName;
    const dedupeKey = id || resolvedName;
    if (!this.markToolResultSeen(dedupeKey)) return;
    const isError = status === "failed" || status === "error";
    const explicitError = update.error !== void 0 ? contentToText(update.error) : "";
    const text = toolOutputText(rawOutput) || explicitError || (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${resolvedName}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${resolvedName}` : `Tool finished: ${resolvedName}`
    );
    this.sink.markGenerationStart?.();
  }
  notifyBufferTruncation() {
    if (this.bufferTruncationNotified) return;
    this.bufferTruncationNotified = true;
    const detail = "ACP output exceeded buffer limits; further text was truncated.";
    this.sink.addEvent("status", "ACP output truncated", detail);
    this.sink.updateActivity(detail);
  }
  setToolName(id, name) {
    if (!this.toolNames.has(id) && this.toolNames.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.toolNames.keys().next().value;
      if (oldest !== void 0) this.toolNames.delete(oldest);
    }
    this.toolNames.set(id, name);
  }
  markToolResultSeen(key) {
    if (this.seenToolResults.has(key)) return false;
    if (this.seenToolResults.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.seenToolResults.values().next().value;
      if (oldest !== void 0) this.seenToolResults.delete(oldest);
    }
    this.seenToolResults.add(key);
    return true;
  }
  flushThought() {
    const text = this.thoughtBuffer.trim();
    this.thoughtBuffer = "";
    if (!text) return;
    this.sink.addEvent("thinking", "Thinking", text);
    this.sink.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }
  flushMessage() {
    const text = this.streamText.trim();
    this.streamText = "";
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "ACP error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
  fail(detail) {
    const normalized = detail.trim() || "ACP agent error.";
    this.setError(normalized);
    this.finish();
  }
  finish(stopReason) {
    if (this.done) return;
    this.done = true;
    this.flushThought();
    this.flushMessage();
    const text = this.fullText.trim();
    if (text) this.finalMessage = text;
    const result = {
      finalMessage: this.finalMessage,
      error: this.error,
      usage: this.usage
    };
    if (typeof stopReason === "string") result.stopReason = stopReason;
    this.onDone(result);
  }
};

// mcp-server/src/backends/custom.ts
import path7 from "node:path";
var TOKEN_REGEX = /\{\{\s*(prompt|model|effort|workdir|session_id|sandbox)\s*\}\}/g;
var PLACEHOLDER_ONLY_REGEX = /^\s*(?:\{\{\s*(?:prompt|model|effort|workdir|session_id|sandbox)\s*\}\}\s*)+$/;
var MAX_FALLBACK_TEXT_BYTES = 256 * 1024;
function findCustomCommand(harness, env = process.env) {
  const command = harness.command?.trim();
  if (!command) {
    throw new Error(
      `Harness '${harness.id}' (custom) requires a 'command' override in config.json.`
    );
  }
  const resolved = resolveExecutableOrThrow(
    command,
    command,
    env,
    harness.displayName || harness.id
  ).command;
  if (resolved.length === 1) {
    assertWindowsCommandSafe(resolved[0], env);
  }
  return resolved;
}
function substituteCustomArgs(template, values) {
  const tokenValues = {
    prompt: values.prompt ?? "",
    model: values.model ?? "",
    effort: values.effort ?? "",
    workdir: values.workdir ?? "",
    session_id: values.session_id ?? "",
    sandbox: values.sandbox ?? ""
  };
  const result = [];
  for (const raw of template) {
    const text = String(raw);
    const hasTokens = new RegExp(TOKEN_REGEX.source).test(text);
    if (!hasTokens) {
      result.push(text);
      continue;
    }
    let missing = false;
    const replaced = text.replace(
      new RegExp(TOKEN_REGEX.source, "g"),
      (_match, rawName) => {
        const value = tokenValues[rawName] ?? "";
        if (!value) {
          missing = true;
          return "";
        }
        return value;
      }
    );
    if (missing) {
      if (PLACEHOLDER_ONLY_REGEX.test(text)) {
        const last = result.length > 0 ? result[result.length - 1] : void 0;
        if (last !== void 0 && /^--?[A-Za-z0-9]/.test(last) && !last.includes("=")) {
          result.pop();
        }
        continue;
      }
      if (/^--?[A-Za-z0-9][^=]*=/.test(text) && replaced.trim().endsWith("=")) {
        continue;
      }
      if (!replaced.trim()) continue;
      result.push(replaced);
      continue;
    }
    result.push(replaced);
  }
  return result;
}
function buildCustomArgs(harness, values, options = {}) {
  const resume = options.resume === true;
  const template = (resume ? harness.resumeArgsTemplate : void 0) ?? harness.argsTemplate ?? (harness.promptMode === "arg" ? ["{{prompt}}"] : []);
  const hasPromptToken = template.some(
    (entry) => /\{\{\s*prompt\s*\}\}/.test(entry)
  );
  const args = substituteCustomArgs(template, values);
  if (harness.extraArgs && harness.extraArgs.length > 0) {
    args.push(...harness.extraArgs);
  }
  if (harness.promptMode === "arg" && !hasPromptToken && values.prompt) {
    args.push(values.prompt);
  }
  return args;
}
var TextStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  lines = [];
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    this.lines.push(line);
    const preview = line.trim().slice(0, 120);
    if (preview) {
      this.sink.markFirstToken?.();
      this.sink.updateActivity(preview);
    }
  }
  finalize() {
    const text = this.lines.join("\n").trim();
    if (!text) return;
    this.finalMessage = text;
    this.sink.addEvent("message", "Output", text);
    this.sink.markGenerationEnd?.();
  }
};
var CustomStreamParser = class {
  sessionId = null;
  finalMessage = "";
  hasTerminalResult = false;
  error = "";
  usage = null;
  sink;
  seenToolCalls = /* @__PURE__ */ new Set();
  seenToolResults = /* @__PURE__ */ new Set();
  toolNames = /* @__PURE__ */ new Map();
  fallbackTextLines = [];
  fallbackTextBytes = 0;
  streamText = "";
  lastEmittedMessage = "";
  constructor(sink) {
    this.sink = sink;
  }
  feedLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        this.appendFallbackLine(line);
        return;
      }
      event = parsed;
    } catch {
      this.appendFallbackLine(line);
      return;
    }
    this.feedEvent(event);
  }
  feedEvent(rawEvent) {
    let event = rawEvent;
    if (Boolean(event.data) && typeof event.data === "object" && !Array.isArray(event.data)) {
      event = { ...event.data, ...event };
    }
    const kindRaw = event.type ?? event.kind ?? event.event ?? event.event_type;
    const kind = typeof kindRaw === "string" ? kindRaw.toLowerCase() : "";
    const session = this.extractSessionId(event, kind);
    if (session && session !== this.sessionId) {
      this.sessionId = session;
      this.sink.setSessionId(session);
      this.sink.updateActivity(`Session ${session}`);
    }
    if (event.usage !== void 0 || event.tokens !== void 0 || event.stats !== void 0) {
      this.ingestUsage(event.usage ?? event.tokens ?? event.stats ?? event);
    }
    if (kind.includes("error")) {
      const detail = extractErrorDetail(event.error ?? event.message ?? event.text ?? event) || "Custom harness error.";
      this.setError(detail);
      return;
    }
    const message = event.message;
    if (message && typeof message === "object" && !Array.isArray(message) && Array.isArray(message.content)) {
      const messageRecord = message;
      if (messageRecord.usage !== void 0) {
        this.ingestUsage(messageRecord.usage);
      }
      const role = typeof messageRecord.role === "string" && messageRecord.role.trim() ? messageRecord.role.trim().toLowerCase() : this.eventRole(event);
      this.handleMessageContent(
        messageRecord.content,
        event.delta === true,
        !this.isIgnoredRole(role)
      );
      return;
    }
    if (kind.includes("tool_result") || kind.includes("tool-result") || kind.includes("function_response")) {
      this.handleToolResult(event);
      return;
    }
    if (kind.includes("tool") || kind.includes("function_call") || kind.includes("function_call")) {
      this.handleToolCall(event);
      return;
    }
    if (kind.includes("think") || kind.includes("reason")) {
      const text = this.extractText(event);
      if (text.trim()) {
        this.sink.markFirstToken?.();
        this.sink.addEvent("thinking", "Thinking", text.trim());
        this.sink.updateActivity(`Thinking: ${text.trim().slice(0, 120)}`);
      }
      return;
    }
    const hasText = typeof event.text === "string" || typeof event.content === "string" || Array.isArray(event.content) || typeof event.message === "string" || typeof event.delta === "string";
    if (kind.includes("result") || kind.includes("final") || kind.includes("complete") || kind.includes("done")) {
      this.sink.markGenerationEnd?.();
      const explicitError = event.error;
      const hasExplicitError = explicitError !== void 0 && explicitError !== null && explicitError !== false && !(typeof explicitError === "string" && !explicitError.trim());
      if (hasExplicitError) {
        this.hasTerminalResult = false;
        const detail = extractErrorDetail(explicitError) || extractErrorDetail(event.message ?? event.text ?? event) || "Custom harness error.";
        this.setError(detail);
        return;
      }
      const text = this.extractText(event);
      if (text) {
        const combined = this.streamText ? `${this.streamText}${text}` : text;
        this.streamText = "";
        this.finalMessage = combined.trim();
        this.emitMessage(this.finalMessage);
      } else if (this.streamText.trim()) {
        this.finalMessage = this.streamText.trim();
        this.streamText = "";
        this.emitMessage(this.finalMessage);
      }
      this.hasTerminalResult = true;
      return;
    }
    if (kind.includes("message") || kind.includes("assistant") || kind.includes("text") || kind.includes("delta") || kind.includes("output") || hasText) {
      const text = this.extractText(event);
      if (!text) return;
      if (event.delta === true) {
        this.streamText += text;
        this.sink.updateActivity(`Writing: ${this.streamText.trim().slice(0, 120)}`);
        return;
      }
      const combined = this.streamText ? `${this.streamText}${text}` : text;
      this.streamText = "";
      this.finalMessage = combined.trim();
      this.emitMessage(this.finalMessage);
      return;
    }
    if (event.error !== void 0) {
      this.setError(
        extractErrorDetail(event.error) || "Custom harness error."
      );
      return;
    }
    this.sink.updateActivity(kind ? `Event: ${kind}` : "Custom harness event");
  }
  finalize() {
    if (this.streamText.trim()) {
      const text = this.streamText.trim();
      this.streamText = "";
      this.finalMessage = text;
      this.emitMessage(text);
      this.sink.markGenerationEnd?.();
    }
    if (!this.finalMessage && !this.error && this.fallbackTextLines.length > 0) {
      const fallback = this.fallbackTextLines.join("\n").trim();
      if (fallback) {
        this.finalMessage = fallback;
        this.emitMessage(fallback);
        this.sink.markGenerationEnd?.();
      }
    }
  }
  appendFallbackLine(line) {
    if (!line.trim()) return;
    let remaining = MAX_FALLBACK_TEXT_BYTES - this.fallbackTextBytes;
    if (remaining <= 0) return;
    if (this.fallbackTextLines.length > 0) {
      remaining -= 1;
      if (remaining <= 0) return;
      this.fallbackTextBytes += 1;
    }
    let text = line;
    if (Buffer.byteLength(text, "utf8") > remaining) {
      text = text.slice(0, remaining);
      while (text.length > 0 && Buffer.byteLength(text, "utf8") > remaining) {
        text = text.slice(0, -1);
      }
    }
    if (!text) return;
    this.fallbackTextLines.push(text);
    this.fallbackTextBytes += Buffer.byteLength(text, "utf8");
  }
  handleMessageContent(content, delta, allowAssistant = true) {
    let pendingText = "";
    const flushText = () => {
      if (!pendingText) return;
      const text = pendingText;
      pendingText = "";
      this.emitAssistantText(text, delta);
    };
    for (const partRaw of content) {
      if (typeof partRaw === "string") {
        if (allowAssistant) pendingText += partRaw;
        continue;
      }
      if (!partRaw || typeof partRaw !== "object" || Array.isArray(partRaw)) {
        continue;
      }
      const part = partRaw;
      const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
      if (type === "thinking" || type === "reasoning") {
        if (!allowAssistant) continue;
        flushText();
        const text2 = contentToText(
          part.thinking ?? part.text ?? part.content ?? ""
        );
        if (text2.trim()) {
          this.sink.markFirstToken?.();
          this.sink.addEvent("thinking", "Thinking", text2.trim());
          this.sink.updateActivity(`Thinking: ${text2.trim().slice(0, 120)}`);
        }
        continue;
      }
      if (type === "tool_use" || type === "tool_call") {
        if (!allowAssistant) continue;
        flushText();
        this.handleToolCall({
          id: part.id,
          name: part.name,
          args: part.input ?? part.arguments ?? part.args
        });
        continue;
      }
      if (type === "tool_result") {
        flushText();
        this.handleToolResult({
          tool_call_id: part.tool_use_id ?? part.tool_call_id ?? part.id,
          content: part.content ?? part.output ?? part.result,
          is_error: part.is_error ?? part.isError,
          error: part.error
        });
        continue;
      }
      const text = typeof part.text === "string" ? part.text : typeof part.content === "string" ? part.content : "";
      if (text && allowAssistant) pendingText += text;
    }
    flushText();
  }
  emitAssistantText(text, delta) {
    if (!text) return;
    this.sink.markFirstToken?.();
    if (delta) {
      this.streamText += text;
      this.sink.updateActivity(
        `Writing: ${this.streamText.trim().slice(0, 120)}`
      );
      return;
    }
    const combined = this.streamText ? `${this.streamText}${text}` : text;
    this.streamText = "";
    this.finalMessage = combined.trim();
    this.emitMessage(this.finalMessage);
  }
  extractSessionId(event, kind) {
    const direct = [
      event.session_id,
      event.sessionId,
      event.sessionID,
      event.thread_id
    ];
    for (const value of direct) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    if ((kind.includes("session") || kind.includes("init") || kind === "system" || kind.includes("thread")) && typeof event.id === "string" && event.id.trim()) {
      return event.id.trim();
    }
    return null;
  }
  eventRole(event) {
    const message = event.message;
    if (message && typeof message === "object" && !Array.isArray(message)) {
      const role = message.role;
      if (typeof role === "string" && role.trim()) {
        return role.trim().toLowerCase();
      }
    }
    if (typeof event.role === "string" && event.role.trim()) {
      return event.role.trim().toLowerCase();
    }
    return "";
  }
  isIgnoredRole(role) {
    return role === "user" || role === "system";
  }
  extractText(event) {
    if (this.isIgnoredRole(this.eventRole(event))) return "";
    const delta = event.delta;
    if (typeof delta === "string" && delta) return delta;
    const raw = event.text ?? event.content ?? event.message ?? event.output ?? event.result;
    if (typeof raw === "string") return raw;
    if (raw !== void 0) return contentToText(raw);
    return "";
  }
  handleToolCall(event) {
    const name = typeof event.tool === "string" && event.tool || typeof event.name === "string" && event.name || typeof event.tool_name === "string" && event.tool_name || "tool";
    const id = typeof event.id === "string" && event.id || typeof event.call_id === "string" && event.call_id || typeof event.callID === "string" && event.callID || `${name}:${JSON.stringify(event.args ?? event.input ?? event.arguments ?? {})}`;
    if (this.seenToolCalls.has(id)) return;
    this.seenToolCalls.add(id);
    this.toolNames.set(id, name);
    const args = event.args ?? event.input ?? event.arguments ?? event.parameters ?? {};
    this.sink.markGenerationEnd?.();
    this.sink.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args)
    );
    this.sink.updateActivity(`Calling tool: ${name}`);
  }
  handleToolResult(event) {
    const explicitName = typeof event.tool === "string" && event.tool || typeof event.name === "string" && event.name || typeof event.tool_name === "string" && event.tool_name || "";
    const id = typeof event.tool_call_id === "string" && event.tool_call_id || typeof event.call_id === "string" && event.call_id || typeof event.id === "string" && event.id || `${explicitName || "tool"}:${JSON.stringify(event.output ?? event.result ?? event.content ?? "")}`;
    const name = explicitName || this.toolNames.get(id) || "tool";
    if (this.seenToolResults.has(id)) return;
    this.seenToolResults.add(id);
    const isError = event.is_error === true || event.isError === true || event.status === "error" || event.status === "failed";
    const raw = event.output ?? event.result ?? event.content ?? event.error;
    const text = contentToText(raw ?? "") || (isError ? "Tool returned an error." : "Tool completed.");
    this.sink.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    this.sink.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    this.sink.markGenerationStart?.();
  }
  emitMessage(text) {
    if (!text || text === this.lastEmittedMessage) return;
    this.lastEmittedMessage = text;
    this.sink.addEvent("message", "Assistant message", text);
    this.sink.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  ingestUsage(raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    this.usage = mergeUsage(this.usage, normalized);
    if (this.usage) this.sink.setUsage?.(this.usage);
  }
  setError(detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === this.error) return;
    this.error = normalized;
    this.sink.addEvent("error", "Custom harness error", normalized);
    this.sink.updateActivity(`Error: ${normalized}`);
  }
};
function resolveCustomTemplateValues(options) {
  return {
    prompt: options.prompt,
    model: options.model,
    effort: options.effort,
    workdir: path7.resolve(options.workdir),
    session_id: options.sessionId,
    sandbox: options.sandbox
  };
}

// mcp-server/src/bidirectional/capabilities.ts
import fs7 from "node:fs";
import path8 from "node:path";
import { spawnSync as spawnSync3 } from "node:child_process";
var JS_FILE_RE = /\.(?:js|mjs|cjs)$/i;
var WRAPPER_RE = /\.(?:cmd|bat|sh)$/i;
var MAX_JS_BYTES = 512 * 1024;
var MAX_WRAPPER_BYTES = 16 * 1024;
var HELP_TIMEOUT_MS = 2500;
var capabilityCache = /* @__PURE__ */ new Map();
var unsupportedSet = /* @__PURE__ */ new Set();
function isFileSafe(filePath) {
  try {
    return fs7.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
function unsupportedKey(backend, target) {
  return `${backend}::${target}`;
}
function isMarkedUnsupported(backend, candidates) {
  if (unsupportedSet.has(unsupportedKey(backend, "*"))) return true;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (unsupportedSet.has(unsupportedKey(backend, candidate))) return true;
    const resolved = path8.resolve(candidate);
    if (unsupportedSet.has(unsupportedKey(backend, resolved))) return true;
  }
  return false;
}
function markBidirectionalUnsupported(backend, resolvedPath) {
  const target = resolvedPath && resolvedPath.trim() ? resolvedPath : "*";
  unsupportedSet.add(unsupportedKey(backend, target));
  if (target !== "*") {
    try {
      unsupportedSet.add(unsupportedKey(backend, path8.resolve(target)));
    } catch {
    }
  }
}
function readPrefixBytes(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs7.openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs7.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs7.closeSync(fd);
      } catch {
      }
    }
  }
}
function findCommandJsTarget(command, resolvedPath) {
  for (let index = command.length - 1; index >= 0; index -= 1) {
    const entry = command[index];
    if (!entry || !JS_FILE_RE.test(entry)) continue;
    if (isFileSafe(entry)) return entry;
  }
  if (resolvedPath && JS_FILE_RE.test(resolvedPath) && isFileSafe(resolvedPath)) {
    return resolvedPath;
  }
  return null;
}
function resolveWrapperJsTarget(wrapperPath) {
  if (!isFileSafe(wrapperPath)) return null;
  const prefix = readPrefixBytes(wrapperPath, MAX_WRAPPER_BYTES);
  if (!prefix) return null;
  const text = prefix.toString("utf8");
  const dir = path8.dirname(wrapperPath);
  const candidates = [];
  const pushCandidate = (raw) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    let expanded = trimmed.replace(/^%dp0%[\\/]?/i, "").replace(/^%~dp0[\\/]?/i, "");
    expanded = expanded.replace(/^["']|["']$/g, "");
    if (!expanded || expanded.includes("%")) return;
    expanded = expanded.replace(/[\\/]/g, path8.sep);
    if (path8.isAbsolute(expanded)) {
      candidates.push(expanded);
    } else {
      candidates.push(path8.resolve(dir, expanded));
    }
  };
  const patterns = [
    { regex: /%dp0%[\\/]([^"\r\n]+?\.(?:c|m)?js)\b/gi, group: 1 },
    { regex: /%~dp0[\\/]?([^"\r\n]+?\.(?:c|m)?js)\b/gi, group: 1 },
    { regex: /"([^"\r\n]+?\.(?:c|m)?js)"/gi, group: 1 },
    { regex: /'([^'\r\n]+?\.(?:c|m)?js)'/gi, group: 1 },
    { regex: /(?:^|[\s=])([^\s"'`]+?\.(?:c|m)?js)\b/gim, group: 1 }
  ];
  for (const { regex, group } of patterns) {
    for (const match of text.matchAll(regex)) {
      const raw = match[group];
      if (raw) pushCandidate(raw);
    }
  }
  for (const candidate of candidates) {
    if (isFileSafe(candidate)) return candidate;
  }
  return null;
}
function detectFromText(backend, text, filePath) {
  const siblingRpcEntry = isFileSafe(
    path8.join(path8.dirname(filePath), "rpc-entry.js")
  );
  switch (backend) {
    case "pi": {
      const hasRpcLiteral = text.includes('"rpc"') || text.includes("'rpc'") || text.includes("`rpc`");
      const hasRpcTarget = text.includes("get_state") || text.includes("--mode");
      if (siblingRpcEntry || text.includes("runRpcMode") || hasRpcLiteral && hasRpcTarget) {
        return { protocol: "pi-rpc", modeArgs: ["--mode", "rpc"] };
      }
      return null;
    }
    case "codex": {
      if (text.includes("app-server") || text.includes("thread/start")) {
        return {
          protocol: "codex-app-server",
          modeArgs: ["app-server", "--listen", "stdio://"]
        };
      }
      return null;
    }
    case "claude": {
      if (/input-format/.test(text) || text.includes("control_request")) {
        return {
          protocol: "claude-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose"
          ],
          features: {
            claudeReplayUserMessages: /replay-user-messages/.test(text),
            claudePermissionPromptsHost: /permission-prompts\b/.test(text),
            claudePermissionPromptTool: /permission-prompt-tool\b/.test(text)
          }
        };
      }
      return null;
    }
    case "qwen": {
      if (/input-format/.test(text)) {
        return {
          protocol: "qwen-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages"
          ]
        };
      }
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      return null;
    }
    case "amp": {
      if (text.includes("stream-json-input")) {
        return {
          protocol: "amp-stream-json",
          modeArgs: ["--execute", "--stream-json", "--stream-json-input"]
        };
      }
      return null;
    }
    case "droid": {
      if (text.includes("stream-jsonrpc") || text.includes("factoryApiVersion")) {
        return {
          protocol: "droid-jsonrpc",
          modeArgs: [
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc"
          ]
        };
      }
      if (text.includes("session/prompt") || /--acp\b/.test(text)) {
        return {
          protocol: "acp",
          modeArgs: ["exec", "--output-format", "acp"]
        };
      }
      return null;
    }
    case "gemini": {
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      if (/--experimental-acp\b/.test(text)) {
        return { protocol: "acp", modeArgs: ["--experimental-acp"] };
      }
      return null;
    }
    case "copilot": {
      if (/--acp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["--acp", "--stdio"] };
      }
      return null;
    }
    case "opencode":
    case "cursor":
    case "kimi":
    case "goose": {
      if (/\bacp\b/.test(text) || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "dsh": {
      if (text.includes("dsh-acp") || text.includes("session/prompt")) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    default:
      return null;
  }
}
function inspectJsFile(backend, filePath) {
  let stat;
  try {
    stat = fs7.statSync(filePath);
  } catch {
    return { handled: false, capability: null };
  }
  const cacheKey = `${backend}::js::${filePath}::${stat.mtimeMs}::${stat.size}`;
  if (capabilityCache.has(cacheKey)) {
    return { handled: true, capability: capabilityCache.get(cacheKey) ?? null };
  }
  const prefix = readPrefixBytes(filePath, Math.min(4096, Math.max(1, stat.size)));
  if (!prefix) {
    return { handled: false, capability: null };
  }
  for (let i = 0; i < Math.min(prefix.length, 4096); i += 1) {
    if (prefix[i] === 0) {
      return { handled: false, capability: null };
    }
  }
  const contentBytes = readPrefixBytes(
    filePath,
    Math.min(MAX_JS_BYTES, Math.max(1, stat.size))
  );
  const text = contentBytes ? contentBytes.toString("utf8") : "";
  const capability = detectFromText(backend, text, filePath);
  capabilityCache.set(cacheKey, capability);
  return { handled: true, capability };
}
function matchHelpOutput(backend, output) {
  switch (backend) {
    case "pi": {
      if (/--mode\b/.test(output) && /\brpc\b/.test(output)) {
        return { protocol: "pi-rpc", modeArgs: ["--mode", "rpc"] };
      }
      return null;
    }
    case "codex": {
      if (/\bapp-server\b/.test(output)) {
        return {
          protocol: "codex-app-server",
          modeArgs: ["app-server", "--listen", "stdio://"]
        };
      }
      return null;
    }
    case "claude": {
      if (/--input-format\b/.test(output) && /stream-json/.test(output)) {
        return {
          protocol: "claude-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose"
          ],
          features: {
            claudeReplayUserMessages: /--replay-user-messages\b/.test(output),
            claudePermissionPromptsHost: /--permission-prompts\b/.test(output),
            claudePermissionPromptTool: /--permission-prompt-tool\b/.test(output)
          }
        };
      }
      return null;
    }
    case "qwen": {
      if (/--input-format\b/.test(output) && /stream-json/.test(output)) {
        return {
          protocol: "qwen-stream-json",
          modeArgs: [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--include-partial-messages"
          ]
        };
      }
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      return null;
    }
    case "amp": {
      if (/--stream-json-input\b/.test(output)) {
        return {
          protocol: "amp-stream-json",
          modeArgs: ["--execute", "--stream-json", "--stream-json-input"]
        };
      }
      return null;
    }
    case "gemini": {
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp"] };
      }
      if (/--experimental-acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--experimental-acp"] };
      }
      return null;
    }
    case "copilot": {
      if (/--acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["--acp", "--stdio"] };
      }
      return null;
    }
    case "opencode":
    case "cursor":
    case "kimi":
    case "goose": {
      if (/\bacp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "dsh": {
      if (/\bdsh-acp\b/.test(output)) {
        return { protocol: "acp", modeArgs: ["acp"] };
      }
      return null;
    }
    case "droid": {
      if (/stream-jsonrpc/.test(output)) {
        return {
          protocol: "droid-jsonrpc",
          modeArgs: [
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc"
          ]
        };
      }
      if (/\bacp\b/.test(output)) {
        return {
          protocol: "acp",
          modeArgs: ["exec", "--output-format", "acp"]
        };
      }
      return null;
    }
    default:
      return null;
  }
}
function probeCompiledBinary(options, targetPath) {
  const command = options.command;
  if (!command || command.length === 0 || !command[0]) return null;
  let stat = null;
  try {
    stat = fs7.statSync(targetPath);
  } catch {
    stat = null;
  }
  const statKey = stat ? `${stat.mtimeMs}::${stat.size}` : "missing";
  const cacheKey = `${options.backend}::${targetPath}::${statKey}`;
  if (capabilityCache.has(cacheKey)) {
    return capabilityCache.get(cacheKey) ?? null;
  }
  const env = options.env ?? process.env;
  const runHelp = (args) => {
    try {
      const result = spawnSync3(command[0], args, {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: HELP_TIMEOUT_MS,
        windowsHide: true,
        env
      });
      const stdout = typeof result.stdout === "string" ? result.stdout : "";
      const stderr = typeof result.stderr === "string" ? result.stderr : "";
      return `${stdout}
${stderr}`;
    } catch {
      return "";
    }
  };
  let output = runHelp([...command.slice(1), "--help"]);
  if (options.backend === "droid" && /(?:^|\W)exec(?:\W|$)/.test(output) && !output.includes("stream-jsonrpc")) {
    const second = runHelp([...command.slice(1), "exec", "--help"]);
    output = `${output}
${second}`;
  }
  const capability = matchHelpOutput(options.backend, output);
  capabilityCache.set(cacheKey, capability);
  return capability;
}
function probeBidirectionalCapability(options) {
  if (options.transportPreference === "oneshot") return null;
  if (options.backend === "acp") {
    return { protocol: "acp", modeArgs: [] };
  }
  if (options.backend === "custom") return null;
  const command = options.command ?? [];
  const resolvedPath = options.resolvedPath;
  if (isMarkedUnsupported(options.backend, [
    resolvedPath,
    command[0]
  ])) {
    return null;
  }
  const directJs = findCommandJsTarget(command, resolvedPath);
  if (directJs) {
    if (isMarkedUnsupported(options.backend, [directJs, resolvedPath])) {
      return null;
    }
    const inspected = inspectJsFile(options.backend, directJs);
    if (inspected.handled) {
      return inspected.capability;
    }
  }
  const first = command[0];
  if (first && WRAPPER_RE.test(first) && isFileSafe(first)) {
    const wrapperJs = resolveWrapperJsTarget(first);
    if (wrapperJs) {
      if (isMarkedUnsupported(options.backend, [wrapperJs, resolvedPath])) {
        return null;
      }
      const inspected = inspectJsFile(options.backend, wrapperJs);
      if (inspected.handled) {
        return inspected.capability;
      }
    }
  }
  if (first) {
    const base = path8.basename(first).replace(/\.exe$/i, "").toLowerCase();
    if (base === "node") {
      const hasExistingJs = command.slice(1).some((entry) => JS_FILE_RE.test(entry) && isFileSafe(entry));
      if (!hasExistingJs) return null;
    }
  }
  const targetPath = resolvedPath || first || "";
  if (!targetPath) return null;
  if (isMarkedUnsupported(options.backend, [targetPath, first, resolvedPath])) {
    return null;
  }
  return probeCompiledBinary(options, targetPath);
}

// mcp-server/src/bidirectional/line-channel.ts
import fs8 from "node:fs";
import path9 from "node:path";
import { StringDecoder } from "node:string_decoder";
var MAX_LINE_BYTES = 4 * 1024 * 1024;
function isPlainObject2(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function asRecord8(value) {
  return isPlainObject2(value) ? value : {};
}
function firstString8(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function realpathOrResolve2(target) {
  const resolved = path9.resolve(target);
  try {
    return fs8.realpathSync(resolved);
  } catch {
    return resolved;
  }
}
function resolveRealTarget2(candidate, cwd) {
  const absolute = path9.resolve(cwd, candidate);
  const suffix = [];
  let current = absolute;
  for (; ; ) {
    try {
      const real = fs8.realpathSync(current);
      return suffix.length > 0 ? path9.join(real, ...suffix.reverse()) : real;
    } catch {
      const parent = path9.dirname(current);
      if (parent === current) return null;
      suffix.push(path9.basename(current));
      current = parent;
    }
  }
}
function isPathInsideRealCwd2(realCwd, resolvedTarget) {
  const from = process.platform === "win32" ? realCwd.toLowerCase() : realCwd;
  const to = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const relative = path9.relative(from, to);
  if (!relative) return true;
  if (path9.isAbsolute(relative)) return false;
  if (relative === "..") return false;
  if (relative.startsWith(`..${path9.sep}`)) return false;
  if (relative.startsWith("../") || relative.startsWith("..\\")) {
    return false;
  }
  return true;
}
function isPathInsideCwd(cwd, candidate) {
  if (!candidate) return false;
  const realCwd = realpathOrResolve2(cwd);
  const resolved = resolveRealTarget2(candidate, cwd);
  if (!resolved) return false;
  return isPathInsideRealCwd2(realCwd, resolved);
}
var LfLineReader = class {
  stream;
  onLine;
  maxLineBytes;
  decoder = new StringDecoder("utf8");
  buffer = "";
  overflowing = false;
  disposed = false;
  constructor(stream, onLine, options) {
    this.stream = stream;
    this.onLine = onLine;
    this.maxLineBytes = Math.max(1024, options?.maxLineBytes ?? MAX_LINE_BYTES);
    this.stream.on("data", this.handleData);
    this.stream.on("end", this.handleEnd);
    this.stream.on("close", this.handleEnd);
    this.stream.on("error", this.handleError);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stream.off("data", this.handleData);
    this.stream.off("end", this.handleEnd);
    this.stream.off("close", this.handleEnd);
    this.stream.off("error", this.handleError);
  }
  handleData = (chunk) => {
    if (this.disposed) return;
    let text;
    if (typeof chunk === "string") {
      text = chunk;
    } else {
      text = this.decoder.write(chunk);
    }
    this.ingest(text);
  };
  handleEnd = () => {
    if (this.disposed) return;
    const tail = this.decoder.end();
    if (tail) this.ingest(tail);
    if (this.buffer.length > 0 && !this.overflowing) {
      const line = this.buffer;
      this.buffer = "";
      this.emitLine(line);
    }
    this.buffer = "";
    this.overflowing = false;
  };
  handleError = () => {
  };
  ingest(text) {
    if (!text) return;
    let start = 0;
    for (; ; ) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) {
        this.appendRemainder(text.slice(start));
        return;
      }
      const part = text.slice(start, nl);
      if (this.overflowing) {
        this.overflowing = false;
        this.buffer = "";
        start = nl + 1;
        continue;
      }
      const joined = this.buffer + part;
      this.buffer = "";
      if (this.byteLength(joined) > this.maxLineBytes) {
        start = nl + 1;
        continue;
      }
      this.emitLine(joined);
      start = nl + 1;
    }
  }
  appendRemainder(text) {
    if (!text) return;
    if (this.overflowing) return;
    if (this.byteLength(this.buffer) + this.byteLength(text) > this.maxLineBytes) {
      this.buffer = "";
      this.overflowing = true;
      return;
    }
    this.buffer += text;
  }
  byteLength(text) {
    if (text.length <= this.maxLineBytes) {
      if (text.length < 1024) return text.length;
      return Buffer.byteLength(text, "utf8");
    }
    return Buffer.byteLength(text, "utf8");
  }
  emitLine(raw) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) return;
    try {
      this.onLine(line);
    } catch {
    }
  }
  end() {
    this.handleEnd();
    this.dispose();
  }
};
var StdioChild = class {
  child;
  protocol;
  stderrText = "";
  spawnError = null;
  exited = false;
  processExited = false;
  exitCode = null;
  exitSignal = null;
  onLine = null;
  onExit = null;
  reader;
  exitWaiters = /* @__PURE__ */ new Set();
  closePromise = null;
  constructor(command, options) {
    if (!command || command.length === 0 || !command[0]) {
      throw new Error("Cannot spawn a bidirectional session with an empty command.");
    }
    this.protocol = options.protocol;
    this.child = spawnProcess(command, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    this.child.stdin?.on("error", () => {
    });
    this.child.stdout?.on("error", () => {
    });
    this.child.stderr?.on("error", () => {
    });
    const stdout = this.child.stdout;
    if (stdout) {
      this.reader = new LfLineReader(stdout, (line) => {
        this.onLine?.(line);
      });
    } else {
      this.reader = new LfLineReader(
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        { on() {
        }, off() {
        } },
        () => {
        }
      );
    }
    this.child.stderr?.on("data", (chunk) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrText = (this.stderrText + text).slice(-65536);
    });
    this.child.on("error", (error) => {
      this.spawnError = error instanceof Error ? error : new Error(String(error));
      if (!this.child.pid) this.finalize();
    });
    this.child.on("exit", (code, signal) => {
      this.processExited = true;
      this.exitCode = code ?? null;
      this.exitSignal = signal ?? null;
      this.notifyExitWaiters();
    });
    this.child.on("close", (code, signal) => {
      this.processExited = true;
      if (this.exitCode === null && code !== null && code !== void 0) {
        this.exitCode = code;
      }
      if (this.exitSignal === null && signal) {
        this.exitSignal = signal;
      }
      this.finalize();
    });
  }
  notifyExitWaiters() {
    for (const waiter of [...this.exitWaiters]) {
      this.exitWaiters.delete(waiter);
      try {
        waiter();
      } catch {
      }
    }
  }
  finalize() {
    if (this.exited) return;
    this.exited = true;
    if (this.exitCode === null && typeof this.child.exitCode === "number") {
      this.exitCode = this.child.exitCode;
    }
    if (this.exitSignal === null && this.child.signalCode) {
      this.exitSignal = this.child.signalCode;
    }
    try {
      this.reader.end();
    } catch {
    }
    try {
      this.child.stdin?.destroy();
      this.child.stdout?.destroy();
      this.child.stderr?.destroy();
    } catch {
    }
    this.notifyExitWaiters();
    try {
      this.onExit?.(this.exitCode, this.exitSignal);
    } catch {
    }
  }
  isAlive() {
    return !this.exited && !this.spawnError && this.child.exitCode === null && this.child.signalCode === null;
  }
  writeLine(text) {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
    try {
      stdin.write(text.endsWith("\n") ? text : `${text}
`);
      return true;
    } catch {
      return false;
    }
  }
  writeJson(value) {
    return this.writeLine(JSON.stringify(value));
  }
  endStdin() {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
    }
  }
  waitForExit(timeoutMs) {
    if (this.exited || this.processExited || this.child.exitCode !== null || this.child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        this.exitWaiters.delete(onExit);
        this.child.off("exit", onExit);
        this.child.off("close", onExit);
        this.child.off("error", onExit);
        resolve(value);
      };
      const onExit = () => finish(true);
      timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      this.exitWaiters.add(onExit);
      this.child.once("exit", onExit);
      this.child.once("close", onExit);
      this.child.once("error", onExit);
    });
  }
  async close(timeoutMs = 2500) {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      this.endStdin();
      let terminatedDirect = false;
      if (!this.exited && this.child.exitCode === null && this.child.signalCode === null) {
        terminatedDirect = true;
        terminateChild(this.child);
        await waitForChildExit(this.child, timeoutMs);
      }
      if (!terminatedDirect || process.platform !== "win32" || this.child.exitCode === null && this.child.signalCode === null) {
        try {
          terminateProcessGroup(this.child.pid);
        } catch {
        }
      }
      this.finalize();
    })();
    return this.closePromise;
  }
};
function trackTurnActivity(job) {
  let activity = false;
  const sink = {
    get job_id() {
      return job.job_id;
    },
    get status() {
      return job.status;
    },
    set status(value) {
      job.status = value;
    },
    get cancelled() {
      return job.cancelled;
    },
    get cancelSignal() {
      return job.cancelSignal;
    },
    get session_id() {
      return job.session_id;
    },
    set session_id(value) {
      job.session_id = value;
    },
    get final_output() {
      return job.final_output;
    },
    set final_output(value) {
      job.final_output = value;
    },
    get error() {
      return job.error;
    },
    set error(value) {
      job.error = value;
    },
    addEvent(kind, title, text) {
      if (kind === "tool_call" || kind === "tool_result" || kind === "thinking" || kind === "message") {
        activity = true;
      }
      job.addEvent(kind, title, text);
    },
    updateActivity(text) {
      job.updateActivity(text);
    },
    setSessionId(sessionId) {
      job.setSessionId(sessionId);
    },
    setUsage(usage) {
      job.setUsage?.(usage);
    },
    markFirstToken() {
      job.markFirstToken?.();
    },
    markGenerationStart() {
      job.markGenerationStart?.();
    },
    markGenerationEnd() {
      job.markGenerationEnd?.();
    },
    setChild(child) {
      job.setChild(child);
    },
    setLiveTurnHandle(handle) {
      job.setLiveTurnHandle?.(handle);
    }
  };
  return {
    sink,
    activityEmitted: () => activity,
    reset: () => {
      activity = false;
    }
  };
}
function makeErrorTurnResult(message, options) {
  const error = message.trim() || "Bidirectional turn failed.";
  return {
    finalOutput: null,
    error,
    isError: true,
    exitCode: options?.exitCode ?? 1,
    preTurnFailure: options?.preTurnFailure === true,
    handshakeFailed: options?.handshakeFailed === true,
    turnAccepted: options?.turnAccepted === true
  };
}

// mcp-server/src/bidirectional/pi-rpc.ts
var HANDSHAKE_TIMEOUT_MS = 1e4;
var INTERRUPT_WAIT_MS = 1500;
var DIALOG_METHODS = /* @__PURE__ */ new Set(["select", "confirm", "input", "editor"]);
var PiRpcSession = class {
  protocol = "pi-rpc";
  supportsLiveSteer = true;
  stdio;
  cwd;
  sandbox = null;
  model = "";
  effort = null;
  sessionIdValue = null;
  initialized = false;
  handshakeDone = false;
  closed = false;
  nextReq = 1;
  pending = /* @__PURE__ */ new Map();
  activeTurn = null;
  constructor(options) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "pi-rpc"
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }
  get child() {
    return this.stdio.child;
  }
  get sessionId() {
    return this.sessionIdValue;
  }
  isAlive() {
    return !this.closed && this.stdio.isAlive();
  }
  canReuseFor(prep) {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if (prep.resumeSessionId && this.sessionIdValue && prep.resumeSessionId !== this.sessionIdValue) {
      return false;
    }
    return true;
  }
  deadMessage() {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2e3);
    const code = this.stdio.exitCode;
    const signal = this.stdio.exitSignal;
    if (this.stdio.exited) {
      return `Pi RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Pi RPC process is not available.";
  }
  allocateId() {
    return `req_${this.nextReq++}`;
  }
  sendRaw(command) {
    const id = this.allocateId();
    return this.stdio.writeJson({ id, ...command });
  }
  sendRequest(type, payload, timeoutMs) {
    const id = this.allocateId();
    return new Promise((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      const entry = { resolve, reject };
      if (timeoutMs !== void 0 && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new Error(`Pi RPC '${type}' request timed out.`));
          }
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      const ok = this.stdio.writeJson({ id, type, ...payload ?? {} });
      if (!ok) {
        this.clearPending(id);
        reject(new Error(`Failed to write Pi RPC '${type}' request.`));
      }
    });
  }
  clearPending(id) {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer !== void 0) clearTimeout(entry.timer);
    this.pending.delete(id);
  }
  handleResponse(msg) {
    const rawId = msg.id;
    if (rawId === void 0 || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer !== void 0) clearTimeout(entry.timer);
    this.pending.delete(id);
    entry.resolve(msg);
  }
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject2(parsed)) return;
    const msg = parsed;
    if (msg.type === "response") {
      this.handleResponse(msg);
      return;
    }
    if (msg.type === "extension_ui_request") {
      const method = typeof msg.method === "string" ? msg.method : "";
      if (DIALOG_METHODS.has(method)) {
        this.stdio.writeJson({
          type: "extension_ui_response",
          id: msg.id,
          cancelled: true
        });
      }
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    try {
      turn.parser.feedLine(line);
    } catch {
    }
    if (msg.type === "agent_settled") {
      this.finishFromSettled(turn);
    }
  }
  finishFromSettled(turn) {
    if (turn.settled) return;
    try {
      turn.parser.finalize();
    } catch {
    }
    const text = turn.parser.finalMessage.trim();
    const error = turn.parser.error.trim();
    this.finishTurn(turn, {
      finalOutput: text || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.parser.usage
    });
  }
  finishTurn(turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
      }
    }
    turn.settleWaiters.clear();
  }
  handleExit(code, signal) {
    const detail = this.stdio.spawnError?.message || this.stdio.stderrText.trim().slice(-2e3) || `Pi RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== void 0) clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1
        })
      );
    }
  }
  async ensureHandshake(job) {
    if (this.handshakeDone) {
      if (this.sessionIdValue) job.setSessionId(this.sessionIdValue);
      return;
    }
    if (!this.isAlive()) throw new Error(this.deadMessage());
    let response;
    try {
      response = await this.sendRequest(
        "get_state",
        void 0,
        HANDSHAKE_TIMEOUT_MS
      );
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (response.success !== true) {
      const detail = typeof response.error === "string" && response.error.trim() ? response.error.trim() : "Pi RPC get_state failed.";
      throw new Error(detail);
    }
    const data = asRecord8(response.data);
    const sessionId = firstString8(
      data.sessionId,
      data.session_id,
      data.id
    );
    if (sessionId) {
      this.sessionIdValue = sessionId;
      job.setSessionId(sessionId);
    }
    this.handshakeDone = true;
  }
  splitModel(model) {
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) {
      return {
        provider: model.slice(0, slash),
        modelId: model.slice(slash + 1)
      };
    }
    return { provider: "", modelId: model };
  }
  async syncWarmTurnSettings(prep) {
    if (prep.model && prep.model.toLowerCase() !== "default" && prep.model !== this.model) {
      const { provider, modelId } = this.splitModel(prep.model);
      const response = await this.sendRequest("set_model", {
        provider,
        modelId
      });
      if (response.success !== true) {
        return typeof response.error === "string" && response.error.trim() || `Pi RPC set_model failed for '${prep.model}'.`;
      }
      this.model = prep.model;
    }
    const nextEffort = prep.reasoning_effort ?? null;
    if (nextEffort !== this.effort) {
      const response = await this.sendRequest("set_thinking_level", {
        level: nextEffort
      });
      if (response.success !== true) {
        return typeof response.error === "string" && response.error.trim() || `Pi RPC set_thinking_level failed for '${nextEffort ?? "null"}'.`;
      }
      this.effort = nextEffort;
    }
    return null;
  }
  async runTurn(job, prep) {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.handshakeDone
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    if (!this.initialized) {
      this.initialized = true;
      this.cwd = prep.cwd;
      this.sandbox = prep.sandbox;
      this.model = prep.model;
      this.effort = prep.reasoning_effort ?? null;
    }
    try {
      await this.ensureHandshake(job);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (job.cancelled || job.cancelSignal?.aborted) {
        return {
          finalOutput: null,
          error: "Cancelled.",
          isError: true,
          exitCode: 1,
          preTurnFailure: false,
          turnAccepted: false
        };
      }
      return makeErrorTurnResult(detail, {
        preTurnFailure: true,
        handshakeFailed: true
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    try {
      const syncError = await this.syncWarmTurnSettings(prep);
      if (syncError) {
        return makeErrorTurnResult(syncError);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return makeErrorTurnResult(detail);
    }
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true
      });
    }
    const tracker = trackTurnActivity(job);
    const parser = new PiStreamParser(tracker.sink);
    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    const turn = {
      parser,
      tracker,
      job,
      prep,
      accepted: false,
      handled: false,
      settled: false,
      resolve: resolveTurn,
      settleWaiters: /* @__PURE__ */ new Set()
    };
    this.activeTurn = turn;
    void this.sendRequest("prompt", { message: prep.prompt }).then(async (promptResponse) => {
      if (turn.settled) return;
      if (promptResponse.success !== true) {
        const detail = typeof promptResponse.error === "string" && promptResponse.error.trim() ? promptResponse.error.trim() : "Pi RPC prompt failed.";
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, { turnAccepted: false })
        );
        return;
      }
      const data = asRecord8(promptResponse.data);
      if (data.disposition === "handled") {
        turn.accepted = true;
        turn.handled = true;
        try {
          const last = await this.sendRequest("get_last_assistant_text");
          if (turn.settled) return;
          if (last.success === true) {
            const lastData = asRecord8(last.data);
            const text = firstString8(
              lastData.text,
              lastData.message,
              lastData.content
            );
            this.finishTurn(turn, {
              finalOutput: text || null,
              error: null,
              isError: false,
              exitCode: 0,
              turnAccepted: true
            });
          } else {
            const detail = typeof last.error === "string" && last.error.trim() || "Pi RPC get_last_assistant_text failed.";
            this.finishTurn(
              turn,
              makeErrorTurnResult(detail, { turnAccepted: true })
            );
          }
        } catch (error) {
          if (turn.settled) return;
          const detail = error instanceof Error ? error.message : String(error);
          this.finishTurn(
            turn,
            makeErrorTurnResult(detail, { turnAccepted: true })
          );
        }
        return;
      }
      turn.accepted = true;
    }).catch((error) => {
      if (turn.settled) return;
      const detail = error instanceof Error ? error.message : String(error);
      const preTurnFailure = !turn.accepted && !turn.tracker.activityEmitted();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
    });
    return promise;
  }
  async steerLive(prompt) {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled || !turn.accepted) {
      return false;
    }
    try {
      const response = await this.sendRequest("steer", { message: prompt });
      return response.success === true;
    } catch {
      return false;
    }
  }
  async interruptTurn(options) {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    this.sendRaw({ type: "abort_bash" });
    this.sendRaw({ type: "abort" });
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS;
    return await new Promise((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = () => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }
  async close(timeoutMs = 2500) {
    if (this.closed) {
      await this.stdio.close(timeoutMs);
      return;
    }
    this.closed = true;
    const detail = "Pi RPC session closed.";
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== void 0) clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const preTurnFailure = !turn.accepted && !turn.tracker.activityEmitted();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted
        })
      );
    }
    await this.stdio.close(timeoutMs);
  }
};

// mcp-server/src/bidirectional/codex-app-server.ts
var INTERRUPT_WAIT_MS2 = 1500;
function readFiniteNumber(record, keys) {
  for (const key of keys) {
    if (record[key] === void 0) continue;
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return void 0;
}
function parseTokenSnapshot(raw) {
  if (!isPlainObject2(raw)) return null;
  const totalTokens = readFiniteNumber(raw, [
    "totalTokens",
    "total_tokens",
    "total"
  ]);
  const inputTokens = readFiniteNumber(raw, ["inputTokens", "input_tokens"]);
  const cachedInputTokens = readFiniteNumber(raw, [
    "cachedInputTokens",
    "cached_input_tokens",
    "cacheReadInputTokens"
  ]);
  const cacheWriteInputTokens = readFiniteNumber(raw, [
    "cacheWriteInputTokens",
    "cache_write_input_tokens",
    "cacheCreationInputTokens"
  ]);
  const outputTokens = readFiniteNumber(raw, ["outputTokens", "output_tokens"]);
  const reasoningOutputTokens = readFiniteNumber(raw, [
    "reasoningOutputTokens",
    "reasoning_output_tokens",
    "reasoningTokens"
  ]);
  if (totalTokens === void 0 && inputTokens === void 0 && cachedInputTokens === void 0 && cacheWriteInputTokens === void 0 && outputTokens === void 0 && reasoningOutputTokens === void 0) {
    return null;
  }
  return {
    totalTokens: totalTokens ?? 0,
    inputTokens: inputTokens ?? 0,
    cachedInputTokens: cachedInputTokens ?? 0,
    cacheWriteInputTokens: cacheWriteInputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    reasoningOutputTokens: reasoningOutputTokens ?? 0
  };
}
function subtractSnapshots(current, baseline) {
  const base = baseline ?? {
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0
  };
  return {
    totalTokens: Math.max(0, current.totalTokens - base.totalTokens),
    inputTokens: Math.max(0, current.inputTokens - base.inputTokens),
    cachedInputTokens: Math.max(
      0,
      current.cachedInputTokens - base.cachedInputTokens
    ),
    cacheWriteInputTokens: Math.max(
      0,
      current.cacheWriteInputTokens - base.cacheWriteInputTokens
    ),
    outputTokens: Math.max(0, current.outputTokens - base.outputTokens),
    reasoningOutputTokens: Math.max(
      0,
      current.reasoningOutputTokens - base.reasoningOutputTokens
    )
  };
}
function addSnapshots(a, b) {
  return {
    totalTokens: a.totalTokens + b.totalTokens,
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteInputTokens: a.cacheWriteInputTokens + b.cacheWriteInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens
  };
}
function snapshotToUsage(delta) {
  const nonCachedInput = Math.max(
    0,
    delta.inputTokens - delta.cachedInputTokens
  );
  return {
    input_tokens: nonCachedInput,
    cache_read_tokens: delta.cachedInputTokens,
    cache_creation_tokens: delta.cacheWriteInputTokens,
    output_tokens: delta.outputTokens,
    reasoning_tokens: delta.reasoningOutputTokens,
    total_tokens: delta.totalTokens
  };
}
function sandboxPolicyFor(sandbox, cwd) {
  if (sandbox === "danger-full-access") {
    return { type: "dangerFullAccess" };
  }
  if (sandbox === "read-only") {
    return { type: "readOnly", networkAccess: false };
  }
  return {
    type: "workspaceWrite",
    writableRoots: [cwd],
    networkAccess: true,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  };
}
function candidatePathsFromParams(params) {
  const paths = [];
  const seen = /* @__PURE__ */ new Set();
  const pathKeys = /* @__PURE__ */ new Set([
    "path",
    "file_path",
    "filepath",
    "file",
    "files",
    "paths",
    "target_path",
    "targetpath",
    "new_path",
    "newpath",
    "old_path",
    "oldpath",
    "changes"
  ]);
  const collect = (value, keyHint, depth) => {
    if (depth > 8 || value === null || value === void 0) return;
    if (typeof value === "string") {
      if (pathKeys.has(keyHint) && value.trim()) paths.push(value.trim());
      return;
    }
    if (typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") {
          if (pathKeys.has(keyHint) && entry.trim()) paths.push(entry.trim());
        } else if (isPlainObject2(entry)) {
          const path21 = firstString8(
            entry.path,
            entry.file_path,
            entry.filePath,
            entry.file,
            entry.target_path
          );
          if (path21) paths.push(path21);
          else collect(entry, keyHint, depth + 1);
        }
      }
      return;
    }
    if (!isPlainObject2(value)) return;
    const isPathMap = keyHint === "changes" || keyHint === "files" || keyHint === "paths";
    for (const [key, entry] of Object.entries(value)) {
      const lower = key.toLowerCase();
      if (isPathMap && (key.includes("/") || key.includes("\\") || key.includes("."))) {
        paths.push(key);
      }
      if (typeof entry === "string" && pathKeys.has(lower)) {
        if (entry.trim()) paths.push(entry.trim());
        continue;
      }
      if (pathKeys.has(lower) || isPlainObject2(entry) || Array.isArray(entry)) {
        collect(entry, lower, depth + 1);
      }
    }
  };
  collect(params, "params", 0);
  for (const key of ["patch", "input", "diff"]) {
    const raw = params[key];
    if (typeof raw !== "string") continue;
    const headerRegex = /^\*\*\* (?:(?:Add|Update|Delete) File|(?:Move|Rename|Copy) to): (.+)$/gm;
    for (const match of raw.matchAll(headerRegex)) {
      const value = match[1]?.trim();
      if (value) paths.push(value);
    }
    const unknownStarHeaderRegex = /^\*\*\* (?!Begin Patch\b|End Patch\b|End of File\b)[^:\r\n]+: (.+)$/gm;
    for (const match of raw.matchAll(unknownStarHeaderRegex)) {
      const value = match[1]?.trim();
      if (value) paths.push(value);
    }
    const unifiedRegex = /^(?:\+\+\+|---) (?:[ab]\/)?([^\t\r\n]+)$/gm;
    for (const match of raw.matchAll(unifiedRegex)) {
      const value = match[1]?.trim();
      if (value && value !== "/dev/null" && value !== "dev/null") {
        paths.push(value);
      }
    }
  }
  return [...new Set(paths)];
}
var CodexAppServerSession = class {
  protocol = "codex-app-server";
  supportsLiveSteer = true;
  stdio;
  cwd;
  model = "";
  sandbox = null;
  handshakeDone = false;
  closed = false;
  nextId = 1;
  threadIdValue = null;
  lastTotalUsage = null;
  usageMode = null;
  resumedWithoutBaseline = false;
  pending = /* @__PURE__ */ new Map();
  activeTurn = null;
  constructor(options) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "codex-app-server"
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }
  get child() {
    return this.stdio.child;
  }
  get sessionId() {
    return this.threadIdValue;
  }
  isAlive() {
    return !this.closed && this.stdio.isAlive();
  }
  canReuseFor(prep) {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (!this.threadIdValue) return false;
    if (prep.resumeSessionId && prep.resumeSessionId !== this.threadIdValue) {
      return false;
    }
    return true;
  }
  deadMessage() {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2e3);
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `Codex app-server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Codex app-server is not available.";
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      const entry = { resolve, reject };
      this.pending.set(String(id), entry);
      const ok = this.stdio.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        params
      });
      if (!ok) {
        this.clearPending(String(id));
        reject(new Error(`Failed to write Codex RPC '${method}' request.`));
      }
    });
  }
  notify(method, params) {
    return this.stdio.writeJson({
      jsonrpc: "2.0",
      method,
      ...params ? { params } : {}
    });
  }
  clearPending(id) {
    const entry = this.pending.get(id);
    if (!entry) return;
    if (entry.timer !== void 0) clearTimeout(entry.timer);
    this.pending.delete(id);
  }
  handleResponse(msg) {
    const rawId = msg.id;
    if (rawId === void 0 || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.clearPending(id);
    if (msg.error !== void 0 && msg.error !== null) {
      const errorRecord = asRecord8(msg.error);
      const detail = extractErrorDetail(msg.error) || "Codex RPC error.";
      const error = new Error(detail);
      if (errorRecord.code !== void 0) error.code = errorRecord.code;
      entry.reject(error);
      return;
    }
    entry.resolve(msg.result !== void 0 ? msg.result : msg);
  }
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject2(parsed)) return;
    const msg = parsed;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (method) {
      if (msg.id !== void 0 && msg.id !== null) {
        this.handleReverseRequest(msg, method);
      } else {
        this.handleNotification(method, asRecord8(msg.params));
      }
      return;
    }
    if (msg.id !== void 0 && msg.id !== null) {
      this.handleResponse(msg);
    }
  }
  handleReverseRequest(msg, method) {
    const id = msg.id;
    const params = asRecord8(msg.params);
    const turn = this.activeTurn;
    const turnActive = Boolean(turn && !turn.settled);
    const prep = turnActive ? turn?.prep : void 0;
    const sandbox = prep?.sandbox ?? this.sandbox ?? "read-only";
    const cwd = prep?.cwd ?? this.cwd;
    const respondResult = (result) => {
      this.stdio.writeJson({ jsonrpc: "2.0", id, result });
    };
    const respondError = (code, message) => {
      this.stdio.writeJson({ jsonrpc: "2.0", id, error: { code, message } });
    };
    if (!turnActive) {
      if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval" || method === "item/fileChange/requestApproval" || method === "applyPatchApproval" || method === "item/permissions/requestApproval") {
        respondResult({ decision: "decline" });
        return;
      }
      if (method === "item/tool/requestUserInput") {
        respondResult({ answers: {} });
        return;
      }
      if (method === "mcpServer/elicitation/request") {
        respondResult({ action: "decline" });
        return;
      }
      respondError(-32601, "Method not supported by client");
      return;
    }
    if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
      respondResult({
        decision: sandbox === "danger-full-access" ? "accept" : "decline"
      });
      return;
    }
    if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
      if (sandbox === "danger-full-access") {
        respondResult({ decision: "accept" });
        return;
      }
      if (sandbox === "read-only") {
        respondResult({ decision: "decline" });
        return;
      }
      const candidates = candidatePathsFromParams(params);
      if (candidates.length === 0) {
        respondResult({ decision: "decline" });
        return;
      }
      const allInside = candidates.every(
        (candidate) => isPathInsideCwd(cwd, candidate)
      );
      respondResult({ decision: allInside ? "accept" : "decline" });
      return;
    }
    if (method === "item/permissions/requestApproval") {
      respondResult({
        decision: sandbox === "danger-full-access" ? "accept" : "decline"
      });
      return;
    }
    if (method === "item/tool/requestUserInput") {
      respondResult({ answers: {} });
      return;
    }
    if (method === "mcpServer/elicitation/request") {
      respondResult({ action: "decline" });
      return;
    }
    respondError(-32601, "Method not supported by client");
  }
  handleNotification(method, params) {
    if (method === "thread/tokenUsage/updated") {
      this.handleTokenUsage(params);
      return;
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    switch (method) {
      case "turn/started": {
        const turnRec = asRecord8(params.turn);
        const id = firstString8(turnRec.id, params.turnId);
        if (id) turn.activeTurnId = id;
        turn.accepted = true;
        turn.job.markGenerationStart?.();
        break;
      }
      case "item/agentMessage/delta": {
        const itemId = firstString8(
          params.itemId,
          params.item_id,
          asRecord8(params.item).id,
          "agent"
        );
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) break;
        turn.job.markFirstToken?.();
        const next = `${turn.itemText.get(itemId) ?? ""}${delta}`;
        turn.itemText.set(itemId, next);
        turn.job.updateActivity(
          `Writing: ${next.replace(/\s+/g, " ").trim().slice(0, 120)}`
        );
        break;
      }
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const itemId = firstString8(
          params.itemId,
          params.item_id,
          asRecord8(params.item).id,
          "reasoning"
        );
        const delta = typeof params.delta === "string" ? params.delta : typeof params.text === "string" ? params.text : "";
        if (!delta) break;
        turn.job.markFirstToken?.();
        const next = `${turn.reasoningBuffers.get(itemId) ?? ""}${delta}`;
        turn.reasoningBuffers.set(itemId, next);
        turn.job.updateActivity(
          `Thinking: ${next.replace(/\s+/g, " ").trim().slice(0, 120)}`
        );
        break;
      }
      case "item/started": {
        const item = asRecord8(params.item ?? params);
        this.handleItemStarted(turn, item);
        break;
      }
      case "item/completed": {
        const item = asRecord8(params.item ?? params);
        this.handleItemCompleted(turn, item);
        break;
      }
      case "error": {
        const detail = extractErrorDetail(params.error ?? params.message ?? params) || "Codex error.";
        turn.lastError = detail;
        if (!turn.emittedErrors.has(detail)) {
          turn.emittedErrors.add(detail);
          turn.job.addEvent("error", "Codex error", detail);
        }
        turn.job.updateActivity(`Error: ${detail}`);
        break;
      }
      case "turn/completed": {
        this.handleTurnCompleted(turn, params);
        break;
      }
      default:
        break;
    }
  }
  handleTokenUsage(params) {
    const tokenUsage = isPlainObject2(params.tokenUsage) ? params.tokenUsage : params;
    const totalRaw = tokenUsage.total;
    const lastRaw = tokenUsage.last;
    const current = parseTokenSnapshot(totalRaw);
    const last = parseTokenSnapshot(lastRaw);
    const turn = this.activeTurn;
    if (current && this.usageMode !== "last") {
      this.usageMode = "total";
      if (!turn || turn.settled) {
        this.lastTotalUsage = current;
        this.resumedWithoutBaseline = false;
        return;
      }
      if (this.resumedWithoutBaseline && turn.baselineUsage === null) {
        turn.baselineUsage = last ? subtractSnapshots(current, last) : current;
        this.resumedWithoutBaseline = false;
      }
      const delta = subtractSnapshots(current, turn.baselineUsage);
      this.lastTotalUsage = current;
      const usage = snapshotToUsage(delta);
      turn.turnUsage = usage;
      turn.job.setUsage?.(usage);
      return;
    }
    if (last && this.usageMode !== "total") {
      this.usageMode = "last";
      if (!turn || turn.settled) {
        this.lastTotalUsage = addSnapshots(
          this.lastTotalUsage ?? {
            totalTokens: 0,
            inputTokens: 0,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0
          },
          last
        );
        return;
      }
      this.lastTotalUsage = addSnapshots(
        this.lastTotalUsage ?? {
          totalTokens: 0,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0
        },
        last
      );
      const usage = snapshotToUsage(last);
      turn.turnUsage = usage;
      turn.job.setUsage?.(usage);
    }
  }
  flushReasoning(turn, onlyId) {
    const ids = onlyId ? [onlyId] : [...turn.reasoningBuffers.keys()];
    for (const id of ids) {
      const text = (turn.reasoningBuffers.get(id) ?? "").trim();
      turn.reasoningBuffers.delete(id);
      if (!text) continue;
      if (turn.reasoningEmitted.has(id)) continue;
      turn.reasoningEmitted.add(id);
      turn.job.addEvent("thinking", "Thinking", text);
    }
  }
  handleItemStarted(turn, item) {
    const type = firstString8(item.type);
    const itemId = firstString8(item.id, "item");
    if (type === "reasoning") {
      turn.job.updateActivity("Reasoning...");
      return;
    }
    if (type === "agentMessage") {
      turn.job.markFirstToken?.();
      const existing = turn.itemText.get(itemId);
      if (existing) {
        turn.job.updateActivity(
          `Writing: ${existing.replace(/\s+/g, " ").trim().slice(0, 120)}`
        );
      }
      return;
    }
    if (type === "commandExecution") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const command = typeof item.command === "string" ? item.command : Array.isArray(item.command) ? item.command.join(" ") : formatJsonText(item.command ?? "");
      turn.job.addEvent("tool_call", "Tool call: bash", command);
      turn.job.updateActivity(`Running: ${command.slice(0, 120)}`);
      return;
    }
    if (type === "mcpToolCall" || type === "dynamicToolCall") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const name = firstString8(
        item.tool,
        item.name,
        item.server,
        type === "mcpToolCall" ? "mcp_tool" : "tool"
      );
      const args = item.arguments ?? item.args ?? item.input ?? {};
      turn.job.addEvent(
        "tool_call",
        `Tool call: ${name}`,
        typeof args === "string" ? args : formatToolArgs(args)
      );
      turn.job.updateActivity(`Calling tool: ${name}`);
      return;
    }
    if (type === "webSearch") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const payload = item.query ?? item.arguments ?? item;
      turn.job.addEvent(
        "tool_call",
        "Tool call: web_search",
        typeof payload === "string" ? payload : safeJsonStringify(payload)
      );
      turn.job.updateActivity("Searching the web");
      return;
    }
    if (type === "fileChange") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      turn.job.updateActivity("Applying file changes...");
    }
  }
  handleItemCompleted(turn, item) {
    const type = firstString8(item.type);
    const itemId = firstString8(item.id, "");
    if (type === "agentMessage") {
      this.flushReasoning(turn);
      turn.job.markGenerationEnd?.();
      const deltaText = itemId ? turn.itemText.get(itemId) ?? "" : "";
      if (itemId) turn.itemText.delete(itemId);
      let text = "";
      if (typeof item.text === "string" && item.text.trim()) {
        text = item.text.trim();
      } else if (deltaText.trim()) {
        text = deltaText.trim();
      } else {
        text = contentToText(item.content ?? item.message ?? "").trim();
      }
      if (!text && turn.itemText.size > 0) {
        const leftover = [...turn.itemText.values()].join("").trim();
        turn.itemText.clear();
        text = leftover;
      }
      if (text) {
        const key = itemId || `text:${text}`;
        if (!turn.emittedMessages.has(key)) {
          turn.emittedMessages.add(key);
          turn.finalMessage = text;
          turn.job.addEvent("message", "Assistant message", text);
          turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
        }
      }
      return;
    }
    if (type === "reasoning") {
      turn.job.markGenerationEnd?.();
      const key = itemId || "reasoning";
      const buffered = turn.reasoningBuffers.get(key) ?? "";
      turn.reasoningBuffers.delete(key);
      let text = "";
      if (typeof item.text === "string" && item.text.trim()) {
        text = item.text.trim();
      } else if (item.summary !== void 0) {
        text = contentToText(item.summary).trim();
      } else if (typeof item.content === "string") {
        text = item.content.trim();
      } else {
        text = buffered.trim();
      }
      if (text && !turn.reasoningEmitted.has(key)) {
        turn.reasoningEmitted.add(key);
        turn.job.addEvent("thinking", "Thinking", text);
        turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
      }
      return;
    }
    if (type === "commandExecution") {
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : typeof item.exit_code === "number" ? item.exit_code : 0;
      const title = `${exitCode !== 0 ? "Tool error" : "Tool result"}: bash (exit ${exitCode})`;
      const output = firstString8(
        item.aggregatedOutput,
        item.aggregated_output,
        item.output,
        typeof item.content === "string" ? item.content : ""
      ) || "(no output)";
      turn.job.addEvent("tool_result", title, output);
      turn.job.updateActivity(
        exitCode !== 0 ? "Tool failed: bash" : "Tool finished: bash"
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (type === "fileChange") {
      this.flushReasoning(turn);
      const changes = Array.isArray(item.changes) ? item.changes : Array.isArray(item.files) ? item.files : [];
      const displayLines = [];
      for (const change of changes) {
        const rec = asRecord8(change);
        const changePath = firstString8(
          rec.path,
          rec.file_path,
          rec.filePath,
          rec.file,
          typeof change === "string" ? change : ""
        );
        const kind = firstString8(rec.kind, rec.type);
        const payload = { path: changePath };
        if (rec.kind !== void 0) payload.kind = rec.kind;
        else if (kind) payload.kind = kind;
        turn.job.addEvent(
          "tool_call",
          "Tool call: apply_patch",
          JSON.stringify(payload)
        );
        displayLines.push(kind ? `${kind}: ${changePath}` : changePath);
      }
      const failed = firstString8(item.status).toLowerCase() === "failed" || item.isError === true;
      const resultText = displayLines.filter(Boolean).join("\n") || formatJsonText(item.changes ?? item.files ?? []);
      turn.job.addEvent(
        "tool_result",
        failed ? "Tool error: apply_patch" : "File changes",
        resultText
      );
      turn.job.updateActivity(
        failed ? "File change failed" : "File changes applied"
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (type === "mcpToolCall" || type === "dynamicToolCall" || type === "webSearch") {
      this.flushReasoning(turn);
      const name = type === "webSearch" ? "web_search" : firstString8(item.tool, item.name, item.server, "tool");
      const status = firstString8(item.status).toLowerCase();
      const isError = status === "failed" || status === "error" || item.isError === true || Boolean(item.error);
      const rawResult = type === "webSearch" ? item.results ?? item.result ?? item.output ?? item : item.result ?? item.output ?? item.error ?? "";
      const text = contentToText(rawResult).trim() || (isError ? "Tool returned an error." : "Tool completed.");
      turn.job.addEvent(
        "tool_result",
        `${isError ? "Tool error" : "Tool result"}: ${name}`,
        text
      );
      turn.job.updateActivity(
        isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (type === "error") {
      const detail = contentToText(item.text ?? item.message ?? item) || "Codex item error.";
      turn.lastError = detail;
      if (!turn.emittedErrors.has(detail)) {
        turn.emittedErrors.add(detail);
        turn.job.addEvent("error", "Codex error", detail);
      }
    }
  }
  flushRemainingAgentText(turn) {
    if (turn.finalMessage) return;
    const chunks = [];
    for (const [id, text] of [...turn.itemText.entries()]) {
      turn.itemText.delete(id);
      if (text.trim()) {
        const key = id || `text:${text}`;
        if (!turn.emittedMessages.has(key)) {
          turn.emittedMessages.add(key);
          chunks.push(text.trim());
        }
      }
    }
    if (chunks.length === 0) return;
    const combined = chunks.join("\n");
    turn.finalMessage = combined;
    turn.job.addEvent("message", "Assistant message", combined);
    turn.job.updateActivity(`Message: ${combined.slice(0, 120)}`);
  }
  handleTurnCompleted(turn, params) {
    turn.job.markGenerationEnd?.();
    const turnRec = isPlainObject2(params.turn) ? params.turn : params;
    const status = firstString8(turnRec.status, params.status).toLowerCase();
    if (status === "completed" || !status) {
      if (!status && turnRec.error) {
        const detail = extractErrorDetail(turnRec.error) || turn.lastError || "Codex turn failed.";
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            turnAccepted: turn.accepted,
            exitCode: 1
          })
        );
        return;
      }
      this.flushReasoning(turn);
      this.flushRemainingAgentText(turn);
      this.finishTurn(turn, {
        finalOutput: turn.finalMessage || null,
        error: null,
        isError: false,
        exitCode: 0,
        turnAccepted: turn.accepted,
        usage: turn.turnUsage
      });
      return;
    }
    if (status === "interrupted") {
      const detail = "Codex turn interrupted.";
      turn.job.markGenerationEnd?.();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
      return;
    }
    if (status === "failed") {
      const errorRecord = asRecord8(turnRec.error);
      const detail = firstString8(errorRecord.message, turnRec.error, turn.lastError) || "Codex turn failed.";
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
      return;
    }
    this.finishTurn(
      turn,
      makeErrorTurnResult(`Codex turn ended with status '${status}'.`, {
        turnAccepted: turn.accepted,
        exitCode: 1
      })
    );
  }
  finishTurn(turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
      }
    }
    turn.settleWaiters.clear();
  }
  handleExit(code, signal) {
    const detail = this.stdio.spawnError?.message || this.stdio.stderrText.trim().slice(-2e3) || `Codex app-server exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      if (entry.timer !== void 0) clearTimeout(entry.timer);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1
        })
      );
    }
  }
  async ensureHandshake() {
    if (this.handshakeDone) return;
    if (!this.isAlive()) throw new Error(this.deadMessage());
    await this.request("initialize", {
      clientInfo: {
        name: "harnesses-orchestrator",
        title: "Harnesses Orchestrator",
        version: SERVER_INFO.version
      },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false
      }
    });
    this.notify("initialized");
    this.handshakeDone = true;
  }
  async ensureThread(job, prep) {
    if (this.threadIdValue && prep.resumeSessionId && this.threadIdValue === prep.resumeSessionId) {
      job.setSessionId(this.threadIdValue);
      return this.threadIdValue;
    }
    let result;
    if (prep.resumeSessionId) {
      result = await this.request("thread/resume", {
        threadId: prep.resumeSessionId,
        model: prep.model && prep.model.toLowerCase() !== "default" ? prep.model : null,
        cwd: prep.cwd,
        approvalPolicy: "never",
        sandbox: prep.sandbox,
        excludeTurns: true
      });
      const threadRec2 = asRecord8(result.thread);
      const threadId2 = firstString8(threadRec2.id, result.threadId) || prep.resumeSessionId;
      this.threadIdValue = threadId2;
      this.resumedWithoutBaseline = this.lastTotalUsage === null;
      job.setSessionId(threadId2);
      return threadId2;
    }
    result = await this.request("thread/start", {
      model: prep.model && prep.model.toLowerCase() !== "default" ? prep.model : null,
      cwd: prep.cwd,
      approvalPolicy: "never",
      sandbox: prep.sandbox,
      ephemeral: false
    });
    const threadRec = asRecord8(result.thread);
    const threadId = firstString8(threadRec.id, result.threadId);
    if (!threadId) {
      throw new Error("Codex thread/start did not return a thread id.");
    }
    this.threadIdValue = threadId;
    job.setSessionId(threadId);
    return threadId;
  }
  async runTurn(job, prep) {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.handshakeDone
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    if (this.model === "") this.model = prep.model;
    this.sandbox = prep.sandbox;
    this.cwd = prep.cwd;
    let threadId;
    try {
      await this.ensureHandshake();
      threadId = await this.ensureThread(job, prep);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (job.cancelled || job.cancelSignal?.aborted) {
        return {
          finalOutput: null,
          error: "Cancelled.",
          isError: true,
          exitCode: 1,
          preTurnFailure: false,
          turnAccepted: false
        };
      }
      return makeErrorTurnResult(detail, {
        preTurnFailure: true,
        handshakeFailed: true
      });
    }
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    const tracker = trackTurnActivity(job);
    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    const turn = {
      job,
      prep,
      tracker,
      resolve: resolveTurn,
      settleWaiters: /* @__PURE__ */ new Set(),
      settled: false,
      accepted: false,
      activeTurnId: null,
      finalMessage: "",
      itemText: /* @__PURE__ */ new Map(),
      reasoningBuffers: /* @__PURE__ */ new Map(),
      reasoningEmitted: /* @__PURE__ */ new Set(),
      emittedMessages: /* @__PURE__ */ new Set(),
      lastError: "",
      emittedErrors: /* @__PURE__ */ new Set(),
      baselineUsage: this.lastTotalUsage ? { ...this.lastTotalUsage } : null,
      turnUsage: null
    };
    this.activeTurn = turn;
    const sandboxPolicy = sandboxPolicyFor(prep.sandbox, prep.cwd);
    void this.request("turn/start", {
      threadId,
      input: [
        {
          type: "text",
          text: prep.prompt,
          text_elements: []
        }
      ],
      cwd: prep.cwd,
      approvalPolicy: "never",
      sandboxPolicy,
      model: prep.model && prep.model.toLowerCase() !== "default" ? prep.model : null,
      effort: prep.reasoning_effort || null
    }).then((startResponse) => {
      if (turn.settled) return;
      turn.accepted = true;
      const startRec = asRecord8(startResponse);
      const turnRec = asRecord8(startRec.turn);
      const startedId = firstString8(turnRec.id, startRec.turnId);
      if (startedId && !turn.activeTurnId) turn.activeTurnId = startedId;
    }).catch((error) => {
      if (turn.settled) return;
      const detail = error instanceof Error ? error.message : String(error);
      const hasRpcCode = typeof error === "object" && error !== null && typeof error.code === "number";
      const preTurnFailure = !hasRpcCode && !turn.accepted && !turn.tracker.activityEmitted();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
    });
    return promise;
  }
  async steerLive(prompt) {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled || !this.threadIdValue || !turn.activeTurnId) {
      return false;
    }
    try {
      await this.request("turn/steer", {
        threadId: this.threadIdValue,
        expectedTurnId: turn.activeTurnId,
        input: [
          {
            type: "text",
            text: prompt,
            text_elements: []
          }
        ]
      });
      return true;
    } catch {
      return false;
    }
  }
  async interruptTurn(options) {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (!this.threadIdValue || !turn.activeTurnId) return false;
    void this.request("turn/interrupt", {
      threadId: this.threadIdValue,
      turnId: turn.activeTurnId
    }).catch(() => {
    });
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS2;
    return await new Promise((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = () => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }
  async close(timeoutMs = 2500) {
    if (!this.closed) {
      this.closed = true;
      const detail = "Codex app-server session closed.";
      for (const [id, entry] of [...this.pending.entries()]) {
        this.pending.delete(id);
        if (entry.timer !== void 0) clearTimeout(entry.timer);
        entry.reject(new Error(detail));
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure = !turn.accepted && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            preTurnFailure,
            turnAccepted: turn.accepted
          })
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
};

// mcp-server/src/bidirectional/stream-json.ts
import os4 from "node:os";
import path10 from "node:path";
var INTERRUPT_WAIT_MS3 = 1200;
var READ_TOOL_NAMES = /* @__PURE__ */ new Set([
  "read",
  "readfile",
  "readmanyfiles",
  "grep",
  "grepsearch",
  "glob",
  "globsearch",
  "ls",
  "list",
  "listdirectory",
  "find",
  "notebookread",
  "todoread",
  "view",
  "getfile"
]);
function normalizeToolName(name) {
  return name.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}
function isReadTool(name) {
  const normalized = normalizeToolName(name);
  return READ_TOOL_NAMES.has(normalized);
}
function isFileWriteTool(name) {
  const normalized = normalizeToolName(name);
  if (!normalized) return false;
  return normalized === "write" || normalized === "edit" || normalized === "multiedit" || normalized === "notebookedit" || normalized === "applypatch" || normalized === "strreplace" || normalized === "str_replace" || /(?:edit|write|patch|create|delete|remove|rename|move|replace|insert)$/.test(
    normalized
  ) || normalized.includes("edit") || normalized.includes("write") || normalized.includes("patch");
}
function isShellTool(name) {
  const normalized = normalizeToolName(name);
  if (!normalized) return false;
  return normalized === "bash" || normalized === "shell" || normalized === "sh" || normalized === "terminal" || normalized === "command" || normalized === "runcommand" || normalized === "execute" || normalized === "exec" || normalized === "bashcommand" || normalized.includes("shell") || normalized.includes("terminal") || normalized.includes("runcommand");
}
function extractInputPaths(input) {
  const paths = [];
  const directKeys = [
    "file_path",
    "filePath",
    "path",
    "notebook_path",
    "notebookPath",
    "target_file",
    "targetPath",
    "new_path",
    "old_path"
  ];
  for (const key of directKeys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) paths.push(value.trim());
  }
  for (const key of ["files", "paths"]) {
    const value = input[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim()) {
        paths.push(entry.trim());
      } else if (isPlainObject2(entry)) {
        const nested = firstString8(
          entry.file_path,
          entry.filePath,
          entry.path,
          entry.file
        );
        if (nested) paths.push(nested);
      }
    }
  }
  return [...new Set(paths)];
}
var DISALLOWED_GIT_READONLY_FLAGS = /^(?:-c|--config-env(?:=|$)|-O|--open-files-in-pager(?:=|$)|--output(?:=|$)|--ext-diff|--textconv|--exec(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|--git-dir(?:=|$)|--work-tree(?:=|$))/i;
var DISALLOWED_RG_READONLY_FLAGS = /^(?:--pre(?:=|$)|--pre-glob(?:=|$)|--hostname-bin(?:=|$)|-z|--search-zip|--dfa-size-limit(?:=|$)|--regex-size-limit(?:=|$))/i;
function hasDisallowedReadOnlyShellSyntax(command) {
  if (/[&|;><`$\r\n%]/.test(command)) return true;
  if (command.includes("$(")) return true;
  if (/[()]/.test(command)) return true;
  return false;
}
function hasShellEnvVarExpansion(text) {
  if (/%[^%\s]+%/.test(text)) return true;
  if (/\$env:/i.test(text)) return true;
  if (/\$\{/.test(text)) return true;
  if (/\$[A-Za-z_][A-Za-z0-9_]*[\\/]/.test(text)) return true;
  return false;
}
function isSafeReadOnlyShellCommand(command, cwd) {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (hasDisallowedReadOnlyShellSyntax(trimmed)) return false;
  if (!shellCommandWithinWorkspace(trimmed, cwd)) return false;
  const tokens = trimmed.split(/\s+/);
  const executable = tokens[0]?.toLowerCase() ?? "";
  if (executable === "git") {
    const sub = tokens[1]?.toLowerCase() ?? "";
    const rest = tokens.slice(2);
    if (rest.some((arg) => DISALLOWED_GIT_READONLY_FLAGS.test(arg))) {
      return false;
    }
    if ((/* @__PURE__ */ new Set([
      "status",
      "diff",
      "log",
      "show",
      "rev-parse",
      "ls-files",
      "grep",
      "blame",
      "describe",
      "merge-base"
    ])).has(sub)) {
      return true;
    }
    if (sub === "branch") {
      return rest.every(
        (arg) => arg === "--show-current" || arg === "--list" || arg === "-a" || arg === "--all" || arg === "-r" || arg === "-v" || arg === "-vv"
      ) && rest.length > 0;
    }
    return false;
  }
  if (executable === "rg") {
    const rest = tokens.slice(1);
    if (rest.some((arg) => DISALLOWED_RG_READONLY_FLAGS.test(arg))) {
      return false;
    }
    return true;
  }
  if (executable === "ls" || executable === "pwd" || executable === "head" || executable === "tail" || executable === "wc") {
    return true;
  }
  return false;
}
function candidatePathFromToken(token) {
  let candidate = token;
  while (/^[<>]+/.test(candidate)) candidate = candidate.replace(/^[<>]+/, "");
  candidate = candidate.replace(/,$/, "");
  if (!candidate) return null;
  const eq = candidate.indexOf("=");
  if (candidate.startsWith("-") && eq !== -1) {
    candidate = candidate.slice(eq + 1);
  }
  if (!candidate) return null;
  if (hasShellEnvVarExpansion(candidate)) return candidate;
  if (candidate.includes("$") || candidate.includes("%")) {
    if (candidate.startsWith("$") || candidate.includes("/") || candidate.includes("\\")) {
      return candidate;
    }
  }
  if (candidate.startsWith("~")) return candidate;
  if (path10.isAbsolute(candidate) || candidate === ".." || candidate.startsWith("../") || candidate.startsWith("..\\") || candidate.includes("/../") || candidate.includes("\\..\\") || candidate.includes("/") || candidate.includes("\\")) {
    return candidate;
  }
  return null;
}
function isPathLikeEscape(candidate, cwd) {
  if (hasShellEnvVarExpansion(candidate) || candidate.startsWith("$") || (candidate.includes("$") || candidate.includes("%")) && (candidate.includes("/") || candidate.includes("\\"))) {
    return true;
  }
  if (candidate.startsWith("~")) {
    if (candidate.length > 1 && candidate[1] !== "/" && candidate[1] !== "\\") {
      return true;
    }
    const home = process.env.HOME || process.env.USERPROFILE || os4.homedir();
    const expanded = candidate.replace(/^~/, home);
    return !isPathInsideCwd(cwd, expanded);
  }
  return !isPathInsideCwd(cwd, candidate);
}
function shellCommandWithinWorkspace(command, cwd) {
  if (!command.trim()) return true;
  if (hasShellEnvVarExpansion(command)) return false;
  if (/(?:^|[\s"'=:;,|&(])(?:\.\.(?:[\\/]|$))/.test(command)) return false;
  if (/[\\/]\.\.(?:[\\/]|$)/.test(command)) return false;
  const tokens = [];
  const wordRegex = /"[^"]*"|'[^']*'|[^\s;|&<>()]+/g;
  for (const match of command.matchAll(wordRegex)) {
    let token = match[0];
    if (token.startsWith('"') && token.endsWith('"') || token.startsWith("'") && token.endsWith("'")) {
      token = token.slice(1, -1);
    }
    if (token) tokens.push(token);
  }
  for (const token of tokens) {
    const candidate = candidatePathFromToken(token);
    if (candidate && isPathLikeEscape(candidate, cwd)) return false;
  }
  const absRegex = /(?:^|[\s"'=:;,|&(<])((?:\/(?!\/)[^\s"'`;|&<>()]*)|(?:[A-Za-z]:[\\/][^\s"'`;|&<>()]*))/g;
  for (const match of command.matchAll(absRegex)) {
    const candidate = match[1];
    if (!candidate) continue;
    if (!isPathInsideCwd(cwd, candidate)) return false;
  }
  return true;
}
function evaluateCanUseToolDecision(sandbox, cwd, toolName, rawInput) {
  const input = isPlainObject2(rawInput) ? rawInput : {};
  if (sandbox === "danger-full-access") {
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  if (isReadTool(toolName)) {
    const readTargets = extractInputPaths(input);
    for (const target of readTargets) {
      if (!isPathInsideCwd(cwd, target)) {
        return {
          behavior: "deny",
          message: "Tool blocked: read path escapes the workspace sandbox."
        };
      }
    }
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  if (sandbox === "read-only") {
    if (isShellTool(toolName)) {
      const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : typeof input.script === "string" ? input.script : "";
      if (isSafeReadOnlyShellCommand(command, cwd)) {
        return { behavior: "allow", updatedInput: rawInput ?? {} };
      }
    }
    return {
      behavior: "deny",
      message: "Tool blocked by read-only sandbox policy."
    };
  }
  if (isShellTool(toolName)) {
    const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : typeof input.script === "string" ? input.script : "";
    if (shellCommandWithinWorkspace(command, cwd)) {
      return { behavior: "allow", updatedInput: rawInput ?? {} };
    }
    return {
      behavior: "deny",
      message: "Tool blocked: shell command escapes the workspace sandbox."
    };
  }
  if (isFileWriteTool(toolName)) {
    const targets = extractInputPaths(input);
    if (targets.length === 0) {
      return {
        behavior: "deny",
        message: "Tool blocked: file target path is missing or invalid."
      };
    }
    for (const target of targets) {
      if (!isPathInsideCwd(cwd, target)) {
        return {
          behavior: "deny",
          message: "Tool blocked: path escapes the workspace sandbox."
        };
      }
    }
    return { behavior: "allow", updatedInput: rawInput ?? {} };
  }
  return {
    behavior: "deny",
    message: "Tool blocked by workspace-write sandbox policy."
  };
}
function userEventHasToolResult(event) {
  const message = asRecord8(event.message);
  const content = message.content ?? event.content;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (isPlainObject2(part) && part.type === "tool_result") return true;
  }
  return false;
}
var StreamJsonSession = class {
  protocol;
  supportsLiveSteer = true;
  stdio;
  protocolKind;
  cwd;
  model = "";
  sandbox = null;
  effort = null;
  sessionIdValue = null;
  initialized = false;
  closed = false;
  controlReqSeq = 0;
  activeTurn = null;
  constructor(options) {
    this.protocolKind = options.protocol;
    this.protocol = options.protocol;
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: options.protocol
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }
  get child() {
    return this.stdio.child;
  }
  get sessionId() {
    return this.sessionIdValue;
  }
  isAlive() {
    return !this.closed && this.stdio.isAlive();
  }
  canReuseFor(prep) {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (prep.model !== this.model) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if ((prep.reasoning_effort ?? null) !== this.effort) return false;
    if (prep.resumeSessionId && this.sessionIdValue && prep.resumeSessionId !== this.sessionIdValue) {
      return false;
    }
    return true;
  }
  deadMessage() {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2e3);
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `${this.protocol} process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return `${this.protocol} process is not available.`;
  }
  buildUserFrame(prompt) {
    return {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: prompt }]
      },
      ...this.sessionIdValue ? { session_id: this.sessionIdValue } : {}
    };
  }
  instantiateParser(sink) {
    if (this.protocolKind === "claude-stream-json") {
      return new ClaudeStreamParser(sink);
    }
    if (this.protocolKind === "qwen-stream-json") {
      return new QwenStreamParser(sink);
    }
    return new AmpStreamParser(sink);
  }
  handleControlRequest(msg) {
    const requestId = msg.request_id ?? msg.id ?? null;
    const request = asRecord8(msg.request);
    const subtype = firstString8(request.subtype);
    if (subtype === "can_use_tool") {
      const turn = this.activeTurn;
      const prep = turn?.prep;
      const sandbox = prep?.sandbox ?? this.sandbox ?? "workspace-write";
      const cwd = prep?.cwd ?? this.cwd;
      const toolName = String(
        request.tool_name ?? request.toolName ?? ""
      );
      const input = request.input ?? {};
      const decision = evaluateCanUseToolDecision(
        sandbox,
        cwd,
        toolName,
        input
      );
      this.stdio.writeJson({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: decision
        }
      });
      return;
    }
    this.stdio.writeJson({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: {}
      }
    });
  }
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject2(parsed)) return;
    const event = parsed;
    const kind = typeof event.type === "string" ? event.type : "";
    if (kind === "control_request") {
      if (this.activeTurn && !this.activeTurn.settled) {
        this.activeTurn.accepted = true;
      }
      this.handleControlRequest(event);
      return;
    }
    if (kind === "user" && !userEventHasToolResult(event)) {
      return;
    }
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    if (kind && kind !== "user") turn.accepted = true;
    try {
      turn.parser.feedLine(line);
    } catch {
    }
    if (turn.parser.sessionId && turn.parser.sessionId !== this.sessionIdValue) {
      this.sessionIdValue = turn.parser.sessionId;
    }
    if (kind === "result" || turn.parser.hasTerminalResult) {
      this.finishTurnFromResult(turn);
    }
  }
  finishTurnFromResult(turn) {
    if (turn.settled) return;
    try {
      turn.parser.finalize();
    } catch {
    }
    const text = turn.parser.finalMessage.trim();
    const error = turn.parser.error.trim();
    this.finishTurn(turn, {
      finalOutput: text || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.parser.usage
    });
  }
  finishTurn(turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    if (turn.parser.sessionId) this.sessionIdValue = turn.parser.sessionId;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
      }
    }
    turn.settleWaiters.clear();
  }
  handleExit(code, signal) {
    const detail = this.stdio.spawnError?.message || this.stdio.stderrText.trim().slice(-2e3) || `${this.protocol} process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1
        })
      );
    }
  }
  async runTurn(job, prep) {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    if (!this.initialized) {
      this.initialized = true;
      this.cwd = prep.cwd;
      this.model = prep.model;
      this.sandbox = prep.sandbox;
      this.effort = prep.reasoning_effort ?? null;
    }
    if (this.sessionIdValue) {
      job.setSessionId(this.sessionIdValue);
    }
    const tracker = trackTurnActivity(job);
    const parser = this.instantiateParser(tracker.sink);
    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    const turn = {
      parser,
      job,
      prep,
      tracker,
      settled: false,
      accepted: false,
      resolve: resolveTurn,
      settleWaiters: /* @__PURE__ */ new Set()
    };
    this.activeTurn = turn;
    const wrote = this.stdio.writeLine(JSON.stringify(this.buildUserFrame(prep.prompt)));
    if (!wrote) {
      const detail = this.deadMessage();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure: true,
          exitCode: 1
        })
      );
    }
    return promise;
  }
  async steerLive(prompt) {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled) return false;
    return this.stdio.writeLine(JSON.stringify(this.buildUserFrame(prompt)));
  }
  async interruptTurn(options) {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (this.protocolKind === "amp-stream-json") return false;
    const wrote = this.stdio.writeJson({
      type: "control_request",
      request_id: `int_${++this.controlReqSeq}`,
      request: { subtype: "interrupt" }
    });
    if (!wrote) return false;
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS3;
    return await new Promise((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = () => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }
  async close(timeoutMs = 2500) {
    if (!this.closed) {
      this.closed = true;
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure = !turn.accepted && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(`${this.protocol} session closed.`, {
            preTurnFailure,
            turnAccepted: turn.accepted
          })
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
};

// mcp-server/src/bidirectional/droid-jsonrpc.ts
var FACTORY_API_VERSION = "1.0.0";
var INTERRUPT_WAIT_MS4 = 1200;
function isCompletionType(type, status) {
  const value = type.trim().toLowerCase();
  const lowerStatus = status.trim().toLowerCase();
  if (value === "idle" || value === "turn_end" || value === "turn_completed" || value === "turn_complete" || value === "completed" || value === "done" || value === "completion" || value === "finished" || value === "session_idle" || value === "session_completed" || value.endsWith(":turn_end") || value.endsWith("turn_end") || value.endsWith("turn_completed") || value.endsWith("_idle")) {
    return true;
  }
  if (lowerStatus === "idle" || lowerStatus === "turn_end") return true;
  if (lowerStatus === "completed" && (!value || value === "session" || value === "turn" || value === "agent")) {
    return true;
  }
  return false;
}
var DROID_READONLY_NAMES = /* @__PURE__ */ new Set([
  "read",
  "readfile",
  "readmanyfiles",
  "grep",
  "grepsearch",
  "glob",
  "globsearch",
  "ls",
  "list",
  "listdirectory",
  "find",
  "view",
  "think",
  "todoread",
  "notebookread",
  "getfile"
]);
function isDroidReadOnlyTool(toolName, params) {
  const candidates = [
    toolName,
    params.kind,
    params.action,
    params.operation,
    params.toolKind,
    params.tool_name
  ].filter((part) => typeof part === "string").map((part) => part.trim().toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);
  if (candidates.length === 0) return false;
  return candidates.every((name) => DROID_READONLY_NAMES.has(name));
}
var DroidJsonRpcSession = class {
  protocol = "droid-jsonrpc";
  supportsLiveSteer = true;
  stdio;
  cwd;
  sandbox = null;
  model = "";
  effort = null;
  sessionIdValue = null;
  initialized = false;
  handshakeDone = false;
  closed = false;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  activeTurn = null;
  constructor(options) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "droid-jsonrpc"
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }
  get child() {
    return this.stdio.child;
  }
  get sessionId() {
    return this.sessionIdValue;
  }
  isAlive() {
    return !this.closed && this.stdio.isAlive();
  }
  canReuseFor(prep) {
    if (!this.isAlive()) return false;
    if (prep.cwd !== this.cwd) return false;
    if (prep.model !== this.model) return false;
    if (prep.sandbox !== this.sandbox) return false;
    if ((prep.reasoning_effort ?? null) !== this.effort) return false;
    if (!this.sessionIdValue) return false;
    if (prep.resumeSessionId && prep.resumeSessionId !== this.sessionIdValue) {
      return false;
    }
    return true;
  }
  deadMessage() {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2e3);
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `Droid JSON-RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "Droid JSON-RPC process is not available.";
  }
  writeMessage(payload) {
    return this.stdio.writeJson({
      jsonrpc: "2.0",
      factoryApiVersion: FACTORY_API_VERSION,
      ...payload
    });
  }
  requestWithId(id, method, params) {
    return new Promise((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      this.pending.set(String(id), { resolve, reject });
      const ok = this.writeMessage({
        type: "request",
        id,
        method,
        params
      });
      if (!ok) {
        this.pending.delete(String(id));
        reject(new Error(`Failed to write Droid request '${method}'.`));
      }
    });
  }
  request(method, params) {
    const id = this.nextId++;
    return this.requestWithId(id, method, params);
  }
  handleResponse(msg) {
    const rawId = msg.id;
    if (rawId === void 0 || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (msg.error !== void 0 && msg.error !== null) {
      const errorRecord = asRecord8(msg.error);
      const detail = extractErrorDetail(msg.error) || "Droid RPC error.";
      const error = new Error(detail);
      if (errorRecord.code !== void 0) {
        error.code = errorRecord.code;
      }
      entry.reject(error);
      return;
    }
    entry.resolve(msg.result !== void 0 ? msg.result : msg);
  }
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject2(parsed)) return;
    const msg = parsed;
    const method = typeof msg.method === "string" ? msg.method : "";
    if (method) {
      if (msg.id !== void 0 && msg.id !== null) {
        this.handleReverseRequest(msg, method);
      } else {
        this.handleNotification(method, asRecord8(msg.params));
      }
      return;
    }
    if (msg.id !== void 0 && msg.id !== null) {
      this.handleResponse(msg);
      return;
    }
    if (msg.type === "notification" || msg.type === "event" || msg.type === "droid.session_notification") {
      const params = asRecord8(msg.params ?? msg);
      this.handleNotification(
        firstString8(msg.method, msg.event, msg.name, String(msg.type)),
        params
      );
    }
  }
  handleReverseRequest(msg, method) {
    const id = msg.id;
    const params = asRecord8(msg.params);
    const turn = this.activeTurn;
    const turnActive = Boolean(turn && !turn.settled);
    const sandbox = turnActive ? turn.prep.sandbox ?? this.sandbox ?? "read-only" : "read-only";
    const cwd = turnActive ? turn.prep.cwd ?? this.cwd : this.cwd;
    const respondResult = (result) => {
      this.writeMessage({
        type: "response",
        id,
        result
      });
    };
    const respondError = (code, message) => {
      this.writeMessage({
        type: "response",
        id,
        error: { code, message }
      });
    };
    if (method === "droid.request_permission") {
      if (!turnActive) {
        respondResult({
          allowed: false,
          approved: false,
          decision: "deny"
        });
        return;
      }
      const toolName = firstString8(
        params.toolName,
        params.tool_name,
        params.name,
        asRecord8(params.tool).name,
        params.tool,
        params.kind,
        params.action
      );
      const nestedInput = asRecord8(params.input);
      const syntheticInput = {
        ...params,
        ...nestedInput
      };
      let allow = false;
      if (sandbox === "danger-full-access") {
        allow = true;
      } else if (isDroidReadOnlyTool(toolName, params)) {
        allow = true;
      } else if (sandbox === "read-only") {
        allow = false;
      } else {
        const decision = evaluateCanUseToolDecision(
          "workspace-write",
          cwd,
          toolName,
          syntheticInput
        );
        allow = decision.behavior === "allow";
      }
      respondResult({
        allowed: allow,
        approved: allow,
        decision: allow ? "allow" : "deny"
      });
      return;
    }
    if (method === "droid.ask_user") {
      respondResult({ cancelled: true, answer: null });
      return;
    }
    respondError(-32601, "Method not supported by client");
  }
  unwrapNotification(params) {
    let payload = params;
    for (const key of ["notification", "event", "update", "data"]) {
      const nested = payload[key];
      if (isPlainObject2(nested)) {
        payload = { ...payload, ...nested };
      }
    }
    return payload;
  }
  handleNotification(method, params) {
    const payload = this.unwrapNotification(params);
    const turn = this.activeTurn;
    const sessionId = firstString8(
      payload.sessionId,
      payload.session_id,
      params.sessionId
    );
    if (sessionId && !this.sessionIdValue) {
      this.sessionIdValue = sessionId;
      turn?.job.setSessionId(sessionId);
    }
    if (turn && !turn.settled) turn.accepted = true;
    const usageRaw = payload.usage ?? payload.tokenUsage ?? payload.token_usage ?? payload.stats;
    if (usageRaw !== void 0) {
      const normalized = normalizeUsage(usageRaw);
      if (normalized && turn && !turn.settled) {
        turn.usage = mergeUsage(turn.usage, normalized);
        if (turn.usage) turn.job.setUsage?.(turn.usage);
      }
    }
    const type = firstString8(payload.type, payload.kind, payload.event);
    const status = firstString8(payload.status);
    const methodTail = method.includes(".") ? method.slice(method.lastIndexOf(".") + 1) : method;
    const kind = (type || (method !== "droid.session_notification" ? methodTail : status)).toLowerCase();
    if (payload.error !== void 0 || kind.includes("error")) {
      const detail = extractErrorDetail(payload.error ?? payload.message ?? payload) || "Droid error.";
      if (turn && !turn.settled) {
        turn.lastError = detail;
        if (!turn.emittedErrors.has(detail)) {
          turn.emittedErrors.add(detail);
          turn.job.addEvent("error", "Droid error", detail);
        }
        turn.job.updateActivity(`Error: ${detail}`);
      }
    }
    if (turn && !turn.settled && (kind === "tool_result" || kind === "toolresult" || kind === "tool_call_result" || kind === "function_response" || kind.includes("tool") && (kind.includes("result") || kind.includes("response")))) {
      this.handleToolResult(turn, payload);
      return;
    }
    if (turn && !turn.settled && (kind === "tool_call" || kind === "toolcall" || kind === "tool_use" || kind === "function_call" || kind.includes("tool") && (kind.includes("call") || kind.includes("use") || kind.includes("start")))) {
      this.handleToolCall(turn, payload);
      return;
    }
    if (turn && (!turn.settled || turn.thinkingBuffer || turn.streamText) && (kind.includes("thinking") || kind.includes("thought") || kind.includes("reasoning"))) {
      this.handleThinking(turn, payload, kind);
      return;
    }
    if (turn && (kind.includes("message") || kind.includes("assistant") || kind.includes("text") || kind.includes("delta") || kind.includes("completion") || kind.includes("result") || kind.includes("output")) && !kind.includes("tool") && !kind.includes("session") && !kind.includes("usage") && !kind.includes("token")) {
      this.handleAssistantText(turn, payload, kind);
      if (!turn.settled && (kind === "result" || kind === "completion")) {
        this.finishFromCompletion(turn, payload);
        return;
      }
      if (turn.settled) return;
    }
    if (!turn || turn.settled) {
      if (isCompletionType(kind, status) && turn) {
        this.finishFromCompletion(turn, payload);
      }
      return;
    }
    if (isCompletionType(kind, status)) {
      this.finishFromCompletion(turn, payload);
      return;
    }
    if (kind === "error" || kind.endsWith("_error")) {
      this.finishTurn(
        turn,
        makeErrorTurnResult(turn.lastError || "Droid turn failed.", {
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
    }
  }
  flushThinking(turn) {
    const text = turn.thinkingBuffer.trim();
    turn.thinkingBuffer = "";
    if (!text) return;
    if (turn.emittedThinking.has(text)) return;
    turn.emittedThinking.add(text);
    turn.job.addEvent("thinking", "Thinking", text);
  }
  flushStreamText(turn) {
    const text = turn.streamText.trim();
    turn.streamText = "";
    if (!text) return;
    if (turn.emittedMessages.has(text)) return;
    turn.emittedMessages.add(text);
    turn.finalMessage = text;
    turn.job.addEvent("message", "Assistant message", text);
    turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  handleThinking(turn, payload, kind) {
    const text = firstString8(
      payload.delta,
      payload.text,
      payload.thinking,
      payload.thought
    ) || contentToText(payload.content ?? payload.message ?? "").trim();
    if (!text) return;
    turn.job.markFirstToken?.();
    const isDelta = kind.includes("delta") || payload.delta !== void 0;
    if (isDelta) {
      turn.thinkingBuffer += text;
      turn.job.updateActivity(
        `Thinking: ${turn.thinkingBuffer.replace(/\s+/g, " ").trim().slice(0, 120)}`
      );
      return;
    }
    this.flushThinking(turn);
    if (!turn.emittedThinking.has(text)) {
      turn.emittedThinking.add(text);
      turn.job.addEvent("thinking", "Thinking", text);
    }
    turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }
  handleAssistantText(turn, payload, kind) {
    const raw = payload.delta ?? payload.text ?? payload.content ?? payload.message ?? payload.result;
    let text = "";
    if (typeof raw === "string") text = raw;
    else if (raw !== void 0 && raw !== null) text = contentToText(raw);
    if (!text.trim()) return;
    turn.job.markFirstToken?.();
    const isDelta = kind.includes("delta") || payload.delta !== void 0 || kind.includes("chunk");
    if (isDelta) {
      turn.streamText += text;
      turn.job.updateActivity(
        `Writing: ${turn.streamText.replace(/\s+/g, " ").trim().slice(0, 120)}`
      );
      return;
    }
    this.flushThinking(turn);
    const combined = turn.streamText ? `${turn.streamText}${text}` : text.trim();
    turn.streamText = "";
    if (!turn.emittedMessages.has(combined)) {
      turn.emittedMessages.add(combined);
      turn.finalMessage = combined;
      turn.job.addEvent("message", "Assistant message", combined);
      turn.job.updateActivity(`Message: ${combined.slice(0, 120)}`);
    }
  }
  handleToolCall(turn, payload) {
    this.flushThinking(turn);
    turn.job.markGenerationEnd?.();
    const name = firstString8(
      payload.toolName,
      payload.tool_name,
      payload.name,
      asRecord8(payload.tool).name,
      payload.tool,
      "tool"
    );
    const id = firstString8(
      payload.toolCallId,
      payload.tool_call_id,
      payload.call_id,
      payload.id
    );
    if (id) turn.toolNames.set(id, name);
    const args = payload.parameters ?? payload.arguments ?? payload.args ?? payload.input ?? {};
    turn.job.addEvent(
      "tool_call",
      `Tool call: ${name}`,
      typeof args === "string" ? args : formatToolArgs(args)
    );
    turn.job.updateActivity(`Calling tool: ${name}`);
  }
  handleToolResult(turn, payload) {
    this.flushThinking(turn);
    const id = firstString8(
      payload.toolCallId,
      payload.tool_call_id,
      payload.tool_use_id,
      payload.call_id,
      payload.id
    );
    const name = firstString8(
      payload.toolName,
      payload.tool_name,
      payload.name,
      id ? turn.toolNames.get(id) : void 0,
      "tool"
    );
    const isError = payload.isError === true || payload.is_error === true || payload.success === false || firstString8(payload.status).toLowerCase() === "failed" || firstString8(payload.status).toLowerCase() === "error";
    const key = id || `${name}:${contentToText(payload.result ?? payload.output ?? payload.value ?? "")}`;
    if (turn.seenToolResults.has(key)) return;
    turn.seenToolResults.add(key);
    const raw = payload.value ?? payload.result ?? payload.output ?? payload.content ?? payload.error;
    const text = contentToText(raw ?? "").trim() || (isError ? "Tool returned an error." : "Tool completed.");
    turn.job.addEvent(
      "tool_result",
      `${isError ? "Tool error" : "Tool result"}: ${name}`,
      text
    );
    turn.job.updateActivity(
      isError ? `Tool failed: ${name}` : `Tool finished: ${name}`
    );
    turn.job.markGenerationStart?.();
  }
  finishFromCompletion(turn, payload) {
    this.flushThinking(turn);
    const finalRaw = payload.finalText ?? payload.result ?? payload.text ?? payload.message ?? payload.summary;
    let text = "";
    if (typeof finalRaw === "string") text = finalRaw.trim();
    else if (finalRaw !== void 0 && finalRaw !== null) {
      text = contentToText(finalRaw).trim();
    }
    if (text && !turn.emittedMessages.has(text)) {
      turn.emittedMessages.add(text);
      turn.finalMessage = text;
      turn.job.addEvent("message", "Assistant message", text);
    }
    this.flushStreamText(turn);
    const error = turn.lastError.trim();
    this.finishTurn(turn, {
      finalOutput: turn.finalMessage || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: turn.accepted,
      usage: turn.usage
    });
  }
  finishTurn(turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
      }
    }
    turn.settleWaiters.clear();
  }
  handleExit(code, signal) {
    const detail = this.stdio.spawnError?.message || this.stdio.stderrText.trim().slice(-2e3) || `Droid JSON-RPC process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.accepted && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: code ?? 1
        })
      );
    }
  }
  async ensureHandshake(job, prep) {
    if (this.handshakeDone) {
      if (this.sessionIdValue) job.setSessionId(this.sessionIdValue);
      return;
    }
    if (!this.isAlive()) throw new Error(this.deadMessage());
    const params = {};
    let result;
    if (prep.resumeSessionId) {
      params.sessionId = prep.resumeSessionId;
      params.cwd = prep.cwd;
      result = await this.request("droid.load_session", params);
    } else {
      params.cwd = prep.cwd;
      if (prep.model && prep.model !== "default") params.model = prep.model;
      if (prep.reasoning_effort) params.reasoningEffort = prep.reasoning_effort;
      result = await this.request("droid.initialize_session", params);
    }
    const resultRec = asRecord8(result);
    const sessionRec = asRecord8(resultRec.session);
    const sessionId = firstString8(
      resultRec.sessionId,
      resultRec.session_id,
      sessionRec.id,
      prep.resumeSessionId ?? void 0
    );
    if (!sessionId) {
      throw new Error("Droid session did not return a sessionId.");
    }
    this.sessionIdValue = sessionId;
    job.setSessionId(sessionId);
    this.handshakeDone = true;
  }
  async runTurn(job, prep) {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.handshakeDone
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    if (!this.initialized) {
      this.initialized = true;
      this.cwd = prep.cwd;
      this.sandbox = prep.sandbox;
      this.model = prep.model;
      this.effort = prep.reasoning_effort ?? null;
    }
    try {
      await this.ensureHandshake(job, prep);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (job.cancelled || job.cancelSignal?.aborted) {
        return {
          finalOutput: null,
          error: "Cancelled.",
          isError: true,
          exitCode: 1,
          preTurnFailure: false,
          turnAccepted: false
        };
      }
      return makeErrorTurnResult(detail, {
        preTurnFailure: true,
        handshakeFailed: true
      });
    }
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    const tracker = trackTurnActivity(job);
    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    const turn = {
      job,
      prep,
      tracker,
      resolve: resolveTurn,
      settleWaiters: /* @__PURE__ */ new Set(),
      settled: false,
      accepted: false,
      requestId: null,
      finalMessage: "",
      streamText: "",
      thinkingBuffer: "",
      lastError: "",
      emittedErrors: /* @__PURE__ */ new Set(),
      usage: null,
      toolNames: /* @__PURE__ */ new Map(),
      seenToolResults: /* @__PURE__ */ new Set(),
      emittedMessages: /* @__PURE__ */ new Set(),
      emittedThinking: /* @__PURE__ */ new Set()
    };
    this.activeTurn = turn;
    const requestId = this.nextId++;
    turn.requestId = requestId;
    void this.requestWithId(requestId, "droid.add_user_message", {
      sessionId: this.sessionIdValue,
      text: prep.prompt,
      message: prep.prompt
    }).then((result) => {
      if (turn.settled) return;
      turn.accepted = true;
      if (typeof result === "string") {
        this.finishFromCompletion(turn, { finalText: result });
        return;
      }
      const resultRec = asRecord8(result);
      if (typeof resultRec.text === "string" || typeof resultRec.finalText === "string" || typeof resultRec.message === "string" || typeof resultRec.result === "string" || typeof resultRec.content === "string") {
        this.finishFromCompletion(turn, resultRec);
      } else {
        this.finishFromCompletion(turn, {});
      }
    }).catch((error) => {
      if (turn.settled) return;
      const detail = error instanceof Error ? error.message : String(error);
      const hasRpcCode = typeof error === "object" && error !== null && typeof error.code === "number";
      const preTurnFailure = !hasRpcCode && !turn.accepted && !turn.tracker.activityEmitted();
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.accepted,
          exitCode: 1
        })
      );
    });
    return promise;
  }
  async steerLive(prompt) {
    const turn = this.activeTurn;
    if (!this.isAlive() || !turn || turn.settled) return false;
    const id = this.nextId++;
    return this.writeMessage({
      type: "request",
      id,
      method: "droid.add_user_message",
      params: {
        sessionId: this.sessionIdValue,
        text: prompt,
        message: prompt
      }
    });
  }
  async interruptTurn(options) {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    void this.request("droid.interrupt_session", {
      sessionId: this.sessionIdValue
    }).catch(() => {
    });
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS4;
    return await new Promise((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = () => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }
  async close(timeoutMs = 2500) {
    if (!this.closed) {
      this.closed = true;
      const detail = "Droid JSON-RPC session closed.";
      for (const [id, entry] of [...this.pending.entries()]) {
        this.pending.delete(id);
        entry.reject(new Error(detail));
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure = !turn.accepted && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            preTurnFailure,
            turnAccepted: turn.accepted
          })
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
};

// mcp-server/src/bidirectional/acp-persistent.ts
var MAX_THOUGHT_BUFFER_BYTES2 = 64 * 1024;
var MAX_STREAM_BUFFER_BYTES2 = 2 * 1024 * 1024;
var MAX_TRACKED_TOOLS2 = 2e3;
var INTERRUPT_WAIT_MS5 = 1500;
function sliceToByteLimit2(text, maxBytes) {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}
function appendBoundedText2(current, addition, maxBytes) {
  if (!addition) return { value: current, truncated: false };
  const currentBytes = Buffer.byteLength(current, "utf8");
  if (currentBytes >= maxBytes) {
    return { value: current, truncated: true };
  }
  const remaining = maxBytes - currentBytes;
  if (Buffer.byteLength(addition, "utf8") <= remaining) {
    return { value: current + addition, truncated: false };
  }
  return {
    value: current + sliceToByteLimit2(addition, remaining),
    truncated: true
  };
}
function chunkText2(value) {
  if (typeof value === "string") return value;
  if (value === void 0 || value === null) return "";
  return contentToText(value);
}
function toolOutputText2(value) {
  if (value === void 0 || value === null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return contentToText(value);
  if (isPlainObject2(value)) {
    if (value.text !== void 0 || value.content !== void 0 || value.output !== void 0) {
      return contentToText(value);
    }
    return formatToolArgs(value);
  }
  return contentToText(value);
}
var AcpPersistentSession = class {
  protocol = "acp";
  supportsLiveSteer = false;
  stdio;
  cwd;
  sandbox = null;
  model = "";
  sessionIdValue = null;
  setupDone = false;
  replayingHistory = false;
  closed = false;
  nextId = 1;
  toolCallSeq = 0;
  toolNames = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  activeTurn = null;
  constructor(options) {
    this.cwd = options.cwd;
    this.stdio = new StdioChild(options.command, {
      cwd: options.cwd,
      env: options.env,
      protocol: "acp"
    });
    this.stdio.onLine = (line) => this.handleLine(line);
    this.stdio.onExit = (code, signal) => this.handleExit(code, signal);
  }
  get child() {
    return this.stdio.child;
  }
  get sessionId() {
    return this.sessionIdValue;
  }
  isAlive() {
    return !this.closed && this.stdio.isAlive();
  }
  canReuseFor(prep) {
    if (!this.isAlive()) return false;
    if (!this.setupDone || !this.sessionIdValue) return false;
    if (prep.cwd !== this.cwd) return false;
    const requestedModel = prep.model.trim();
    const wantsDefault = !requestedModel || requestedModel.toLowerCase() === "default";
    if (wantsDefault && this.model !== "") {
      return false;
    }
    if (prep.resumeSessionId && prep.resumeSessionId !== this.sessionIdValue) {
      return false;
    }
    return true;
  }
  deadMessage() {
    if (this.stdio.spawnError) return this.stdio.spawnError.message;
    const stderr = this.stdio.stderrText.trim();
    if (stderr) return stderr.slice(-2e3);
    if (this.stdio.exited) {
      const code = this.stdio.exitCode;
      const signal = this.stdio.exitSignal;
      return `ACP process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    }
    return "ACP process is not available.";
  }
  requestWithId(id, method, params) {
    return new Promise((resolve, reject) => {
      if (!this.isAlive()) {
        reject(new Error(this.deadMessage()));
        return;
      }
      this.pending.set(String(id), { resolve, reject });
      const ok = this.stdio.writeJson({
        jsonrpc: "2.0",
        id,
        method,
        params
      });
      if (!ok) {
        this.pending.delete(String(id));
        reject(new Error(`Failed to write ACP request '${method}'.`));
      }
    });
  }
  request(method, params) {
    const id = this.nextId++;
    return this.requestWithId(id, method, params);
  }
  handleResponse(msg) {
    const rawId = msg.id;
    if (rawId === void 0 || rawId === null) return;
    const id = String(rawId);
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (msg.error !== void 0 && msg.error !== null) {
      const errorRecord = asRecord8(msg.error);
      const detail = extractErrorDetail(msg.error) || "ACP error.";
      const error = new Error(detail);
      if (errorRecord.code !== void 0) {
        error.code = errorRecord.code;
      }
      entry.reject(error);
      return;
    }
    entry.resolve(msg.result !== void 0 ? msg.result : msg);
  }
  handleLine(line) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainObject2(parsed)) return;
    const msg = parsed;
    const method = typeof msg.method === "string" ? msg.method : "";
    const hasId = msg.id !== void 0 && msg.id !== null;
    if (method && hasId) {
      this.handleReverseRequest(msg, method);
      return;
    }
    if (hasId) {
      this.handleResponse(msg);
      return;
    }
    if (method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }
  handleReverseRequest(msg, method) {
    if (method === "session/request_permission") {
      const params = asRecord8(msg.params);
      const turn = this.activeTurn;
      const turnActive = Boolean(turn && !turn.settled);
      const sandbox = turnActive ? turn.prep.sandbox ?? this.sandbox ?? "read-only" : "read-only";
      const cwd = turnActive ? turn.prep.cwd ?? this.cwd : this.cwd;
      const decision = turnActive ? chooseAcpPermissionOption(params, sandbox, cwd) : { outcome: "cancelled" };
      this.stdio.writeJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: { outcome: decision }
      });
      return;
    }
    this.stdio.writeJson({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32601,
        message: "Method not supported by client"
      }
    });
  }
  ingestTurnUsage(turn, raw) {
    const normalized = normalizeUsage(raw);
    if (!normalized) return;
    turn.usage = mergeUsage(turn.usage, normalized);
    if (turn.usage) turn.job.setUsage?.(turn.usage);
  }
  flushThought(turn) {
    const text = turn.thoughtBuffer.trim();
    turn.thoughtBuffer = "";
    if (!text) return;
    turn.job.addEvent("thinking", "Thinking", text);
    turn.job.updateActivity(`Thinking: ${text.slice(0, 120)}`);
  }
  flushMessage(turn) {
    const text = turn.streamText.trim();
    turn.streamText = "";
    if (!text || text === turn.lastEmittedMessage) return;
    turn.lastEmittedMessage = text;
    turn.job.addEvent("message", "Assistant message", text);
    turn.job.updateActivity(`Message: ${text.slice(0, 120)}`);
  }
  notifyBufferTruncation(turn) {
    if (turn.bufferTruncationNotified) return;
    turn.bufferTruncationNotified = true;
    const detail = "ACP output exceeded buffer limits; further text was truncated.";
    turn.job.addEvent("status", "ACP output truncated", detail);
    turn.job.updateActivity(detail);
  }
  setToolName(id, name) {
    if (!this.toolNames.has(id) && this.toolNames.size >= MAX_TRACKED_TOOLS2) {
      const oldest = this.toolNames.keys().next().value;
      if (oldest !== void 0) this.toolNames.delete(oldest);
    }
    this.toolNames.set(id, name);
  }
  markToolResultSeen(turn, key) {
    if (turn.seenToolResults.has(key)) return false;
    if (turn.seenToolResults.size >= MAX_TRACKED_TOOLS2) {
      const oldest = turn.seenToolResults.values().next().value;
      if (oldest !== void 0) turn.seenToolResults.delete(oldest);
    }
    turn.seenToolResults.add(key);
    return true;
  }
  handleSessionUpdate(rawParams) {
    const turn = this.activeTurn;
    if (!turn || turn.settled || !turn.promptSent) return;
    if (this.replayingHistory) return;
    const params = isPlainObject2(rawParams) ? rawParams : {};
    const update = isPlainObject2(params.update) ? params.update : params;
    const kindRaw = update.sessionUpdate ?? update.type ?? "";
    const kind = typeof kindRaw === "string" ? kindRaw : "";
    if (isPlainObject2(update.usage)) {
      this.ingestTurnUsage(turn, update.usage);
    }
    if (kind === "agent_thought_chunk" || kind === "thought") {
      const text = chunkText2(update.content ?? update.text);
      if (text) {
        turn.job.markFirstToken?.();
        const appended = appendBoundedText2(
          turn.thoughtBuffer,
          text,
          MAX_THOUGHT_BUFFER_BYTES2
        );
        turn.thoughtBuffer = appended.value;
        if (appended.truncated) this.notifyBufferTruncation(turn);
        turn.job.updateActivity("Thinking...");
      }
      return;
    }
    if (kind === "agent_message_chunk" || kind === "textDelta") {
      const text = chunkText2(update.content ?? update.text);
      if (!text) return;
      turn.job.markFirstToken?.();
      this.flushThought(turn);
      const streamAppended = appendBoundedText2(
        turn.streamText,
        text,
        MAX_STREAM_BUFFER_BYTES2
      );
      turn.streamText = streamAppended.value;
      const fullAppended = appendBoundedText2(
        turn.fullText,
        text,
        MAX_STREAM_BUFFER_BYTES2
      );
      turn.fullText = fullAppended.value;
      if (streamAppended.truncated || fullAppended.truncated) {
        this.notifyBufferTruncation(turn);
      }
      turn.job.updateActivity(
        `Writing: ${turn.streamText.trim().slice(0, 120)}`
      );
      return;
    }
    if (kind === "tool_call") {
      this.flushThought(turn);
      this.flushMessage(turn);
      const rawName = update.kind ?? update.name ?? update.title ?? "tool";
      const name = typeof rawName === "string" && rawName.trim() ? rawName : "tool";
      const rawId = update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
      const id = typeof rawId === "string" && rawId.trim() ? rawId : String(rawId ?? `tool-${++this.toolCallSeq}`);
      this.setToolName(id, name);
      let payload = {};
      if (typeof update.title === "string" && update.title.trim()) {
        payload.title = update.title;
      }
      const rawInput = update.rawInput;
      if (isPlainObject2(rawInput)) {
        payload = { ...payload, ...rawInput };
      } else if (rawInput !== void 0) {
        payload = { ...payload, input: rawInput };
      }
      turn.job.markGenerationEnd?.();
      turn.job.addEvent(
        "tool_call",
        `Tool call: ${name}`,
        formatToolArgs(payload)
      );
      turn.job.updateActivity(`Calling tool: ${name}`);
      return;
    }
    if (kind === "tool_call_update") {
      const statusRaw = update.status;
      const status = typeof statusRaw === "string" ? statusRaw.toLowerCase() : "";
      const terminal = status === "completed" || status === "failed" || status === "error";
      const rawOutput = update.rawOutput ?? update.content ?? update.output ?? update.result;
      if (!terminal && (rawOutput === void 0 || status === "in_progress")) {
        return;
      }
      if (!terminal && rawOutput === void 0) return;
      const rawId = update.toolCallId ?? update.tool_call_id ?? update.id ?? update.callId;
      const id = typeof rawId === "string" && rawId.trim() ? rawId : rawId !== void 0 && rawId !== null ? String(rawId) : "";
      const mappedName = id ? this.toolNames.get(id) : void 0;
      const fallbackName = typeof update.kind === "string" && update.kind || typeof update.name === "string" && update.name || typeof update.title === "string" && update.title || "tool";
      const resolvedName = mappedName || fallbackName;
      const dedupeKey = id || resolvedName;
      if (!this.markToolResultSeen(turn, dedupeKey)) return;
      const isError = status === "failed" || status === "error";
      const explicitError = update.error !== void 0 ? contentToText(update.error) : "";
      const text = toolOutputText2(rawOutput) || explicitError || (isError ? "Tool returned an error." : "Tool completed.");
      turn.job.addEvent(
        "tool_result",
        `${isError ? "Tool error" : "Tool result"}: ${resolvedName}`,
        text
      );
      turn.job.updateActivity(
        isError ? `Tool failed: ${resolvedName}` : `Tool finished: ${resolvedName}`
      );
      turn.job.markGenerationStart?.();
      return;
    }
    if (kind === "usage_update") {
      this.ingestTurnUsage(turn, update.usage ?? update.tokens ?? update);
    }
  }
  setTurnError(turn, detail) {
    const normalized = detail.trim();
    if (!normalized || normalized === turn.error) return;
    turn.error = normalized;
    turn.job.addEvent("error", "ACP error", normalized);
    turn.job.updateActivity(`Error: ${normalized}`);
  }
  finishTurn(turn, result) {
    if (turn.settled) return;
    turn.settled = true;
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.resolve(result);
    for (const waiter of [...turn.settleWaiters]) {
      try {
        waiter();
      } catch {
      }
    }
    turn.settleWaiters.clear();
  }
  handlePromptResult(turn, rawResult) {
    turn.job.markGenerationEnd?.();
    const result = isPlainObject2(rawResult) ? rawResult : {};
    if (result.usage !== void 0) this.ingestTurnUsage(turn, result.usage);
    this.flushThought(turn);
    this.flushMessage(turn);
    const text = turn.fullText.trim();
    if (text) turn.finalMessage = text;
    const stopReason = typeof result.stopReason === "string" ? result.stopReason : void 0;
    const normalizedStop = stopReason?.trim().toLowerCase() ?? "";
    if (normalizedStop === "refusal") {
      this.setTurnError(turn, "ACP agent refused the request.");
    } else if (normalizedStop === "cancelled" || normalizedStop === "canceled") {
      this.setTurnError(turn, "ACP prompt cancelled.");
    } else if (normalizedStop && normalizedStop !== "end_turn" && normalizedStop !== "stop_sequence" && normalizedStop !== "completed" && normalizedStop !== "stop") {
      this.setTurnError(
        turn,
        `ACP prompt ended with non-success stopReason '${stopReason}'.`
      );
    }
    const error = turn.error.trim();
    this.finishTurn(turn, {
      finalOutput: turn.finalMessage.trim() || null,
      error: error || null,
      isError: Boolean(error),
      exitCode: error ? 1 : 0,
      turnAccepted: true,
      usage: turn.usage
    });
  }
  handleExit(code, signal) {
    const detail = this.stdio.spawnError?.message || this.stdio.stderrText.trim().slice(-2e3) || `ACP process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""}).`;
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      entry.reject(new Error(detail));
    }
    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      const hadActivity = turn.tracker.activityEmitted();
      const preTurnFailure = !turn.promptSent && !hadActivity;
      this.finishTurn(
        turn,
        makeErrorTurnResult(detail, {
          preTurnFailure,
          turnAccepted: turn.promptSent,
          exitCode: code ?? 1
        })
      );
    }
  }
  isMethodNotFound(error) {
    if (!error || typeof error !== "object") return false;
    const code = error.code;
    return code === -32601 || code === "-32601";
  }
  async applyModel(model, job, initial) {
    const trimmed = model.trim();
    const shouldSet = Boolean(trimmed) && trimmed.toLowerCase() !== "default";
    const nextModel = shouldSet ? trimmed : "";
    if (!initial && nextModel === this.model) return;
    if (!shouldSet) {
      this.model = "";
      return;
    }
    try {
      await this.request("session/set_model", {
        sessionId: this.sessionIdValue,
        modelId: trimmed
      });
      this.model = nextModel;
    } catch (error) {
      if (this.isMethodNotFound(error)) {
        const detail = "ACP agent does not support session/set_model (-32601); using the agent default model.";
        job.addEvent("status", "ACP model selection", detail);
        job.updateActivity(detail);
        this.model = nextModel;
        return;
      }
      throw error;
    }
  }
  async ensureSession(job, prep) {
    if (this.setupDone && this.sessionIdValue) {
      job.setSessionId(this.sessionIdValue);
      return;
    }
    if (!this.isAlive()) throw new Error(this.deadMessage());
    const initResult = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      },
      clientInfo: {
        name: "harnesses-orchestrator",
        version: SERVER_INFO.version
      }
    });
    const initRec = isPlainObject2(initResult) ? initResult : {};
    const agentCapabilities = isPlainObject2(initRec.agentCapabilities) ? initRec.agentCapabilities : {};
    if (prep.resumeSessionId && agentCapabilities.loadSession === false) {
      throw new Error("ACP agent does not advertise session/load capability.");
    }
    let sessionResult;
    if (prep.resumeSessionId) {
      this.replayingHistory = true;
      try {
        sessionResult = await this.request("session/load", {
          sessionId: prep.resumeSessionId,
          cwd: prep.cwd,
          mcpServers: []
        });
      } finally {
        this.replayingHistory = false;
      }
    } else {
      sessionResult = await this.request("session/new", {
        cwd: prep.cwd,
        mcpServers: []
      });
    }
    const sessionRec = isPlainObject2(sessionResult) ? sessionResult : {};
    const candidate = typeof sessionRec.sessionId === "string" && sessionRec.sessionId.trim() ? sessionRec.sessionId.trim() : prep.resumeSessionId ?? null;
    if (!candidate) {
      throw new Error("ACP session did not return a sessionId.");
    }
    this.sessionIdValue = candidate;
    this.cwd = prep.cwd;
    job.setSessionId(candidate);
    job.updateActivity(`Session ${candidate}`);
    this.setupDone = true;
    await this.applyModel(prep.model, job, true);
  }
  async runTurn(job, prep) {
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), {
        preTurnFailure: true,
        handshakeFailed: !this.setupDone
      });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    this.sandbox = prep.sandbox;
    this.cwd = prep.cwd;
    try {
      await this.ensureSession(job, prep);
      if (this.setupDone) {
        await this.applyModel(prep.model, job, false);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (job.cancelled || job.cancelSignal?.aborted) {
        return {
          finalOutput: null,
          error: "Cancelled.",
          isError: true,
          exitCode: 1,
          preTurnFailure: false,
          turnAccepted: false
        };
      }
      return makeErrorTurnResult(detail, {
        preTurnFailure: true,
        handshakeFailed: true
      });
    }
    if (!this.sessionIdValue) {
      return makeErrorTurnResult("ACP session is not initialized.", {
        preTurnFailure: true,
        handshakeFailed: true
      });
    }
    if (this.closed || !this.stdio.isAlive()) {
      return makeErrorTurnResult(this.deadMessage(), { preTurnFailure: true });
    }
    if (job.cancelled || job.cancelSignal?.aborted) {
      return {
        finalOutput: null,
        error: "Cancelled.",
        isError: true,
        exitCode: 1,
        preTurnFailure: false,
        turnAccepted: false
      };
    }
    const tracker = trackTurnActivity(job);
    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    const promptId = this.nextId++;
    const turn = {
      job,
      prep,
      tracker,
      resolve: resolveTurn,
      settleWaiters: /* @__PURE__ */ new Set(),
      settled: false,
      promptId,
      promptSent: false,
      thoughtBuffer: "",
      streamText: "",
      fullText: "",
      finalMessage: "",
      error: "",
      usage: null,
      bufferTruncationNotified: false,
      lastEmittedMessage: "",
      seenToolResults: /* @__PURE__ */ new Set()
    };
    this.activeTurn = turn;
    turn.promptSent = true;
    try {
      const result = await this.requestWithId(promptId, "session/prompt", {
        sessionId: this.sessionIdValue,
        prompt: [{ type: "text", text: prep.prompt }]
      });
      if (turn.settled) return promise;
      this.handlePromptResult(turn, result);
      return promise;
    } catch (error) {
      if (turn.settled) return promise;
      const detail = error instanceof Error ? error.message : String(error);
      this.setTurnError(turn, detail || "ACP prompt failed.");
      turn.job.markGenerationEnd?.();
      this.flushThought(turn);
      this.flushMessage(turn);
      const text = turn.fullText.trim();
      if (text) turn.finalMessage = text;
      const errorText2 = turn.error.trim();
      this.finishTurn(turn, {
        finalOutput: turn.finalMessage.trim() || null,
        error: errorText2 || "ACP prompt failed.",
        isError: true,
        exitCode: 1,
        turnAccepted: true,
        usage: turn.usage
      });
      return promise;
    }
  }
  async steerLive(_prompt) {
    return false;
  }
  async interruptTurn(options) {
    if (this.closed) return false;
    const turn = this.activeTurn;
    if (!turn || turn.settled) return true;
    if (!this.sessionIdValue) return false;
    this.stdio.writeJson({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: this.sessionIdValue }
    });
    const waitMs = options?.preserveSession === false ? 40 : INTERRUPT_WAIT_MS5;
    return await new Promise((resolve) => {
      if (turn.settled) {
        resolve(true);
        return;
      }
      let settled = false;
      let timer;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (timer !== void 0) clearTimeout(timer);
        turn.settleWaiters.delete(onSettled);
        resolve(value);
      };
      const onSettled = () => done(true);
      turn.settleWaiters.add(onSettled);
      timer = setTimeout(() => done(turn.settled), waitMs);
      timer.unref?.();
    });
  }
  async close(timeoutMs = 2500) {
    if (!this.closed) {
      this.closed = true;
      const detail = "ACP session closed.";
      for (const [id, entry] of [...this.pending.entries()]) {
        this.pending.delete(id);
        entry.reject(new Error(detail));
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        const preTurnFailure = !turn.promptSent && !turn.tracker.activityEmitted();
        this.finishTurn(
          turn,
          makeErrorTurnResult(detail, {
            preTurnFailure,
            turnAccepted: turn.promptSent
          })
        );
      }
    }
    await this.stdio.close(timeoutMs);
  }
};

// mcp-server/src/bidirectional/pool.ts
async function safeClose(session, timeoutMs = 2500) {
  if (!session) return;
  try {
    await session.close(timeoutMs);
  } catch {
  }
}
var LiveSessionPool = class {
  maxIdleSessions;
  idle = /* @__PURE__ */ new Map();
  observedSessions = /* @__PURE__ */ new WeakSet();
  constructor(options) {
    this.maxIdleSessions = Math.max(1, options?.maxIdleSessions ?? 16);
  }
  get size() {
    return this.idle.size;
  }
  keyFor(harnessId, sessionId) {
    return `${harnessId}::${sessionId}`;
  }
  observeExit(session) {
    if (this.observedSessions.has(session)) return;
    this.observedSessions.add(session);
    const remove = () => {
      for (const [key, entry] of [...this.idle.entries()]) {
        if (entry.session === session) this.idle.delete(key);
      }
    };
    try {
      session.child.on("exit", remove);
      session.child.on("close", remove);
    } catch {
    }
  }
  checkout(harnessId, sessionId) {
    if (!harnessId || !sessionId) return null;
    const key = this.keyFor(harnessId, sessionId);
    const entry = this.idle.get(key);
    if (!entry) return null;
    this.idle.delete(key);
    if (!entry.session.isAlive()) {
      void safeClose(entry.session);
      return null;
    }
    return entry.session;
  }
  async checkin(harnessId, sessionId, session) {
    const trimmedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!harnessId || !trimmedSessionId || !session || !session.isAlive()) {
      await safeClose(session);
      return;
    }
    const key = this.keyFor(harnessId, trimmedSessionId);
    const toClose = [];
    const existing = this.idle.get(key);
    if (existing) {
      this.idle.delete(key);
      if (existing.session !== session) {
        toClose.push(existing.session);
      }
    }
    this.idle.set(key, {
      key,
      harnessId,
      sessionId: trimmedSessionId,
      session
    });
    this.observeExit(session);
    while (this.idle.size > this.maxIdleSessions) {
      const oldest = this.idle.values().next().value;
      if (!oldest) break;
      this.idle.delete(oldest.key);
      if (oldest.session === session && this.idle.size === 0) {
        this.idle.set(key, {
          key,
          harnessId,
          sessionId: trimmedSessionId,
          session
        });
        break;
      }
      toClose.push(oldest.session);
    }
    if (toClose.length > 0) {
      await Promise.all(toClose.map((displaced) => safeClose(displaced)));
    }
  }
  async evict(harnessId, sessionId) {
    if (!harnessId || !sessionId) return;
    const key = this.keyFor(harnessId, sessionId);
    const entry = this.idle.get(key);
    if (!entry) return;
    this.idle.delete(key);
    await safeClose(entry.session);
  }
  async evictBySessionId(sessionId) {
    if (!sessionId) return;
    const matches = [];
    for (const [key, entry] of [...this.idle.entries()]) {
      if (entry.sessionId === sessionId) {
        this.idle.delete(key);
        matches.push(entry);
      }
    }
    await Promise.all(matches.map((entry) => safeClose(entry.session)));
  }
  async closeAll(timeoutMs = 2500) {
    const entries = [...this.idle.values()];
    this.idle.clear();
    await Promise.all(
      entries.map((entry) => safeClose(entry.session, timeoutMs))
    );
  }
};
function createLiveBidirectionalSession(protocol, options) {
  switch (protocol) {
    case "pi-rpc":
      return new PiRpcSession(options);
    case "codex-app-server":
      return new CodexAppServerSession(options);
    case "claude-stream-json":
    case "qwen-stream-json":
    case "amp-stream-json":
      return new StreamJsonSession({
        ...options,
        protocol
      });
    case "droid-jsonrpc":
      return new DroidJsonRpcSession(options);
    case "acp":
      return new AcpPersistentSession(options);
    default: {
      const exhaustive = protocol;
      throw new Error(
        `Unsupported bidirectional protocol: ${String(exhaustive)}`
      );
    }
  }
}
function errorText(error) {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
function buildFallbackResult(options, reason) {
  const { prep, spec } = options;
  if (!spec.allowOneShotFallback) {
    return {
      kind: "completed",
      outcome: {
        finalOutput: null,
        error: reason || "Bidirectional session failed before turn start.",
        isError: true,
        exitCode: 1,
        transport: spec.protocol
      }
    };
  }
  try {
    spec.validateOneShotFallback?.();
  } catch (error) {
    return {
      kind: "completed",
      outcome: {
        finalOutput: null,
        error: errorText(error),
        isError: true,
        exitCode: 1,
        transport: spec.protocol
      }
    };
  }
  markBidirectionalUnsupported(prep.backend, spec.resolvedPath);
  return {
    kind: "fallback_oneshot",
    reason: reason || "Bidirectional session failed before turn start."
  };
}
function safePreserveOnAbort(options) {
  try {
    return options.preserveSessionOnAbort?.() === true;
  } catch {
    return false;
  }
}
async function runBidirectionalTurn(options) {
  const { job, prep, spec, env } = options;
  const cancelSignal = job.cancelSignal;
  if (job.cancelled || cancelSignal?.aborted) {
    const error2 = job.error ?? "Cancelled.";
    job.error = error2;
    return {
      kind: "completed",
      outcome: {
        finalOutput: job.final_output ?? null,
        error: error2,
        isError: true,
        exitCode: null,
        transport: spec.protocol
      }
    };
  }
  let session = null;
  const pool = options.sessionPool ?? null;
  const checkoutCapable = pool && typeof pool.checkout === "function" ? pool : null;
  if (checkoutCapable && prep.resumeSessionId) {
    const candidate = checkoutCapable.checkout(
      prep.harness_id,
      prep.resumeSessionId
    );
    if (candidate) {
      if (candidate.isAlive() && candidate.canReuseFor(prep)) {
        session = candidate;
        if (session.sessionId) {
          job.setSessionId(session.sessionId);
        }
      } else {
        await safeClose(candidate);
      }
    }
  }
  if (!session) {
    try {
      const command = spec.createCommand();
      session = createLiveBidirectionalSession(spec.protocol, {
        command,
        cwd: prep.cwd,
        env
      });
    } catch (error2) {
      return buildFallbackResult(options, errorText(error2));
    }
  }
  job.setChild(session.child);
  const turnHandle = {
    protocol: spec.protocol,
    supportsLiveSteer: session.supportsLiveSteer,
    steerLive: (prompt) => session.steerLive(prompt),
    interruptTurn: (opts) => session.interruptTurn(opts)
  };
  job.setLiveTurnHandle?.(turnHandle);
  let cancelTeardownPromise = null;
  let abortHandled = false;
  const onAbort = () => {
    if (abortHandled || !session) return;
    abortHandled = true;
    const activeSession = session;
    if (safePreserveOnAbort(options)) {
      void activeSession.interruptTurn({ preserveSession: true }).then((settled) => {
        if (!settled) return safeClose(activeSession);
        return void 0;
      }).catch(() => safeClose(activeSession));
    } else {
      cancelTeardownPromise = activeSession.interruptTurn({ preserveSession: false }).catch(() => false).then(() => {
        const closing = safeClose(activeSession);
        return Promise.race([
          closing,
          new Promise((resolve) => {
            const t = setTimeout(resolve, 150);
            t.unref?.();
          })
        ]);
      });
    }
  };
  if (cancelSignal) {
    if (cancelSignal.aborted) {
      onAbort();
    } else {
      cancelSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  const tracker = trackTurnActivity(job);
  let result;
  try {
    result = await session.runTurn(tracker.sink, prep);
  } catch (error2) {
    result = makeErrorTurnResult(errorText(error2), {
      preTurnFailure: !tracker.activityEmitted()
    });
  } finally {
    if (cancelSignal) {
      cancelSignal.removeEventListener("abort", onAbort);
    }
    job.setLiveTurnHandle?.(null);
    job.setChild(null);
  }
  const cancelledNow = Boolean(job.cancelled || cancelSignal?.aborted);
  const activityEmitted = tracker.activityEmitted() || result.turnAccepted === true;
  const shouldFallback = !cancelledNow && spec.allowOneShotFallback === true && result.preTurnFailure === true && !activityEmitted;
  if (shouldFallback) {
    await safeClose(session);
    return buildFallbackResult(
      options,
      result.error || "Bidirectional handshake failed before turn start."
    );
  }
  const error = cancelledNow ? job.error ?? "Cancelled." : result.error ?? (result.isError ? "Bidirectional turn failed." : null);
  const isError = Boolean(cancelledNow || result.isError || error);
  const finalOutput = result.finalOutput ?? job.final_output ?? null;
  const exitCode = result.exitCode ?? (isError ? 1 : 0);
  job.final_output = finalOutput;
  job.error = error;
  const cancelled = Boolean(job.cancelled || cancelSignal?.aborted);
  const preserveOnAbort = cancelled ? safePreserveOnAbort(options) : false;
  const checkinCapable = pool && typeof pool.checkin === "function" ? pool : null;
  const sessionId = session.sessionId?.trim() ?? "";
  const canReuse = Boolean(checkinCapable) && session.isAlive() && sessionId.length > 0 && (!cancelled || preserveOnAbort);
  if (canReuse && checkinCapable) {
    try {
      await checkinCapable.checkin(prep.harness_id, sessionId, session);
    } catch {
      await safeClose(session);
    }
  } else if (cancelled && !preserveOnAbort) {
    if (cancelTeardownPromise) {
      await cancelTeardownPromise;
    } else {
      const closing = safeClose(session);
      await Promise.race([
        closing,
        new Promise((resolve) => {
          const t = setTimeout(resolve, 150);
          t.unref?.();
        })
      ]);
    }
  } else {
    await safeClose(session);
  }
  return {
    kind: "completed",
    outcome: {
      finalOutput,
      error,
      isError,
      exitCode,
      transport: spec.protocol
    }
  };
}

// mcp-server/src/runner.ts
var PIPE_CLOSE_GRACE_MS = 500;
var ACP_DONE_GRACE_MS = 250;
var MAX_LINE_BYTES2 = 4 * 1024 * 1024;
var STRICT_TERMINAL_BACKENDS = /* @__PURE__ */ new Set([
  "claude",
  "codex",
  "pi",
  "dsh",
  "gemini"
]);
var activeTempDirs = /* @__PURE__ */ new Set();
var tempCleanupRegistered = false;
function registerTempDir(dir) {
  if (!dir) return;
  activeTempDirs.add(dir);
  if (!tempCleanupRegistered) {
    tempCleanupRegistered = true;
    process.once("exit", () => {
      for (const entry of activeTempDirs) {
        try {
          fs9.rmSync(entry, { recursive: true, force: true });
        } catch {
        }
      }
      activeTempDirs.clear();
    });
  }
}
function cleanupTempDir(dir) {
  if (!dir) return;
  activeTempDirs.delete(dir);
  try {
    fs9.rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}
function attachLineReader(stream, onLine, options = {}) {
  const decoder = new StringDecoder2("utf8");
  const maxBytes = options.maxLineBytes ?? MAX_LINE_BYTES2;
  let buffer = "";
  let droppingOversized = false;
  let overflowNotified = false;
  let ended = false;
  const emit = (raw) => {
    onLine(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
  };
  const drainLines = () => {
    for (; ; ) {
      const index = buffer.indexOf("\n");
      if (index === -1) {
        if (!droppingOversized && buffer.length > maxBytes) {
          droppingOversized = true;
          buffer = "";
          if (!overflowNotified) {
            overflowNotified = true;
            options.onOverflow?.();
          }
        } else if (droppingOversized) {
          buffer = "";
        }
        return;
      }
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (droppingOversized) {
        droppingOversized = false;
        continue;
      }
      emit(line);
    }
  };
  const flush = () => {
    if (ended) return;
    ended = true;
    buffer += decoder.end();
    drainLines();
    if (!droppingOversized && buffer.length > 0) {
      const rest = buffer;
      buffer = "";
      emit(rest);
    } else {
      buffer = "";
      droppingOversized = false;
    }
  };
  const onData = (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    drainLines();
  };
  const onEnd = () => {
    flush();
    options.onEnd?.();
  };
  stream.on("data", onData);
  stream.on("end", onEnd);
  return {
    flush,
    stop() {
      stream.off("data", onData);
      stream.off("end", onEnd);
    }
  };
}
function createParser(prep, job) {
  switch (prep.backend) {
    case "pi":
      return new PiStreamParser(job);
    case "codex":
      return new CodexStreamParser(job);
    case "claude":
      return new ClaudeStreamParser(job);
    case "gemini":
      return new GeminiStreamParser(job);
    case "opencode":
      return new OpenCodeStreamParser(job);
    case "dsh":
      return new DshStreamParser(job);
    case "copilot":
      return new CopilotStreamParser(job);
    case "cursor":
      return new CursorStreamParser(job);
    case "qwen":
      return new QwenStreamParser(job);
    case "kimi":
      return new KimiStreamParser(job);
    case "droid":
      return new DroidStreamParser(job);
    case "amp":
      return new AmpStreamParser(job);
    case "goose":
      return new GooseStreamParser(job);
    case "acp":
      return new TextStreamParser(job);
    case "custom":
      return prep.outputMode === "text" ? new TextStreamParser(job) : new CustomStreamParser(job);
    default:
      return new TextStreamParser(job);
  }
}
function labelFor(prep) {
  if (prep.harness_name?.trim()) return prep.harness_name.trim();
  switch (prep.backend) {
    case "pi":
      return "Pi";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "gemini":
      return "Gemini";
    case "opencode":
      return "OpenCode";
    case "dsh":
      return "DeepSeek Harness";
    case "copilot":
      return "Copilot";
    case "cursor":
      return "Cursor";
    case "qwen":
      return "Qwen";
    case "kimi":
      return "Kimi";
    case "droid":
      return "Droid";
    case "amp":
      return "Amp";
    case "goose":
      return "Goose";
    case "acp":
      return "ACP";
    case "custom":
      return "Custom";
    default:
      return String(prep.backend);
  }
}
function runAcpJob(job, prep, spawnEnv) {
  const label = labelFor(prep);
  if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
    return Promise.resolve({
      finalOutput: job.final_output,
      error: job.error ?? "Cancelled.",
      isError: true,
      exitCode: null
    });
  }
  let command;
  try {
    command = prep.createCommand(null);
  } catch (error) {
    return Promise.resolve({
      finalOutput: null,
      error: errorMessage(error),
      isError: true,
      exitCode: null
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = "";
    let graceTimer = null;
    let outReader = null;
    let errReader = null;
    let child = null;
    let driver = null;
    let doneResult = null;
    let stdinClosed = false;
    let cancelling = false;
    let abortHandler = null;
    let observedExitCode;
    const cleanup = () => {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (abortHandler) {
        try {
          job.cancelSignal.removeEventListener("abort", abortHandler);
        } catch {
        }
        abortHandler = null;
      }
      outReader?.stop();
      outReader = null;
      errReader?.stop();
      errReader = null;
      try {
        child?.stdin?.destroy();
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
      }
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const endStdin = () => {
      if (stdinClosed) return;
      stdinClosed = true;
      const stdin = child?.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) return;
      try {
        stdin.end();
      } catch {
      }
    };
    const sendMessage = (msg) => {
      const stdin = child?.stdin;
      if (!stdin || stdinClosed || stdin.destroyed || stdin.writableEnded) {
        return;
      }
      try {
        stdin.write(`${JSON.stringify(msg)}
`);
      } catch {
      }
    };
    const finishCancelled = (exitCode) => {
      if (settled || cancelling) return;
      cancelling = true;
      try {
        driver?.cancel();
      } catch {
      }
      endStdin();
      const complete = () => {
        if (settled) return;
        if (child) terminateChild(child);
        const finalMessage = driver?.finalMessage.trim() || job.final_output || null;
        finish({
          finalOutput: finalMessage,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: exitCode ?? child?.exitCode ?? null
        });
      };
      if (child && child.exitCode === null && child.signalCode === null) {
        const cancelTimer = setTimeout(() => {
          if (graceTimer === cancelTimer) graceTimer = null;
          complete();
        }, 30);
        cancelTimer.unref?.();
        graceTimer = cancelTimer;
        child.once("exit", () => {
          if (graceTimer === cancelTimer) {
            clearTimeout(cancelTimer);
            graceTimer = null;
          }
          complete();
        });
        return;
      }
      complete();
    };
    const finishFromDone = (exitCode) => {
      if (settled || !doneResult) return;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (doneResult.usage) job.setUsage(doneResult.usage);
      const finalMessage = (doneResult.finalMessage ?? "").trim();
      let errorDetail = "";
      if (doneResult.error && doneResult.error.trim()) {
        errorDetail = doneResult.error.trim();
      } else if (!finalMessage) {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || "No final message.";
      }
      const failed = Boolean(errorDetail);
      if (failed && job.status === "running" && !(doneResult.error && doneResult.error.trim())) {
        job.addEvent("error", `${label} error`, errorDetail);
      }
      finish({
        finalOutput: finalMessage || job.final_output || null,
        error: failed ? errorDetail : null,
        isError: failed,
        exitCode
      });
    };
    const completeFromExit = (code) => {
      if (settled) return;
      outReader?.flush();
      errReader?.flush();
      if (settled) return;
      if (doneResult) {
        if (job.status === "cancelled" || job.cancelled || cancelling) {
          finishCancelled(code);
        } else {
          finishFromDone(code);
        }
        return;
      }
      if (job.status === "cancelled" || job.cancelled || cancelling) {
        finishCancelled(code);
        return;
      }
      driver?.finalize();
      const finalMessage = (driver?.finalMessage ?? "").trim();
      const driverError = (driver?.error ?? "").trim();
      let errorDetail = "";
      if (driverError) {
        errorDetail = driverError;
      } else if (code !== 0) {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || `${label} exited with code ${code ?? "unknown"}.`;
      } else {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || `${label} exited before completing session/prompt.`;
      }
      const failed = Boolean(errorDetail);
      if (failed && job.status === "running" && !driverError) {
        job.addEvent("error", `${label} error`, errorDetail);
      }
      finish({
        finalOutput: finalMessage || null,
        error: failed ? errorDetail : null,
        isError: failed,
        exitCode: code
      });
    };
    const handleDone = (result) => {
      if (settled || doneResult) return;
      doneResult = result;
      endStdin();
      if (job.status === "cancelled" || job.cancelled || cancelling) {
        finishCancelled(child?.exitCode ?? null);
        return;
      }
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        completeFromExit(child.exitCode);
        return;
      }
      graceTimer = setTimeout(() => {
        graceTimer = null;
        if (settled) return;
        if (!child) {
          finishFromDone(null);
          return;
        }
        terminateChild(child);
        let exitObserved = false;
        const onTerminatedExit = () => {
          if (exitObserved) return;
          exitObserved = true;
          if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          if (!settled) finishFromDone(child?.exitCode ?? null);
        };
        child.once("exit", onTerminatedExit);
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (exitObserved) return;
          exitObserved = true;
          child?.off?.("exit", onTerminatedExit);
          if (!settled) finishFromDone(child?.exitCode ?? null);
        }, 2500);
        graceTimer.unref?.();
      }, ACP_DONE_GRACE_MS);
      graceTimer.unref?.();
    };
    try {
      if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
        finishCancelled(null);
        return;
      }
      child = spawnProcess(command, {
        cwd: prep.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      const detail = `Failed to start ${label} CLI: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null
      });
      return;
    }
    const failAcpTransport = (reason) => {
      if (settled || doneResult || cancelling) return;
      if (job.status === "cancelled" || job.cancelled) {
        finishCancelled(child?.exitCode ?? null);
        return;
      }
      if (child) terminateChild(child);
      driver?.finalize();
      const finalMessage = (driver?.finalMessage ?? "").trim();
      const driverError = (driver?.error ?? "").trim();
      const detail = driverError || stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || reason;
      if (job.status === "running" && !driverError) {
        job.addEvent("error", `${label} transport error`, detail);
      }
      finish({
        finalOutput: finalMessage || null,
        error: detail,
        isError: true,
        exitCode: child?.exitCode ?? null
      });
    };
    job.setChild(child);
    child.stdin?.on("error", (err) => {
      if (!settled && !doneResult && !cancelling && !stdinClosed) {
        failAcpTransport(
          `${label} stdin closed unexpectedly: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });
    driver = new AcpSessionDriver({
      sink: job,
      prompt: prep.prompt,
      cwd: prep.cwd,
      sandbox: prep.sandbox,
      model: prep.model,
      resumeSessionId: prep.resumeSessionId,
      sendMessage,
      onDone: handleDone
    });
    if (child.stdout) {
      outReader = attachLineReader(
        child.stdout,
        (line) => {
          if (settled) return;
          if (job.status === "cancelled" || job.cancelled) {
            finishCancelled(child?.exitCode ?? null);
            return;
          }
          try {
            driver?.feedLine(line);
          } catch (error) {
            job.addEvent("error", "Parse error", errorMessage(error));
          }
        },
        {
          onOverflow: () => {
            if (job.status === "running") {
              job.addEvent(
                "status",
                "Oversized line dropped",
                `${label} emitted a stdout line exceeding ${Math.round(MAX_LINE_BYTES2 / (1024 * 1024))}MB; dropped to protect memory.`
              );
            }
          },
          onEnd: () => {
            if (!settled && !doneResult && !cancelling) {
              failAcpTransport(
                `${label} closed stdout before completing session/prompt.`
              );
            }
          }
        }
      );
    }
    if (child.stderr) {
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrTail = (stderrTail + line + "\n").slice(-MAX_STDERR_TAIL_CHARS);
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }
    abortHandler = () => {
      finishCancelled(child?.exitCode ?? null);
    };
    try {
      job.cancelSignal.addEventListener("abort", abortHandler, { once: true });
    } catch {
    }
    child.once("error", (error) => {
      const detail = `Failed to start ${label} CLI: ${error.message}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: job.final_output,
        error: detail,
        isError: true,
        exitCode: null
      });
    });
    child.once("exit", (code) => {
      observedExitCode = code;
      if (settled) return;
      if (doneResult) {
        completeFromExit(code);
        return;
      }
      if (job.status === "cancelled" || job.cancelled || cancelling) {
        finishCancelled(code);
        return;
      }
      if (!graceTimer) {
        graceTimer = setTimeout(() => {
          graceTimer = null;
          completeFromExit(observedExitCode ?? null);
        }, PIPE_CLOSE_GRACE_MS);
        graceTimer.unref?.();
      }
    });
    child.once("close", (code) => {
      if (settled) return;
      completeFromExit(code ?? observedExitCode ?? null);
    });
    if (job.cancelSignal.aborted) {
      finishCancelled(child.exitCode);
      return;
    }
    try {
      driver.start();
    } catch (error) {
      const detail = `Failed to start ${label} ACP session: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} ACP error`, detail);
      }
      endStdin();
      terminateChild(child);
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null
      });
    }
  });
}
async function runPreparedJob(job, prep, env = process.env, options) {
  const spawnEnv = prep.envOverrides ? { ...env, ...prep.envOverrides } : env;
  if (prep.bidirectional) {
    const spec = prep.bidirectional;
    job.transport = spec.protocol;
    const biResult = await runBidirectionalTurn({
      job,
      prep,
      spec,
      env: spawnEnv,
      sessionPool: options?.sessionPool,
      preserveSessionOnAbort: options?.preserveSessionOnAbort
    });
    if (biResult.kind === "completed") {
      return {
        ...biResult.outcome,
        transport: biResult.outcome.transport ?? spec.protocol
      };
    }
    try {
      spec.validateOneShotFallback?.();
    } catch (error) {
      if (job.status === "running") {
        job.addEvent("error", "Protocol fallback blocked", errorMessage(error));
      }
      return {
        finalOutput: null,
        error: errorMessage(error),
        isError: true,
        exitCode: null,
        transport: "one-shot",
        protocolFallbackUsed: true
      };
    }
    job.addEvent(
      "status",
      "Protocol fallback",
      `Native ${spec.protocol} handshake unavailable (${biResult.reason}); falling back to one-shot CLI mode.`
    );
    job.transport = "one-shot";
    const outcome = await runOneShotPreparedJob(job, prep, env);
    return {
      ...outcome,
      transport: "one-shot",
      protocolFallbackUsed: true
    };
  }
  job.transport = prep.backend === "acp" ? "acp" : "one-shot";
  return runOneShotPreparedJob(job, prep, env);
}
function runOneShotPreparedJob(job, prep, env = process.env) {
  let outDir = null;
  let outFile = null;
  const spawnEnv = prep.envOverrides ? { ...env, ...prep.envOverrides } : env;
  if (prep.backend === "acp") {
    return runAcpJob(job, prep, spawnEnv);
  }
  if (prep.backend === "codex") {
    try {
      outDir = fs9.mkdtempSync(path11.join(os5.tmpdir(), "harnesses-codex-"));
      registerTempDir(outDir);
      outFile = path11.join(outDir, "last-message.txt");
    } catch (error) {
      return Promise.resolve({
        finalOutput: null,
        error: `Failed to create Codex temp output file: ${errorMessage(error)}`,
        isError: true,
        exitCode: null
      });
    }
  } else if (prep.backend === "dsh") {
    try {
      outDir = fs9.mkdtempSync(path11.join(os5.tmpdir(), "harnesses-dsh-"));
      registerTempDir(outDir);
      outFile = path11.join(outDir, "cordis.patch.yml");
      const overlay = buildDshOverlayYaml({
        model: prep.model,
        effort: prep.reasoning_effort,
        env: spawnEnv,
        inheritLocalCredentials: prep.inheritLocalCredentials === true,
        inheritDesktopProviders: prep.inheritDesktopProviders === true
      });
      fs9.writeFileSync(outFile, overlay, {
        encoding: "utf8",
        mode: 384,
        flag: "wx"
      });
      try {
        fs9.chmodSync(outFile, 384);
      } catch {
      }
    } catch (error) {
      cleanupTempDir(outDir);
      outDir = null;
      return Promise.resolve({
        finalOutput: null,
        error: `Failed to create DeepSeek Harness temp patch file: ${errorMessage(error)}`,
        isError: true,
        exitCode: null
      });
    }
  }
  let command;
  try {
    command = prep.createCommand(outFile);
  } catch (error) {
    cleanupTempDir(outDir);
    return Promise.resolve({
      finalOutput: null,
      error: errorMessage(error),
      isError: true,
      exitCode: null
    });
  }
  const label = labelFor(prep);
  if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
    cleanupTempDir(outDir);
    return Promise.resolve({
      finalOutput: job.final_output,
      error: job.error ?? "Cancelled.",
      isError: true,
      exitCode: null
    });
  }
  const parser = createParser(prep, job);
  return new Promise((resolve) => {
    let settled = false;
    let stderrTail = "";
    let closeGraceTimer = null;
    let cancelGraceTimer = null;
    let abortHandler = null;
    let outReader = null;
    let errReader = null;
    let child = null;
    const cleanup = () => {
      if (closeGraceTimer) {
        clearTimeout(closeGraceTimer);
        closeGraceTimer = null;
      }
      if (cancelGraceTimer) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      if (abortHandler) {
        try {
          job.cancelSignal.removeEventListener("abort", abortHandler);
        } catch {
        }
        abortHandler = null;
      }
      outReader?.stop();
      outReader = null;
      errReader?.stop();
      errReader = null;
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
      }
      cleanupTempDir(outDir);
      if (child?.pid) {
        terminateProcessGroup(child.pid);
      }
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };
    const completeFromExit = (code) => {
      if (settled) return;
      if (job.status === "cancelled" || job.cancelled) {
        finish({
          finalOutput: job.final_output,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: code
        });
        return;
      }
      outReader?.flush();
      errReader?.flush();
      parser.finalize();
      if (parser.usage) job.setUsage(parser.usage);
      let fileMessage = "";
      if (outFile && prep.backend === "codex") {
        try {
          fileMessage = fs9.readFileSync(outFile, "utf8").trim();
        } catch {
        }
      }
      let finalMessage = parser.finalMessage.trim();
      if (!finalMessage && fileMessage) {
        finalMessage = fileMessage;
        if (job.status === "running") {
          job.addEvent("message", "Final message", finalMessage);
        }
      }
      if (prep.backend === "codex" && code === 0 && finalMessage && parser instanceof CodexStreamParser && parser.hasRecoverableError()) {
        parser.clearError();
      }
      const requiresTerminalEvent = STRICT_TERMINAL_BACKENDS.has(prep.backend) && !(prep.backend === "codex" && Boolean(fileMessage));
      const incompleteStream = code === 0 && !parser.error && Boolean(finalMessage) && requiresTerminalEvent && parser.hasTerminalResult === false;
      let errorDetail = "";
      if (parser.error) {
        errorDetail = parser.error;
      } else if (code !== 0) {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || `${label} exited with code ${code ?? "unknown"}.`;
      } else if (incompleteStream) {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || `${label} exited cleanly before emitting a terminal completion result (incomplete stream).`;
      } else if (!finalMessage) {
        errorDetail = stderrTail.trim().slice(-MAX_STDERR_TAIL_CHARS) || "No final message.";
      }
      const failed = code !== 0 || Boolean(parser.error) || incompleteStream || !finalMessage;
      if (failed && job.status === "running") {
        if (!parser.error) {
          job.addEvent("error", `${label} error`, errorDetail || "Worker failed.");
        }
      }
      finish({
        finalOutput: finalMessage || null,
        error: failed ? errorDetail || "Worker failed." : null,
        isError: failed,
        exitCode: code
      });
    };
    abortHandler = () => {
      if (settled) return;
      if (child) terminateChild(child);
      if (!cancelGraceTimer) {
        cancelGraceTimer = setTimeout(() => {
          cancelGraceTimer = null;
          if (settled) return;
          finish({
            finalOutput: job.final_output,
            error: job.error ?? "Cancelled.",
            isError: true,
            exitCode: child?.exitCode ?? null
          });
        }, 2500);
        cancelGraceTimer.unref?.();
      }
    };
    job.cancelSignal.addEventListener("abort", abortHandler, { once: true });
    try {
      if (job.status === "cancelled" || job.cancelled || job.cancelSignal.aborted) {
        finish({
          finalOutput: job.final_output,
          error: job.error ?? "Cancelled.",
          isError: true,
          exitCode: null
        });
        return;
      }
      child = spawnProcess(command, {
        cwd: prep.cwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      const detail = `Failed to start ${label} CLI: ${errorMessage(error)}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: null,
        error: detail,
        isError: true,
        exitCode: null
      });
      return;
    }
    job.setChild(child);
    child.stdin?.on("error", () => {
    });
    try {
      if (prep.promptMode === "arg") {
        child.stdin?.end();
      } else {
        child.stdin?.end(prep.prompt, "utf8");
      }
    } catch {
    }
    if (child.stdout) {
      outReader = attachLineReader(
        child.stdout,
        (line) => {
          if (job.status !== "running") return;
          try {
            parser.feedLine(line);
          } catch (error) {
            job.addEvent("error", "Parse error", errorMessage(error));
          }
        },
        {
          onOverflow: () => {
            if (job.status === "running") {
              job.addEvent(
                "status",
                "Oversized line dropped",
                `${label} emitted a stdout line exceeding ${Math.round(MAX_LINE_BYTES2 / (1024 * 1024))}MB; dropped to protect memory.`
              );
            }
          }
        }
      );
    }
    if (child.stderr) {
      errReader = attachLineReader(child.stderr, (line) => {
        if (!line.trim()) return;
        stderrTail = (stderrTail + line + "\n").slice(-MAX_STDERR_TAIL_CHARS);
        if (job.status !== "running") return;
        job.addEvent("stderr", "stderr", line);
      });
    }
    let observedExitCode;
    child.once("error", (error) => {
      const detail = `Failed to start ${label} CLI: ${error.message}`;
      if (job.status === "running") {
        job.addEvent("error", `${label} CLI error`, detail);
      }
      finish({
        finalOutput: job.final_output,
        error: detail,
        isError: true,
        exitCode: null
      });
    });
    child.once("exit", (code) => {
      observedExitCode = code;
      if (settled || closeGraceTimer) return;
      if (job.status === "cancelled" || job.cancelled) {
        completeFromExit(code);
        return;
      }
      closeGraceTimer = setTimeout(() => {
        closeGraceTimer = null;
        completeFromExit(observedExitCode ?? null);
      }, PIPE_CLOSE_GRACE_MS);
      closeGraceTimer.unref?.();
    });
    child.once("close", (code) => {
      if (settled) return;
      completeFromExit(code ?? observedExitCode ?? null);
    });
  });
}

// mcp-server/src/worktree.ts
import { spawnSync as spawnSync4 } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs10 from "node:fs";
import os6 from "node:os";
import path12 from "node:path";
var SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=",
  "-c",
  "diff.external=",
  "-c",
  "core.hooksPath="
];
function createTempWorktree(baseDir) {
  const top = spawnSync4(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", baseDir, "rev-parse", "--show-toplevel"],
    {
      encoding: "utf8",
      timeout: 15e3,
      windowsHide: true
    }
  );
  const repoRoot = (top.stdout || "").trim();
  if (top.error || top.status !== 0 || !repoRoot) {
    throw new Error(`worktree=true requires a Git repository (cwd: ${baseDir}).`);
  }
  const repoName = path12.basename(path12.resolve(repoRoot)) || "repo";
  const shortId = randomBytes(4).toString("hex");
  const worktreeRoot = path12.join(os6.tmpdir(), "harnesses-worktrees");
  const worktreeDir = path12.join(worktreeRoot, `${repoName}-${shortId}`);
  fs10.mkdirSync(worktreeRoot, { recursive: true, mode: 448 });
  try {
    fs10.chmodSync(worktreeRoot, 448);
  } catch {
  }
  const added = spawnSync4(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "-C",
      repoRoot,
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      "HEAD"
    ],
    {
      encoding: "utf8",
      timeout: 3e4,
      windowsHide: true
    }
  );
  if (added.error || added.status !== 0) {
    const detail = (added.stderr || "").trim() || (added.stdout || "").trim() || (added.error ? added.error.message : "");
    throw new Error(`git worktree add failed: ${detail}`);
  }
  return worktreeDir;
}
function normalizePath(value) {
  const resolved = path12.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isInsideTempWorktreeRoot(candidate) {
  const root = path12.join(os6.tmpdir(), "harnesses-worktrees");
  let realRoot = root;
  let realCandidate = candidate;
  try {
    realRoot = fs10.realpathSync(root);
    realCandidate = fs10.realpathSync(candidate);
  } catch {
    realRoot = path12.resolve(root);
    realCandidate = path12.resolve(candidate);
  }
  const rel = path12.relative(normalizePath(realRoot), normalizePath(realCandidate));
  return Boolean(rel) && rel !== "." && rel !== ".." && !rel.startsWith(`..${path12.sep}`) && !path12.isAbsolute(rel);
}
function isWorktreeDirty(worktreePath, mainWorkdir) {
  if (!worktreePath) return false;
  const resolved = path12.resolve(worktreePath);
  if (!fs10.existsSync(resolved)) return false;
  const status = spawnSync4(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "status", "--porcelain"],
    { encoding: "utf8", timeout: 1e4, windowsHide: true }
  );
  if (status.error || status.status !== 0) return true;
  if ((status.stdout || "").trim().length > 0) return true;
  let mainRoot = mainWorkdir ? path12.resolve(mainWorkdir) : null;
  if (!mainRoot) {
    const listRes = spawnSync4(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "worktree", "list", "--porcelain"],
      { encoding: "utf8", timeout: 1e4, windowsHide: true }
    );
    if (!listRes.error && listRes.status === 0) {
      for (const line of (listRes.stdout || "").split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          mainRoot = line.slice("worktree ".length).trim() || null;
          break;
        }
      }
    }
  }
  if (mainRoot && normalizePath(mainRoot) !== normalizePath(resolved)) {
    const mainHead = spawnSync4(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", mainRoot, "rev-parse", "HEAD"],
      { encoding: "utf8", timeout: 1e4, windowsHide: true }
    );
    const wtHead = spawnSync4(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "rev-parse", "HEAD"],
      { encoding: "utf8", timeout: 1e4, windowsHide: true }
    );
    const mainSha = (mainHead.stdout || "").trim();
    const wtSha = (wtHead.stdout || "").trim();
    if (!mainHead.error && mainHead.status === 0 && !wtHead.error && wtHead.status === 0 && mainSha && wtSha && mainSha !== wtSha) {
      const ahead = spawnSync4(
        "git",
        [
          ...SAFE_GIT_CONFIG_ARGS,
          "-C",
          resolved,
          "rev-list",
          "--count",
          `${mainSha}..${wtSha}`
        ],
        { encoding: "utf8", timeout: 1e4, windowsHide: true }
      );
      if (ahead.error || ahead.status !== 0) return true;
      const count = Number((ahead.stdout || "").trim());
      if (!Number.isFinite(count) || count > 0) return true;
    }
  }
  return false;
}
function removeTempWorktree(worktreePath) {
  if (!worktreePath) return false;
  const resolved = path12.resolve(worktreePath);
  if (!isInsideTempWorktreeRoot(resolved)) return false;
  if (!fs10.existsSync(resolved)) return true;
  const listRes = spawnSync4(
    "git",
    [...SAFE_GIT_CONFIG_ARGS, "-C", resolved, "worktree", "list", "--porcelain"],
    { encoding: "utf8", timeout: 1e4, windowsHide: true }
  );
  let mainRoot = resolved;
  if (!listRes.error && listRes.status === 0) {
    for (const line of (listRes.stdout || "").split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        mainRoot = line.slice("worktree ".length).trim() || resolved;
        break;
      }
    }
  }
  const removed = spawnSync4(
    "git",
    [
      ...SAFE_GIT_CONFIG_ARGS,
      "-C",
      mainRoot,
      "worktree",
      "remove",
      "--force",
      resolved
    ],
    { encoding: "utf8", timeout: 15e3, windowsHide: true }
  );
  if (!removed.error && removed.status === 0) {
    return true;
  }
  try {
    fs10.rmSync(resolved, { recursive: true, force: true });
    if (mainRoot !== resolved) {
      spawnSync4("git", [...SAFE_GIT_CONFIG_ARGS, "-C", mainRoot, "worktree", "prune"], {
        encoding: "utf8",
        timeout: 1e4,
        windowsHide: true
      });
    }
    return !fs10.existsSync(resolved);
  } catch {
    return false;
  }
}

// mcp-server/src/history.ts
import fs12 from "node:fs";
import path14 from "node:path";

// mcp-server/src/user-config.ts
import fs11 from "node:fs";
import os7 from "node:os";
import path13 from "node:path";
import { createHash, randomUUID } from "node:crypto";
var DELEGATION_MODES = [
  "on-demand",
  "prefer-workers",
  "strict-workers"
];
var DEFAULT_DISPATCH_POLICY = {
  delegationMode: "on-demand",
  advisorReviewMode: "selective",
  advisorDefaultEffort: "medium",
  advisorMaxProactiveEffort: "xhigh",
  advisorUserGatedEfforts: ["max", "ultra", "persistent"],
  executionMaxRetries: 1,
  advisorMaxRetries: 1,
  autoFallback: false,
  skipFrontend: true,
  skipPureText: true,
  skipTrivial: true,
  enableParallel: true
};
function defaultDispatchPolicy() {
  return {
    delegationMode: DEFAULT_DISPATCH_POLICY.delegationMode,
    advisorReviewMode: DEFAULT_DISPATCH_POLICY.advisorReviewMode,
    advisorDefaultEffort: DEFAULT_DISPATCH_POLICY.advisorDefaultEffort,
    advisorMaxProactiveEffort: DEFAULT_DISPATCH_POLICY.advisorMaxProactiveEffort,
    advisorUserGatedEfforts: [
      ...DEFAULT_DISPATCH_POLICY.advisorUserGatedEfforts
    ],
    executionMaxRetries: DEFAULT_DISPATCH_POLICY.executionMaxRetries,
    advisorMaxRetries: DEFAULT_DISPATCH_POLICY.advisorMaxRetries,
    autoFallback: DEFAULT_DISPATCH_POLICY.autoFallback,
    skipFrontend: DEFAULT_DISPATCH_POLICY.skipFrontend,
    skipPureText: DEFAULT_DISPATCH_POLICY.skipPureText,
    skipTrivial: DEFAULT_DISPATCH_POLICY.skipTrivial,
    enableParallel: DEFAULT_DISPATCH_POLICY.enableParallel
  };
}
var MASKED_ENV_VALUE = "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022";
var HARNESS_TYPES = [
  "pi",
  "codex",
  "claude",
  "gemini",
  "opencode",
  "dsh",
  "copilot",
  "cursor",
  "qwen",
  "kimi",
  "droid",
  "amp",
  "goose",
  "acp",
  "custom"
];
var MODEL_ROLES = ["execution", "advisor", "both"];
var DEFAULT_HARNESSES = {
  pi: {
    id: "pi",
    type: "pi",
    displayName: "Pi CLI",
    enabled: true
  },
  codex: {
    id: "codex",
    type: "codex",
    displayName: "Codex CLI",
    enabled: true
  },
  claude: {
    id: "claude",
    type: "claude",
    displayName: "Claude Code",
    enabled: true
  },
  gemini: {
    id: "gemini",
    type: "gemini",
    displayName: "Gemini CLI",
    enabled: false
  },
  opencode: {
    id: "opencode",
    type: "opencode",
    displayName: "OpenCode",
    enabled: false
  },
  dsh: {
    id: "dsh",
    type: "dsh",
    displayName: "DeepSeek Harness",
    enabled: false
  },
  copilot: {
    id: "copilot",
    type: "copilot",
    displayName: "GitHub Copilot CLI",
    enabled: false
  },
  cursor: {
    id: "cursor",
    type: "cursor",
    displayName: "Cursor CLI",
    enabled: false
  },
  qwen: {
    id: "qwen",
    type: "qwen",
    displayName: "Qwen Code",
    enabled: false
  },
  kimi: {
    id: "kimi",
    type: "kimi",
    displayName: "Kimi CLI",
    enabled: false
  },
  droid: {
    id: "droid",
    type: "droid",
    displayName: "Factory Droid",
    enabled: false
  },
  amp: {
    id: "amp",
    type: "amp",
    displayName: "Amp CLI",
    enabled: false
  },
  goose: {
    id: "goose",
    type: "goose",
    displayName: "Goose CLI",
    enabled: false
  }
};
var DEFAULT_MODELS = [
  {
    id: "pi-default",
    label: "Pi \xB7 Default",
    harness: "pi",
    model: "default",
    aliases: ["pi-default"],
    role: "execution",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high"
  },
  {
    id: "codex-default",
    label: "Codex \xB7 Default",
    harness: "codex",
    model: "gpt-5.4",
    aliases: ["codex-default", "gpt-5.4"],
    role: "both",
    supportedEfforts: [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
      "persistent"
    ],
    defaultEffort: "medium",
    userGatedEfforts: ["max", "ultra", "persistent"]
  },
  {
    id: "claude-sonnet",
    label: "Claude \xB7 Sonnet",
    harness: "claude",
    model: "sonnet",
    aliases: ["claude-sonnet", "sonnet"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium"
  },
  {
    id: "claude-opus",
    label: "Claude \xB7 Opus",
    harness: "claude",
    model: "opus",
    aliases: ["claude-opus", "opus"],
    role: "advisor",
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium"
  },
  {
    id: "gemini-pro",
    label: "Gemini \xB7 Pro",
    harness: "gemini",
    model: "gemini-2.5-pro",
    aliases: ["gemini-pro", "gemini-2.5-pro"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "high"
  },
  {
    id: "opencode-default",
    label: "OpenCode \xB7 Default",
    harness: "opencode",
    model: "default",
    aliases: ["opencode-default"],
    role: "both"
  },
  {
    id: "dsh-default",
    label: "DSH \xB7 DeepSeek Chat",
    harness: "dsh",
    model: "deepseek-official/deepseek-chat",
    aliases: ["dsh-default", "dsh-chat"],
    role: "both",
    supportedEfforts: ["low", "medium", "high", "max"],
    defaultEffort: "high"
  },
  {
    id: "copilot-default",
    label: "Copilot \xB7 Default",
    harness: "copilot",
    model: "default",
    aliases: ["copilot-default"],
    role: "both"
  },
  {
    id: "cursor-auto",
    label: "Cursor \xB7 Auto",
    harness: "cursor",
    model: "auto",
    aliases: ["cursor-auto"],
    role: "both"
  },
  {
    id: "qwen-coder",
    label: "Qwen \xB7 Coder",
    harness: "qwen",
    model: "default",
    aliases: ["qwen-coder"],
    role: "both"
  },
  {
    id: "kimi-default",
    label: "Kimi \xB7 Default",
    harness: "kimi",
    model: "default",
    aliases: ["kimi-default"],
    role: "both"
  },
  {
    id: "droid-default",
    label: "Droid \xB7 Default",
    harness: "droid",
    model: "default",
    aliases: ["droid-default"],
    role: "both",
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium"
  },
  {
    id: "amp-smart",
    label: "Amp \xB7 Smart",
    harness: "amp",
    model: "smart",
    aliases: ["amp-smart"],
    role: "both"
  },
  {
    id: "goose-default",
    label: "Goose \xB7 Default",
    harness: "goose",
    model: "default",
    aliases: ["goose-default"],
    role: "both"
  }
];
function cloneHarness(harness) {
  const copy = {
    id: harness.id,
    type: harness.type,
    displayName: harness.displayName,
    enabled: harness.enabled
  };
  if (harness.command !== void 0) copy.command = harness.command;
  if (harness.extraArgs !== void 0) copy.extraArgs = [...harness.extraArgs];
  if (harness.env !== void 0) copy.env = { ...harness.env };
  if (harness.argsTemplate !== void 0) {
    copy.argsTemplate = [...harness.argsTemplate];
  }
  if (harness.resumeArgsTemplate !== void 0) {
    copy.resumeArgsTemplate = [...harness.resumeArgsTemplate];
  }
  if (harness.promptMode !== void 0) copy.promptMode = harness.promptMode;
  if (harness.outputMode !== void 0) copy.outputMode = harness.outputMode;
  if (harness.userAdded !== void 0) copy.userAdded = harness.userAdded;
  if (harness.inheritLocalCredentials !== void 0) {
    copy.inheritLocalCredentials = harness.inheritLocalCredentials;
  }
  if (harness.inheritDesktopProviders !== void 0) {
    copy.inheritDesktopProviders = harness.inheritDesktopProviders;
  }
  if (harness.allowFullAccess !== void 0) {
    copy.allowFullAccess = harness.allowFullAccess;
  }
  if (harness.mapWorkspaceWriteToFullAccess !== void 0) {
    copy.mapWorkspaceWriteToFullAccess = harness.mapWorkspaceWriteToFullAccess;
  }
  if (harness.transport !== void 0) {
    copy.transport = harness.transport;
  }
  return copy;
}
function cloneModel(model) {
  const copy = {
    id: model.id,
    label: model.label,
    harness: model.harness,
    model: model.model,
    role: model.role
  };
  if (model.aliases !== void 0) copy.aliases = [...model.aliases];
  if (model.supportedEfforts !== void 0) {
    copy.supportedEfforts = [...model.supportedEfforts];
  }
  if (model.defaultEffort !== void 0) copy.defaultEffort = model.defaultEffort;
  if (model.userGatedEfforts !== void 0) {
    copy.userGatedEfforts = [...model.userGatedEfforts];
  }
  if (model.defaultSandbox !== void 0) {
    copy.defaultSandbox = model.defaultSandbox;
  }
  if (model.userAdded !== void 0) copy.userAdded = model.userAdded;
  return copy;
}
function cloneDispatchPolicy(policy) {
  const copy = {
    delegationMode: policy.delegationMode,
    advisorReviewMode: policy.advisorReviewMode,
    advisorDefaultEffort: policy.advisorDefaultEffort,
    advisorMaxProactiveEffort: policy.advisorMaxProactiveEffort,
    advisorUserGatedEfforts: [...policy.advisorUserGatedEfforts],
    executionMaxRetries: policy.executionMaxRetries,
    advisorMaxRetries: policy.advisorMaxRetries,
    autoFallback: policy.autoFallback,
    skipFrontend: policy.skipFrontend,
    skipPureText: policy.skipPureText,
    skipTrivial: policy.skipTrivial,
    enableParallel: policy.enableParallel
  };
  if (policy.customNotes !== void 0) {
    copy.customNotes = policy.customNotes;
  }
  return copy;
}
function cloneUserConfig(config) {
  const harnesses = {};
  for (const [id, harness] of Object.entries(config.harnesses)) {
    harnesses[id] = cloneHarness(harness);
  }
  const copy = {
    version: 1,
    maxWorkers: config.maxWorkers,
    defaultExecutionProfile: config.defaultExecutionProfile,
    defaultAdvisorProfile: config.defaultAdvisorProfile,
    persistHistory: config.persistHistory,
    policy: cloneDispatchPolicy(config.policy),
    harnesses,
    models: config.models.map(cloneModel)
  };
  if (config.persistThinking !== void 0) {
    copy.persistThinking = config.persistThinking;
  }
  if (config.defaultSandbox !== void 0) {
    copy.defaultSandbox = config.defaultSandbox;
  }
  if (config.fallbackExecutionProfile !== void 0) {
    copy.fallbackExecutionProfile = config.fallbackExecutionProfile;
  }
  if (config.fallbackAdvisorProfile !== void 0) {
    copy.fallbackAdvisorProfile = config.fallbackAdvisorProfile;
  }
  return copy;
}
function getEffectiveHomeDir(env = process.env) {
  const userProfile = env.USERPROFILE?.trim();
  if (userProfile) return userProfile;
  const home = env.HOME?.trim();
  if (home) return home;
  if (env.HOMEDRIVE && env.HOMEPATH) {
    return path13.join(env.HOMEDRIVE, env.HOMEPATH);
  }
  return os7.homedir();
}
function resolveDataDir(env = process.env) {
  const explicitData = env.HARNESSES_DATA_DIR?.trim();
  if (explicitData) return path13.resolve(explicitData);
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path13.dirname(path13.resolve(explicitConfig));
  return path13.join(getEffectiveHomeDir(env), ".gemini", "harnesses-orchestrator");
}
function resolveConfigPath(env = process.env) {
  const explicitConfig = env.HARNESSES_CONFIG_PATH?.trim();
  if (explicitConfig) return path13.resolve(explicitConfig);
  return path13.join(resolveDataDir(env), "config.json");
}
function defaultUserConfig(env = process.env) {
  const harnesses = {};
  for (const [id, harness] of Object.entries(DEFAULT_HARNESSES)) {
    harnesses[id] = cloneHarness(harness);
  }
  return {
    version: 1,
    maxWorkers: getMaxWorkers(env),
    defaultExecutionProfile: "codex-default",
    defaultAdvisorProfile: "claude-opus",
    persistHistory: true,
    persistThinking: false,
    defaultSandbox: "workspace-write",
    policy: defaultDispatchPolicy(),
    harnesses,
    models: DEFAULT_MODELS.map(cloneModel)
  };
}
function schemaError(pathLabel, detail) {
  throw new Error(`Invalid user config at '${pathLabel}': ${detail}`);
}
function isPlainObject3(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function assertObject(value, pathLabel) {
  if (!isPlainObject3(value)) {
    schemaError(pathLabel, "expected an object.");
  }
  return value;
}
function rejectUnknownKeys(record, allowed, pathLabel) {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      schemaError(`${pathLabel}.${key}`, "unknown field.");
    }
  }
}
function requireString(record, key, pathLabel, options = {}) {
  const value = record[key];
  if (typeof value !== "string") {
    schemaError(`${pathLabel}.${key}`, "expected a string.");
  }
  if (!options.allowEmpty && !value.trim()) {
    schemaError(`${pathLabel}.${key}`, "must be a non-empty string.");
  }
  return value;
}
function optionalString(record, key, pathLabel) {
  if (record[key] === void 0) return void 0;
  return requireString(record, key, pathLabel);
}
function optionalStringArray(record, key, pathLabel) {
  if (record[key] === void 0) return void 0;
  const value = record[key];
  if (!Array.isArray(value)) {
    schemaError(`${pathLabel}.${key}`, "expected an array of strings.");
  }
  const result = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "string" || !entry.trim()) {
      schemaError(
        `${pathLabel}.${key}[${i}]`,
        "expected a non-empty string."
      );
    }
    result.push(entry);
  }
  return result;
}
function validateEffortString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    schemaError(label, "expected a non-empty string.");
  }
  if (!VALID_REASONING_EFFORTS.includes(value)) {
    schemaError(
      label,
      `expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
    );
  }
  return value;
}
function validateDispatchPolicy(raw, pathLabel) {
  const policy = defaultDispatchPolicy();
  if (raw === void 0) return policy;
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "delegationMode",
      "advisorReviewMode",
      "advisorDefaultEffort",
      "advisorMaxProactiveEffort",
      "advisorUserGatedEfforts",
      "executionMaxRetries",
      "advisorMaxRetries",
      "autoFallback",
      "skipFrontend",
      "skipPureText",
      "skipTrivial",
      "enableParallel",
      "customNotes"
    ],
    pathLabel
  );
  if (record.delegationMode !== void 0) {
    if (typeof record.delegationMode !== "string" || !DELEGATION_MODES.includes(record.delegationMode)) {
      schemaError(
        `${pathLabel}.delegationMode`,
        'expected one of: "on-demand", "prefer-workers", "strict-workers".'
      );
    }
    policy.delegationMode = record.delegationMode;
  }
  if (record.advisorReviewMode !== void 0) {
    const mode = record.advisorReviewMode;
    if (mode !== "off" && mode !== "selective" && mode !== "always") {
      schemaError(
        `${pathLabel}.advisorReviewMode`,
        "expected one of: off, selective, always."
      );
    }
    policy.advisorReviewMode = mode;
  }
  if (record.advisorDefaultEffort !== void 0) {
    policy.advisorDefaultEffort = validateEffortString(
      record.advisorDefaultEffort,
      `${pathLabel}.advisorDefaultEffort`
    );
  }
  if (record.advisorMaxProactiveEffort !== void 0) {
    policy.advisorMaxProactiveEffort = validateEffortString(
      record.advisorMaxProactiveEffort,
      `${pathLabel}.advisorMaxProactiveEffort`
    );
  }
  if (record.advisorUserGatedEfforts !== void 0) {
    if (!Array.isArray(record.advisorUserGatedEfforts)) {
      schemaError(
        `${pathLabel}.advisorUserGatedEfforts`,
        "expected an array of strings."
      );
    }
    const gated = [];
    for (let i = 0; i < record.advisorUserGatedEfforts.length; i += 1) {
      gated.push(
        validateEffortString(
          record.advisorUserGatedEfforts[i],
          `${pathLabel}.advisorUserGatedEfforts[${i}]`
        )
      );
    }
    policy.advisorUserGatedEfforts = gated;
  }
  const retryField = (key) => {
    const value = record[key];
    if (value === void 0) return;
    if (typeof value !== "number" || !Number.isInteger(value) || !Number.isSafeInteger(value) || value < 0 || value > 3) {
      schemaError(
        `${pathLabel}.${key}`,
        "expected an integer between 0 and 3."
      );
    }
    policy[key] = value;
  };
  retryField("executionMaxRetries");
  retryField("advisorMaxRetries");
  const booleanField = (key) => {
    const value = record[key];
    if (value === void 0) return;
    if (typeof value !== "boolean") {
      schemaError(`${pathLabel}.${key}`, "expected a boolean.");
    }
    policy[key] = value;
  };
  booleanField("autoFallback");
  booleanField("skipFrontend");
  booleanField("skipPureText");
  booleanField("skipTrivial");
  booleanField("enableParallel");
  if (record.customNotes !== void 0) {
    if (typeof record.customNotes !== "string") {
      schemaError(`${pathLabel}.customNotes`, "expected a string.");
    }
    if (record.customNotes.length > 2e3) {
      schemaError(
        `${pathLabel}.customNotes`,
        "must be at most 2000 characters."
      );
    }
    policy.customNotes = record.customNotes;
  }
  return policy;
}
function validateHarnessConfig(raw, key, pathLabel) {
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "id",
      "type",
      "displayName",
      "enabled",
      "command",
      "extraArgs",
      "env",
      "argsTemplate",
      "resumeArgsTemplate",
      "promptMode",
      "outputMode",
      "userAdded",
      "inheritLocalCredentials",
      "inheritDesktopProviders",
      "allowFullAccess",
      "mapWorkspaceWriteToFullAccess",
      "transport"
    ],
    pathLabel
  );
  const id = requireString(record, "id", pathLabel);
  if (id !== key) {
    schemaError(`${pathLabel}.id`, `must match its key '${key}'.`);
  }
  const type = requireString(record, "type", pathLabel);
  if (!HARNESS_TYPES.includes(type)) {
    schemaError(
      `${pathLabel}.type`,
      `expected one of: ${HARNESS_TYPES.join(", ")}.`
    );
  }
  const displayName = requireString(record, "displayName", pathLabel);
  if (typeof record.enabled !== "boolean") {
    schemaError(`${pathLabel}.enabled`, "expected a boolean.");
  }
  const harness = {
    id,
    type,
    displayName,
    enabled: record.enabled
  };
  const command = optionalString(record, "command", pathLabel);
  if (command !== void 0) harness.command = command;
  const extraArgs = optionalStringArray(record, "extraArgs", pathLabel);
  if (extraArgs !== void 0) harness.extraArgs = extraArgs;
  const argsTemplate = optionalStringArray(record, "argsTemplate", pathLabel);
  if (argsTemplate !== void 0) harness.argsTemplate = argsTemplate;
  const resumeArgsTemplate = optionalStringArray(
    record,
    "resumeArgsTemplate",
    pathLabel
  );
  if (resumeArgsTemplate !== void 0) {
    harness.resumeArgsTemplate = resumeArgsTemplate;
  }
  if (record.env !== void 0) {
    const envRecord = assertObject(record.env, `${pathLabel}.env`);
    const env = {};
    for (const [envKey, envValue] of Object.entries(envRecord)) {
      if (!envKey.trim()) {
        schemaError(`${pathLabel}.env`, "environment variable names must be non-empty.");
      }
      if (typeof envValue !== "string") {
        schemaError(
          `${pathLabel}.env.${envKey}`,
          "expected a string value."
        );
      }
      env[envKey] = envValue;
    }
    harness.env = env;
  }
  if (record.promptMode !== void 0) {
    if (record.promptMode !== "stdin" && record.promptMode !== "arg") {
      schemaError(`${pathLabel}.promptMode`, "expected 'stdin' or 'arg'.");
    }
    if (record.promptMode === "arg" && type !== "custom") {
      schemaError(
        `${pathLabel}.promptMode`,
        `'arg' is only supported for custom harnesses; harness type '${type}' uses stdin prompt delivery.`
      );
    }
    harness.promptMode = record.promptMode;
  }
  if (record.outputMode !== void 0) {
    if (record.outputMode !== "text" && record.outputMode !== "jsonl") {
      schemaError(`${pathLabel}.outputMode`, "expected 'text' or 'jsonl'.");
    }
    harness.outputMode = record.outputMode;
  }
  if (record.userAdded !== void 0) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    harness.userAdded = record.userAdded;
  }
  if (record.inheritLocalCredentials !== void 0) {
    if (typeof record.inheritLocalCredentials !== "boolean") {
      schemaError(
        `${pathLabel}.inheritLocalCredentials`,
        "expected a boolean."
      );
    }
    harness.inheritLocalCredentials = record.inheritLocalCredentials;
  }
  if (record.inheritDesktopProviders !== void 0) {
    if (typeof record.inheritDesktopProviders !== "boolean") {
      schemaError(
        `${pathLabel}.inheritDesktopProviders`,
        "expected a boolean."
      );
    }
    harness.inheritDesktopProviders = record.inheritDesktopProviders;
  }
  if (record.allowFullAccess !== void 0) {
    if (typeof record.allowFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.allowFullAccess`,
        "expected a boolean."
      );
    }
    harness.allowFullAccess = record.allowFullAccess;
  }
  if (record.mapWorkspaceWriteToFullAccess !== void 0) {
    if (typeof record.mapWorkspaceWriteToFullAccess !== "boolean") {
      schemaError(
        `${pathLabel}.mapWorkspaceWriteToFullAccess`,
        "expected a boolean."
      );
    }
    harness.mapWorkspaceWriteToFullAccess = record.mapWorkspaceWriteToFullAccess;
  }
  if (record.transport !== void 0) {
    if (record.transport !== "auto" && record.transport !== "bidirectional" && record.transport !== "oneshot") {
      schemaError(
        `${pathLabel}.transport`,
        "expected one of: auto, bidirectional, oneshot."
      );
    }
    harness.transport = record.transport;
  }
  return harness;
}
function validateModelProfile(raw, index, pathLabel, harnessIds) {
  const record = assertObject(raw, pathLabel);
  rejectUnknownKeys(
    record,
    [
      "id",
      "label",
      "harness",
      "model",
      "aliases",
      "role",
      "supportedEfforts",
      "defaultEffort",
      "userGatedEfforts",
      "defaultSandbox",
      "userAdded"
    ],
    pathLabel
  );
  const id = requireString(record, "id", pathLabel);
  const label = requireString(record, "label", pathLabel);
  const harness = requireString(record, "harness", pathLabel);
  if (!harnessIds.has(harness)) {
    schemaError(
      `${pathLabel}.harness`,
      `references unknown harness '${harness}'.`
    );
  }
  const model = requireString(record, "model", pathLabel);
  const rawRole = requireString(record, "role", pathLabel);
  const role = rawRole === "review" ? "advisor" : rawRole;
  if (!MODEL_ROLES.includes(role)) {
    schemaError(
      `${pathLabel}.role`,
      `expected one of: ${MODEL_ROLES.join(", ")} (legacy 'review' is accepted as 'advisor').`
    );
  }
  const profile = { id, label, harness, model, role };
  const aliases = optionalStringArray(record, "aliases", pathLabel);
  if (aliases !== void 0) profile.aliases = aliases;
  const validateEffort = (value, label2) => {
    if (typeof value !== "string" || !value.trim()) {
      schemaError(label2, "expected a non-empty string.");
    }
    if (!VALID_REASONING_EFFORTS.includes(value)) {
      schemaError(
        label2,
        `expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
      );
    }
    return value;
  };
  if (record.supportedEfforts !== void 0) {
    if (!Array.isArray(record.supportedEfforts)) {
      schemaError(`${pathLabel}.supportedEfforts`, "expected an array of strings.");
    }
    const efforts = [];
    for (let i = 0; i < record.supportedEfforts.length; i += 1) {
      efforts.push(
        validateEffort(
          record.supportedEfforts[i],
          `${pathLabel}.supportedEfforts[${i}]`
        )
      );
    }
    profile.supportedEfforts = efforts;
  }
  if (record.defaultEffort !== void 0) {
    profile.defaultEffort = validateEffort(
      record.defaultEffort,
      `${pathLabel}.defaultEffort`
    );
    if (profile.supportedEfforts && profile.supportedEfforts.length > 0 && !profile.supportedEfforts.includes(profile.defaultEffort)) {
      schemaError(
        `${pathLabel}.defaultEffort`,
        `must be included in supportedEfforts.`
      );
    }
  }
  if (record.userGatedEfforts !== void 0) {
    if (!Array.isArray(record.userGatedEfforts)) {
      schemaError(`${pathLabel}.userGatedEfforts`, "expected an array of strings.");
    }
    const gated = [];
    for (let i = 0; i < record.userGatedEfforts.length; i += 1) {
      const effort = validateEffort(
        record.userGatedEfforts[i],
        `${pathLabel}.userGatedEfforts[${i}]`
      );
      if (profile.supportedEfforts && profile.supportedEfforts.length > 0 && !profile.supportedEfforts.includes(effort)) {
        schemaError(
          `${pathLabel}.userGatedEfforts[${i}]`,
          "must be included in supportedEfforts."
        );
      }
      gated.push(effort);
    }
    profile.userGatedEfforts = gated;
  }
  if (record.defaultSandbox !== void 0) {
    const sandbox = requireString(record, "defaultSandbox", pathLabel);
    if (sandbox !== "read-only" && sandbox !== "workspace-write" && sandbox !== "danger-full-access") {
      schemaError(
        `${pathLabel}.defaultSandbox`,
        "expected one of: read-only, workspace-write, danger-full-access."
      );
    }
    profile.defaultSandbox = sandbox;
  }
  if (record.userAdded !== void 0) {
    if (typeof record.userAdded !== "boolean") {
      schemaError(`${pathLabel}.userAdded`, "expected a boolean.");
    }
    profile.userAdded = record.userAdded;
  }
  void index;
  return profile;
}
function validateUserConfig(value) {
  const root = assertObject(value, "$");
  rejectUnknownKeys(
    root,
    [
      "version",
      "maxWorkers",
      "defaultTimeoutSeconds",
      "persistentTimeoutSeconds",
      "defaultIdleTimeoutSeconds",
      "defaultExecutionProfile",
      "defaultAdvisorProfile",
      "fallbackExecutionProfile",
      "fallbackAdvisorProfile",
      "defaultReviewProfile",
      "persistHistory",
      "persistThinking",
      "defaultSandbox",
      "policy",
      "harnesses",
      "models"
    ],
    "$"
  );
  if (root.version !== 1) {
    schemaError("version", "expected 1.");
  }
  if (typeof root.maxWorkers !== "number" || !Number.isInteger(root.maxWorkers) || root.maxWorkers < 1 || root.maxWorkers > MAX_WORKERS_LIMIT) {
    schemaError(
      "maxWorkers",
      `expected an integer between 1 and ${MAX_WORKERS_LIMIT}.`
    );
  }
  const defaultExecutionProfile = requireString(
    root,
    "defaultExecutionProfile",
    "$"
  );
  let defaultAdvisorProfile;
  if (root.defaultAdvisorProfile !== void 0) {
    defaultAdvisorProfile = requireString(root, "defaultAdvisorProfile", "$");
    if (root.defaultReviewProfile !== void 0) {
      requireString(root, "defaultReviewProfile", "$");
    }
  } else if (root.defaultReviewProfile !== void 0) {
    defaultAdvisorProfile = requireString(root, "defaultReviewProfile", "$");
  } else {
    schemaError("defaultAdvisorProfile", "expected a string.");
  }
  if (typeof root.persistHistory !== "boolean") {
    schemaError("persistHistory", "expected a boolean.");
  }
  let persistThinking = false;
  if (root.persistThinking !== void 0) {
    if (typeof root.persistThinking !== "boolean") {
      schemaError("persistThinking", "expected a boolean.");
    }
    persistThinking = root.persistThinking;
  }
  let defaultSandbox = "workspace-write";
  if (root.defaultSandbox !== void 0) {
    const rawSandbox = requireString(root, "defaultSandbox", "$");
    if (rawSandbox !== "read-only" && rawSandbox !== "workspace-write" && rawSandbox !== "danger-full-access") {
      schemaError(
        "defaultSandbox",
        "expected one of: read-only, workspace-write, danger-full-access."
      );
    }
    defaultSandbox = rawSandbox;
  }
  const policy = validateDispatchPolicy(root.policy, "policy");
  const harnessesRaw = assertObject(root.harnesses, "harnesses");
  const harnesses = {};
  for (const [key, rawHarness] of Object.entries(harnessesRaw)) {
    if (!key.trim()) {
      schemaError("harnesses", "harness keys must be non-empty.");
    }
    harnesses[key] = validateHarnessConfig(
      rawHarness,
      key,
      `harnesses.${key}`
    );
  }
  if (!Array.isArray(root.models)) {
    schemaError("models", "expected an array.");
  }
  const harnessIds = new Set(Object.keys(harnesses));
  const models = [];
  const modelIds = /* @__PURE__ */ new Set();
  for (let i = 0; i < root.models.length; i += 1) {
    const profile = validateModelProfile(
      root.models[i],
      i,
      `models[${i}]`,
      harnessIds
    );
    if (modelIds.has(profile.id)) {
      schemaError(`models[${i}].id`, `duplicate model id '${profile.id}'.`);
    }
    modelIds.add(profile.id);
    models.push(profile);
  }
  if (!modelIds.has(defaultExecutionProfile)) {
    schemaError(
      "defaultExecutionProfile",
      `references unknown model profile '${defaultExecutionProfile}'.`
    );
  }
  if (!modelIds.has(defaultAdvisorProfile)) {
    schemaError(
      "defaultAdvisorProfile",
      `references unknown model profile '${defaultAdvisorProfile}'.`
    );
  }
  const optionalFallbackProfile = (key) => {
    if (root[key] === void 0) return void 0;
    const raw = root[key];
    if (typeof raw !== "string") {
      schemaError(key, "expected a string.");
    }
    if (!raw.trim()) return void 0;
    if (!modelIds.has(raw)) {
      schemaError(key, `references unknown model profile '${raw}'.`);
    }
    return raw;
  };
  const fallbackExecutionProfile = optionalFallbackProfile(
    "fallbackExecutionProfile"
  );
  const fallbackAdvisorProfile = optionalFallbackProfile(
    "fallbackAdvisorProfile"
  );
  const normalized = {
    version: 1,
    maxWorkers: root.maxWorkers,
    defaultExecutionProfile,
    defaultAdvisorProfile,
    persistHistory: root.persistHistory,
    persistThinking,
    defaultSandbox,
    policy,
    harnesses,
    models
  };
  if (fallbackExecutionProfile !== void 0) {
    normalized.fallbackExecutionProfile = fallbackExecutionProfile;
  }
  if (fallbackAdvisorProfile !== void 0) {
    normalized.fallbackAdvisorProfile = fallbackAdvisorProfile;
  }
  return normalized;
}
function parseUserConfigJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid user config JSON: ${detail}`);
  }
  return validateUserConfig(parsed);
}
var SENSITIVE_ENV_KEY_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|PRIVATE|BEARER|CSRF)/i;
function collectHarnessEnvSecrets(config, env = process.env) {
  const secrets = /* @__PURE__ */ new Set();
  const maybeAdd = (key, value) => {
    if (typeof value !== "string") return;
    const trimmed = value;
    if (trimmed.length < 8) return;
    if (/^PUBLIC_/i.test(key)) return;
    if (SENSITIVE_ENV_KEY_PATTERN.test(key) || /^(?:sk-|gh[pou]_|github_pat_|AIza|Bearer )/i.test(trimmed)) {
      secrets.add(trimmed);
    }
  };
  for (const harness of Object.values(config.harnesses)) {
    if (!harness.env) continue;
    for (const [key, value] of Object.entries(harness.env)) {
      maybeAdd(key, value);
    }
  }
  const collectEnvSecrets = (source) => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== "string" || value.length < 8) continue;
      if (/^PUBLIC_/i.test(key)) continue;
      if (SENSITIVE_ENV_KEY_PATTERN.test(key)) {
        secrets.add(value);
      }
    }
  };
  collectEnvSecrets(process.env);
  if (env !== process.env) collectEnvSecrets(env);
  return [...secrets].sort((a, b) => b.length - a.length);
}
var EXTRA_ARG_SECRET_PATTERN = /(?:sk-|gh[pousr]_|github_pat_|AIza|Bearer )/i;
function containsExtraArgSecret(value) {
  return EXTRA_ARG_SECRET_PATTERN.test(value);
}
function maskConfigEnvSecrets(config) {
  const copy = cloneUserConfig(config);
  for (const harness of Object.values(copy.harnesses)) {
    if (harness.env) {
      for (const key of Object.keys(harness.env)) {
        const value = harness.env[key];
        if (typeof value === "string" && value.length > 0) {
          harness.env[key] = MASKED_ENV_VALUE;
        }
      }
    }
    if (Array.isArray(harness.extraArgs)) {
      harness.extraArgs = harness.extraArgs.map(
        (arg, index) => typeof arg === "string" && containsExtraArgSecret(arg) ? `${MASKED_ENV_VALUE}#${index}` : arg
      );
    }
  }
  return copy;
}
function restoreMaskedEnvSecrets(rawConfig, existingConfig) {
  if (!isPlainObject3(rawConfig)) return rawConfig;
  const copy = structuredClone(rawConfig);
  const harnesses = copy.harnesses;
  if (!isPlainObject3(harnesses)) return copy;
  for (const [harnessId, rawHarness] of Object.entries(harnesses)) {
    if (!isPlainObject3(rawHarness)) continue;
    const existingHarness = existingConfig.harnesses[harnessId];
    const env = rawHarness.env;
    if (isPlainObject3(env)) {
      const existingEnv = existingHarness?.env;
      for (const [key, value] of Object.entries(env)) {
        if (value !== MASKED_ENV_VALUE) continue;
        const existingValue = existingEnv?.[key];
        if (typeof existingValue === "string") {
          env[key] = existingValue;
        } else {
          throw new Error(
            `Cannot save unresolved masked placeholder for harnesses.${harnessId}.env.${key}. Re-enter the actual value or remove the key.`
          );
        }
      }
    }
    const extraArgs = rawHarness.extraArgs;
    if (Array.isArray(extraArgs)) {
      const escapedMask = MASKED_ENV_VALUE.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
      );
      const indexedPlaceholderRe = new RegExp(`^${escapedMask}#(\\d+)$`);
      const knownSecrets = collectHarnessEnvSecrets(existingConfig);
      for (let i = 0; i < extraArgs.length; i += 1) {
        const value = extraArgs[i];
        if (typeof value !== "string") continue;
        const indexedMatch = indexedPlaceholderRe.exec(value);
        if (indexedMatch) {
          const sourceIndex = Number(indexedMatch[1]);
          const sourceValue = existingHarness?.extraArgs?.[sourceIndex];
          if (typeof sourceValue === "string") {
            extraArgs[i] = sourceValue;
          } else {
            throw new Error(
              `Cannot save unresolved masked placeholder for harnesses.${harnessId}.extraArgs.${i}. Re-enter the actual value or remove the argument.`
            );
          }
          continue;
        }
        if (value !== MASKED_ENV_VALUE) continue;
        const existingValue = existingHarness?.extraArgs?.[i];
        const isSecretArg = typeof existingValue === "string" && (containsExtraArgSecret(existingValue) || knownSecrets.some(
          (secret) => secret.length > 0 && existingValue.includes(secret)
        ));
        if (isSecretArg) {
          extraArgs[i] = existingValue;
        } else {
          throw new Error(
            `Cannot save unresolved masked placeholder for harnesses.${harnessId}.extraArgs.${i}. Re-enter the actual value or remove the argument.`
          );
        }
      }
    }
  }
  return copy;
}
function atomicWriteFileSync(targetPath, content) {
  const dir = path13.dirname(targetPath);
  fs11.mkdirSync(dir, { recursive: true, mode: 448 });
  try {
    fs11.chmodSync(dir, 448);
  } catch {
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs11.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      mode: 384,
      flag: "wx"
    });
    try {
      fs11.chmodSync(tmpPath, 384);
    } catch {
    }
    let renamed = false;
    let lastRenameError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs11.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (err) {
        lastRenameError = err;
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
        if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
          const waitUntil = Date.now() + 15 * (attempt + 1);
          while (Date.now() < waitUntil) {
          }
          continue;
        }
        throw err;
      }
    }
    if (!renamed && lastRenameError) throw lastRenameError;
    try {
      fs11.chmodSync(targetPath, 384);
    } catch {
    }
  } catch (error) {
    try {
      fs11.rmSync(tmpPath, { force: true });
    } catch {
    }
    throw error;
  }
}
var ConfigStore = class _ConfigStore {
  env;
  configPath;
  dataDir;
  current;
  lastStamp = null;
  loadedFromFile = false;
  lastError = null;
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.configPath = options.configPath ?? resolveConfigPath(this.env);
    this.dataDir = options.dataDir ?? resolveDataDir(this.env);
    this.current = defaultUserConfig(this.env);
    this.reloadFromDisk(false);
  }
  getConfig() {
    this.reloadIfChanged();
    return cloneUserConfig(this.current);
  }
  getRevision() {
    return createHash("sha256").update(JSON.stringify(this.getConfig())).digest("hex").slice(0, 16);
  }
  get() {
    return this.getConfig();
  }
  getLastError() {
    return this.lastError;
  }
  hasConfigFile() {
    return this.loadedFromFile;
  }
  exists() {
    return fs11.existsSync(this.configPath);
  }
  reloadIfChanged() {
    return this.reloadFromDisk(false);
  }
  save(config) {
    const validated = validateUserConfig(config);
    if (this.lastError && fs11.existsSync(this.configPath)) {
      try {
        const broken = fs11.readFileSync(this.configPath, "utf8");
        atomicWriteFileSync(`${this.configPath}.bak`, broken);
      } catch {
      }
    }
    atomicWriteFileSync(
      this.configPath,
      `${JSON.stringify(validated, null, 2)}
`
    );
    const snapshot = this.readSnapshot();
    if (snapshot.status !== "ok") {
      this.current = cloneUserConfig(validated);
      this.loadedFromFile = true;
      this.lastError = snapshot.status === "error" ? snapshot.error : null;
      const stampResult = this.readStamp();
      this.lastStamp = stampResult.status === "ok" ? stampResult.stamp : null;
      return cloneUserConfig(this.current);
    }
    const parsed = parseUserConfigJson(snapshot.text);
    this.current = parsed;
    this.loadedFromFile = true;
    this.lastError = null;
    this.lastStamp = snapshot.stamp;
    return cloneUserConfig(this.current);
  }
  reset() {
    let backupPath = null;
    if (fs11.existsSync(this.configPath)) {
      try {
        const existingRaw = fs11.readFileSync(this.configPath, "utf8");
        const target = `${this.configPath}.bak`;
        atomicWriteFileSync(target, existingRaw);
        backupPath = target;
      } catch {
        backupPath = null;
      }
    }
    const config = this.save(defaultUserConfig(this.env));
    return { config, backupPath };
  }
  reloadFromDisk(throwOnError) {
    const stampResult = this.readStamp();
    if (stampResult.status === "error") {
      this.lastError = stampResult.error;
      if (throwOnError) throw new Error(stampResult.error);
      return false;
    }
    const quickStamp = stampResult.status === "ok" ? stampResult.stamp : "missing";
    if (quickStamp === this.lastStamp) return false;
    const snapshotResult = this.readSnapshot();
    if (snapshotResult.status === "error") {
      this.lastError = snapshotResult.error;
      if (throwOnError) throw new Error(snapshotResult.error);
      return false;
    }
    const snapshot = snapshotResult.status === "ok" ? snapshotResult : null;
    const stamp = snapshot ? snapshot.stamp : "missing";
    if (stamp === this.lastStamp) return false;
    this.lastStamp = stamp;
    if (!snapshot) {
      if (this.loadedFromFile) {
        this.current = defaultUserConfig(this.env);
        this.loadedFromFile = false;
        this.lastError = null;
        return true;
      }
      return false;
    }
    try {
      const parsed = parseUserConfigJson(snapshot.text);
      this.current = parsed;
      this.loadedFromFile = true;
      this.lastError = null;
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.lastError = detail;
      if (throwOnError) throw error;
      return false;
    }
  }
  static isMissingError(error) {
    return Boolean(
      error && typeof error === "object" && "code" in error && error.code === "ENOENT"
    );
  }
  readSnapshot() {
    let fd = null;
    try {
      fd = fs11.openSync(this.configPath, "r");
      const stat = fs11.fstatSync(fd);
      if (!stat.isFile()) return { status: "missing" };
      const text = fs11.readFileSync(fd, "utf8");
      return { status: "ok", stamp: `${stat.mtimeMs}:${stat.size}`, text };
    } catch (error) {
      if (_ConfigStore.isMissingError(error)) return { status: "missing" };
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        error: `Failed to read config at '${this.configPath}': ${message}`
      };
    } finally {
      if (fd !== null) {
        try {
          fs11.closeSync(fd);
        } catch {
        }
      }
    }
  }
  readStamp() {
    try {
      const stat = fs11.statSync(this.configPath);
      if (!stat.isFile()) return { status: "missing" };
      return { status: "ok", stamp: `${stat.mtimeMs}:${stat.size}` };
    } catch (error) {
      if (_ConfigStore.isMissingError(error)) return { status: "missing" };
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "error",
        error: `Failed to inspect config at '${this.configPath}': ${message}`
      };
    }
  }
};

// mcp-server/src/history.ts
var HISTORY_FILENAME = "history.json";
var MAX_HISTORY_JOBS = 50;
var MAX_HISTORY_PROMPT_CHARS = 4e3;
var MAX_HISTORY_OUTPUT_CHARS = 8e3;
var MAX_HISTORY_ERROR_CHARS = 4e3;
var MAX_HISTORY_EVENTS = 50;
var MAX_HISTORY_EVENT_TEXT_CHARS = 1e3;
function truncateHistoryText(text, maxChars) {
  if (text === null || text === void 0) return null;
  if (text.length <= maxChars) return text;
  const suffix = "\n\u2026[truncated]";
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}
function truncateSnapshot(snapshot) {
  return {
    ...snapshot,
    prompt: clipText(snapshot.prompt ?? "", MAX_HISTORY_PROMPT_CHARS),
    final_output: truncateHistoryText(
      snapshot.final_output,
      MAX_HISTORY_OUTPUT_CHARS
    ),
    error: truncateHistoryText(snapshot.error, MAX_HISTORY_ERROR_CHARS),
    events: snapshot.events ? snapshot.events.slice(-MAX_HISTORY_EVENTS).map((event) => ({
      ...event,
      text: clipText(event.text ?? "", MAX_HISTORY_EVENT_TEXT_CHARS)
    })) : void 0
  };
}
function isSnapshotLike(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value;
  return typeof record.job_id === "string" && typeof record.backend === "string" && typeof record.model === "string" && typeof record.status === "string" && typeof record.started_at_ms === "number";
}
var REDACTED_SECRET = "[REDACTED]";
var SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-(?:proj|live|test|svcacct)-[A-Za-z0-9_-]{16,}/g,
  /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/g,
  /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}/g,
  /(?<![A-Za-z0-9_])gh[pou]_[A-Za-z0-9]{20,}/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9])Bearer [A-Za-z0-9._-]{16,}/g
];
var UNREDACTED_ID_KEYS = /* @__PURE__ */ new Set([
  "job_id",
  "session_id",
  "worktree",
  "harness_id",
  "parent_job_id",
  "interrupted_job_id",
  "steered_to_job_id",
  "steered_from_job_id",
  "conversation_id"
]);
function redactPatterns(text) {
  if (!text) return text;
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    const fresh = new RegExp(pattern.source, pattern.flags);
    result = result.replace(fresh, REDACTED_SECRET);
  }
  return result;
}
function redactString(text, secrets) {
  if (!text) return text;
  let result = redactPatterns(text);
  for (const secret of secrets) {
    if (!secret) continue;
    if (result.includes(secret)) {
      result = result.split(secret).join(REDACTED_SECRET);
    }
    if (/[\n\r"\\]/.test(secret)) {
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped && escaped !== secret && result.includes(escaped)) {
        result = result.split(escaped).join(REDACTED_SECRET);
      }
    }
  }
  return result;
}
function redactValue(value, secrets) {
  if (typeof value === "string") return redactString(value, secrets);
  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, secrets));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      if (UNREDACTED_ID_KEYS.has(key) && typeof entry === "string") {
        result[key] = entry;
      } else {
        result[key] = redactValue(entry, secrets);
      }
    }
    return result;
  }
  return value;
}
function orderSecrets(secrets) {
  return [...new Set(secrets.filter((secret) => secret.length > 0))].sort((a, b) => b.length - a.length);
}
function redactTextSecrets(text, secrets) {
  const ordered = orderSecrets(secrets);
  return redactString(text, ordered);
}
function redactValueSecrets(value, secrets) {
  const ordered = orderSecrets(secrets);
  return redactValue(value, ordered);
}
function redactSnapshotSecrets(snapshot, secrets) {
  const ordered = orderSecrets(secrets);
  return redactValue(snapshot, ordered);
}
function sanitizeSnapshot(snapshot, secrets, persistThinking) {
  const sanitized = truncateSnapshot(redactSnapshotSecrets(snapshot, secrets));
  if (!persistThinking && Array.isArray(sanitized.events)) {
    return {
      ...sanitized,
      events: sanitized.events.filter((event) => event.kind !== "thinking")
    };
  }
  return sanitized;
}
function snapshotRecency(snapshot) {
  return snapshot.finished_at_ms ?? snapshot.started_at_ms;
}
var HISTORY_LOCK_STALE_MS = 5e3;
function acquireHistoryLock(lockPath) {
  const dir = path14.dirname(lockPath);
  try {
    fs12.mkdirSync(dir, { recursive: true, mode: 448 });
  } catch {
  }
  const deadline = Date.now() + 250;
  for (; ; ) {
    try {
      const fd = fs12.openSync(lockPath, "wx", 384);
      try {
        fs12.writeFileSync(fd, `${process.pid}:${Date.now()}
`, "utf8");
      } finally {
        fs12.closeSync(fd);
      }
      return true;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (code !== "EEXIST") return false;
      try {
        const stat = fs12.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > HISTORY_LOCK_STALE_MS) {
          fs12.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) return false;
      const pauseUntil = Date.now() + 10;
      while (Date.now() < pauseUntil) {
      }
    }
  }
}
function releaseHistoryLock(lockPath) {
  try {
    fs12.rmSync(lockPath, { force: true });
  } catch {
  }
}
var HistoryStore = class {
  path;
  maxEntries;
  debounceMs;
  pending = null;
  pendingRemoved = /* @__PURE__ */ new Set();
  timer = null;
  isEnabled;
  redactSecrets;
  persistThinking;
  constructor(options) {
    this.path = options.path;
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_HISTORY_JOBS);
    this.debounceMs = Math.max(0, options.debounceMs ?? 75);
    this.isEnabled = options.isEnabled;
    this.redactSecrets = options.redactSecrets;
    this.persistThinking = options.persistThinking;
  }
  setEnabledPredicate(fn) {
    this.isEnabled = fn;
  }
  setRedactionSecretsProvider(fn) {
    this.redactSecrets = fn;
  }
  setPersistThinkingProvider(fn) {
    this.persistThinking = fn;
  }
  secrets() {
    try {
      return this.redactSecrets?.() ?? [];
    } catch {
      return [];
    }
  }
  shouldPersistThinking() {
    try {
      return this.persistThinking?.() === true;
    } catch {
      return false;
    }
  }
  readExisting() {
    if (!fs12.existsSync(this.path)) return [];
    try {
      const text = fs12.readFileSync(this.path, "utf8");
      const parsed = JSON.parse(text);
      const jobs = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" && Array.isArray(parsed.jobs) ? parsed.jobs : [];
      return jobs.filter(isSnapshotLike);
    } catch {
      return [];
    }
  }
  rewriteSanitizedHistory(snapshots) {
    const payload = {
      version: 1,
      updated_at_ms: Date.now(),
      jobs: snapshots
    };
    const lockPath = `${this.path}.lock`;
    const acquiredLock = acquireHistoryLock(lockPath);
    try {
      atomicWriteFileSync(this.path, `${JSON.stringify(payload)}
`);
    } catch {
    } finally {
      if (acquiredLock) releaseHistoryLock(lockPath);
    }
  }
  load() {
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    const rawSnapshots = this.readExisting();
    let changed = false;
    const sanitized = rawSnapshots.map((snapshot) => {
      const next = sanitizeSnapshot(snapshot, secrets, persistThinking);
      if (JSON.stringify(next) !== JSON.stringify(snapshot)) changed = true;
      return next;
    });
    const loaded = sanitized.sort((a, b) => snapshotRecency(b) - snapshotRecency(a)).slice(0, this.maxEntries);
    if (rawSnapshots.length > this.maxEntries) changed = true;
    if (changed) this.rewriteSanitizedHistory(loaded);
    return loaded;
  }
  schedule(snapshots, removedJobIds = []) {
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    this.pending = snapshots.map((snapshot) => sanitizeSnapshot(snapshot, secrets, persistThinking)).sort((a, b) => snapshotRecency(b) - snapshotRecency(a)).slice(0, this.maxEntries);
    for (const id of removedJobIds) {
      if (id) this.pendingRemoved.add(id);
    }
    for (const snapshot of this.pending) {
      this.pendingRemoved.delete(snapshot.job_id);
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.debounceMs);
    this.timer.unref?.();
  }
  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const pending = this.pending;
    const removed = this.pendingRemoved;
    this.pending = null;
    this.pendingRemoved = /* @__PURE__ */ new Set();
    if (this.isEnabled && !this.isEnabled()) return;
    const secrets = this.secrets();
    const persistThinking = this.shouldPersistThinking();
    const lockPath = `${this.path}.lock`;
    const acquiredLock = acquireHistoryLock(lockPath);
    try {
      const byId = /* @__PURE__ */ new Map();
      for (const existing of this.readExisting()) {
        byId.set(existing.job_id, existing);
      }
      for (const id of removed) {
        byId.delete(id);
      }
      for (const snapshot of pending) {
        byId.set(snapshot.job_id, snapshot);
      }
      const jobs = [...byId.values()].map((snapshot) => sanitizeSnapshot(snapshot, secrets, persistThinking)).sort((a, b) => snapshotRecency(b) - snapshotRecency(a)).slice(0, this.maxEntries);
      const payload = {
        version: 1,
        updated_at_ms: Date.now(),
        jobs
      };
      try {
        atomicWriteFileSync(this.path, `${JSON.stringify(payload)}
`);
      } catch {
      }
    } finally {
      if (acquiredLock) releaseHistoryLock(lockPath);
    }
  }
  clear() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    this.pendingRemoved = /* @__PURE__ */ new Set();
    try {
      fs12.rmSync(this.path, { force: true });
    } catch {
    }
  }
};

// mcp-server/src/usage-analytics.ts
var VALID_RANGES = /* @__PURE__ */ new Set(["all", "24h", "7d", "30d"]);
var INCLUSIVE_CACHE_BACKENDS = /* @__PURE__ */ new Set([
  "codex",
  "gemini",
  "copilot"
]);
var SUBSTANTIVE_EVENT_KINDS = /* @__PURE__ */ new Set([
  "thinking",
  "message",
  "tool_call"
]);
var MIN_TPS_WINDOW_SECONDS = 0.25;
var MAX_LEGACY_TTFT_MS = 24 * 60 * 60 * 1e3;
var LEGACY_FINISH_SKEW_MS = 1e3;
var RECENT_RUNS_LIMIT = 50;
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function round1(value) {
  return Math.round(value * 10) / 10;
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
function nonNegative(value) {
  const n = finiteNumber(value);
  return n !== void 0 && n > 0 ? n : 0;
}
function isSubstantiveEventKind(kind) {
  return typeof kind === "string" && SUBSTANTIVE_EVENT_KINDS.has(kind);
}
function computePromptTokens(backend, usage) {
  if (!usage) return null;
  const inputRaw = finiteNumber(usage.input_tokens);
  const cacheReadRaw = finiteNumber(usage.cache_read_tokens);
  const cacheCreationRaw = finiteNumber(usage.cache_creation_tokens);
  if (inputRaw === void 0 && cacheReadRaw === void 0 && cacheCreationRaw === void 0) {
    return null;
  }
  const input = inputRaw ?? 0;
  const cacheRead = cacheReadRaw ?? 0;
  const cacheCreation = cacheCreationRaw ?? 0;
  const inclusive = typeof backend === "string" && INCLUSIVE_CACHE_BACKENDS.has(backend.toLowerCase());
  if (cacheRead > input) return input + cacheRead + cacheCreation;
  if (inclusive) return Math.max(input, cacheRead) + cacheCreation;
  return input + cacheRead + cacheCreation;
}
function computeJobTotalTokens(backend, usage) {
  if (!usage) return 0;
  const explicitTotal = finiteNumber(usage.total_tokens);
  if (explicitTotal !== void 0) return Math.max(0, explicitTotal);
  const prompt = computePromptTokens(backend, usage) ?? 0;
  const output = nonNegative(usage.output_tokens);
  return prompt + output;
}
function computeCacheHitPct(backend, usage) {
  if (!usage) return null;
  const cacheRead = finiteNumber(usage.cache_read_tokens);
  if (cacheRead === void 0 || cacheRead <= 0) return null;
  const denominator = computePromptTokens(backend, usage);
  if (denominator === null || denominator <= 0) return null;
  const pct = cacheRead / denominator * 100;
  return round1(Math.min(100, Math.max(0, pct)));
}
function isHeadTruncatedEvents(events, eventCount) {
  if (!Array.isArray(events) || events.length === 0) return false;
  if (eventCount !== void 0 && Number.isFinite(eventCount) && eventCount > events.length) {
    return true;
  }
  const firstSeq = finiteNumber(events[0]?.seq);
  if (firstSeq !== void 0 && firstSeq > 2) {
    return true;
  }
  return false;
}
function findFirstSubstantiveEvent(events) {
  if (!Array.isArray(events)) return null;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (!isSubstantiveEventKind(event.kind)) continue;
    if (finiteNumber(event.ts_ms) === void 0) continue;
    return event;
  }
  return null;
}
function computeJobTelemetry(input, nowMs) {
  const startedAt = finiteNumber(input.started_at_ms) ?? 0;
  const runStarted = finiteNumber(input.run_started_at_ms);
  const rawFirstToken = finiteNumber(input.first_token_at_ms);
  const finishedAt = finiteNumber(input.finished_at_ms);
  let effectiveFirstToken = rawFirstToken ?? null;
  let ttftMs = null;
  if (rawFirstToken !== void 0) {
    const base = runStarted ?? startedAt;
    ttftMs = Math.max(0, Math.round(rawFirstToken - base));
  } else if (!isHeadTruncatedEvents(input.events, input.event_count)) {
    const event = findFirstSubstantiveEvent(input.events);
    if (event) {
      const eventTs = event.ts_ms;
      const candidate = eventTs - startedAt;
      const reasonable = candidate >= 0 && candidate <= MAX_LEGACY_TTFT_MS && (finishedAt === void 0 || eventTs <= finishedAt + LEGACY_FINISH_SKEW_MS);
      if (reasonable) {
        ttftMs = Math.round(candidate);
        effectiveFirstToken = eventTs;
      }
    }
  }
  const resolvedNow = finiteNumber(nowMs) ?? finiteNumber(input.now_ms) ?? finiteNumber(input.now);
  const endMs = finishedAt ?? resolvedNow ?? startedAt;
  const outputTokens = finiteNumber(input.tps_output_tokens) ?? finiteNumber(input.usage?.output_tokens);
  const rawGenMs = finiteNumber(input.generation_ms);
  const effectiveEventCount = Math.max(
    finiteNumber(input.event_count) ?? 0,
    Array.isArray(input.events) ? input.events.length : 0
  );
  const isLegacyMultiTurnPi = typeof input.backend === "string" && input.backend.toLowerCase() === "pi" && rawGenMs === void 0 && effectiveEventCount > 6;
  let outputTps = null;
  let outputWindowSeconds = null;
  if (!isLegacyMultiTurnPi && outputTokens !== void 0 && outputTokens > 0) {
    let windowSeconds = null;
    if (rawGenMs !== void 0) {
      if (rawGenMs >= MIN_TPS_WINDOW_SECONDS * 1e3) {
        windowSeconds = rawGenMs / 1e3;
      }
    } else {
      const generationStart = effectiveFirstToken ?? runStarted ?? startedAt;
      windowSeconds = (endMs - generationStart) / 1e3;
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
    cache_hit_pct: cacheHitPct
  };
}
function createAggregate() {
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
    total_elapsed_seconds: 0
  };
}
function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round1(sorted[mid]);
  return round1((sorted[mid - 1] + sorted[mid]) / 2);
}
function aggregateCacheHitPct(agg) {
  if (agg.cache_numerator <= 0 || agg.prompt_denominator <= 0) return null;
  const pct = agg.cache_numerator / agg.prompt_denominator * 100;
  return round1(Math.min(100, Math.max(0, pct)));
}
function normalizeRange(range) {
  if (typeof range === "string" && VALID_RANGES.has(range)) {
    return range;
  }
  return "all";
}
function rangeCutoff(range, now) {
  switch (range) {
    case "24h":
      return now - 24 * 60 * 60 * 1e3;
    case "7d":
      return now - 7 * 24 * 60 * 60 * 1e3;
    case "30d":
      return now - 30 * 24 * 60 * 60 * 1e3;
    case "all":
    default:
      return null;
  }
}
function normalizeWorkdirForGroup(workdir) {
  if (!workdir) return null;
  const cleaned = workdir.trim();
  if (!cleaned) return null;
  return cleaned.replace(/\\/g, "/").toLowerCase();
}
function buildJobRollup(job, now) {
  const usage = job.usage ?? null;
  const effectiveEventCount = Math.max(
    finiteNumber(job.event_count) ?? 0,
    finiteNumber(job.lastSeq) ?? 0,
    Array.isArray(job.events) ? job.events.length : 0
  );
  const liveGenMs = typeof job.effectiveGenerationMs === "function" ? job.effectiveGenerationMs(now) : job.generation_ms;
  const finalAttemptOutputTokens = finiteNumber(job.final_attempt_usage?.output_tokens) ?? finiteNumber(usage?.output_tokens);
  const telemetry = computeJobTelemetry(
    {
      backend: job.backend,
      started_at_ms: job.started_at_ms,
      run_started_at_ms: job.run_started_at_ms,
      first_token_at_ms: job.first_token_at_ms,
      generation_ms: liveGenMs,
      finished_at_ms: job.finished_at_ms,
      last_event_at_ms: job.last_event_at_ms,
      event_count: effectiveEventCount > 0 ? effectiveEventCount : void 0,
      events: job.events,
      usage,
      tps_output_tokens: finalAttemptOutputTokens
    },
    now
  );
  const ttftMs = telemetry.ttft_ms ?? (finiteNumber(job.ttft_ms) !== void 0 ? job.ttft_ms : null);
  const outputTps = telemetry.output_tps ?? (finiteNumber(job.output_tps) !== void 0 ? job.output_tps : null);
  const cacheHitPct = telemetry.cache_hit_pct ?? (finiteNumber(job.cache_hit_pct) !== void 0 ? job.cache_hit_pct : null);
  const startedAt = finiteNumber(job.started_at_ms) ?? 0;
  const finishedAt = finiteNumber(job.finished_at_ms) ?? null;
  const status = typeof job.status === "string" ? job.status : "queued";
  let endForElapsed;
  if (finishedAt !== null) {
    endForElapsed = finishedAt;
  } else if ((status === "done" || status === "error" || status === "cancelled") && finiteNumber(job.elapsed_seconds) !== void 0) {
    endForElapsed = startedAt + job.elapsed_seconds * 1e3;
  } else {
    endForElapsed = now;
  }
  const elapsedSeconds = round2(
    Math.max(0, (endForElapsed - startedAt) / 1e3)
  );
  const inputTokens = nonNegative(usage?.input_tokens);
  const outputTokens = nonNegative(usage?.output_tokens);
  const rawCacheReadTokens = nonNegative(usage?.cache_read_tokens);
  const reasoningTokens = nonNegative(usage?.reasoning_tokens);
  const promptTokens = computePromptTokens(job.backend, usage) ?? 0;
  const cacheReadTokens = Math.min(promptTokens, rawCacheReadTokens);
  const uncachedInputTokens = Math.max(0, promptTokens - cacheReadTokens);
  const totalTokens = computeJobTotalTokens(job.backend, usage);
  const eventLastTs = Array.isArray(job.events) && job.events.length > 0 ? finiteNumber(job.events[job.events.length - 1]?.ts_ms) : void 0;
  const lastActivityMs = Math.max(
    startedAt,
    finishedAt ?? 0,
    finiteNumber(job.last_event_at_ms) ?? 0,
    eventLastTs ?? 0
  );
  const harnessId = typeof job.harness_id === "string" && job.harness_id.trim() ? job.harness_id.trim() : String(job.backend);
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
    conversationId: typeof job.conversation_id === "string" && job.conversation_id.trim() ? job.conversation_id.trim() : null,
    conversationTitle: typeof job.conversation_title === "string" && job.conversation_title.trim() ? job.conversation_title.trim() : null,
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
    promptTokens
  };
}
function addToAggregate(agg, rollup) {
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
    if (rollup.outputWindowSeconds !== null && rollup.outputWindowSeconds >= MIN_TPS_WINDOW_SECONDS && rollup.tpsOutputTokens > 0) {
      agg.tps_output_tokens_sum += rollup.tpsOutputTokens;
      agg.tps_window_seconds_sum += rollup.outputWindowSeconds;
    }
  }
  agg.total_elapsed_seconds += rollup.elapsedSeconds;
}
function aggregateThroughput(agg) {
  if (agg.tps_window_seconds_sum >= MIN_TPS_WINDOW_SECONDS && agg.tps_output_tokens_sum > 0) {
    return round1(agg.tps_output_tokens_sum / agg.tps_window_seconds_sum);
  }
  return average(agg.tps_sum, agg.tps_count);
}
function average(sum, count) {
  if (count <= 0) return null;
  return round1(sum / count);
}
function computeUsageAnalytics(jobs, options = {}) {
  const now = finiteNumber(options.now_ms) ?? finiteNumber(options.now) ?? Date.now();
  const range = normalizeRange(options.range);
  const cutoff = rangeCutoff(range, now);
  const conversationFilter = typeof options.conversation_id === "string" && options.conversation_id.trim() ? options.conversation_id.trim() : null;
  const rollups = [];
  for (const job of jobs) {
    if (!job || typeof job !== "object") continue;
    if (typeof job.job_id !== "string" || !job.job_id) continue;
    const startedAt = finiteNumber(job.started_at_ms);
    if (startedAt === void 0) continue;
    if (cutoff !== null && startedAt < cutoff) continue;
    if (conversationFilter !== null) {
      const convId = typeof job.conversation_id === "string" ? job.conversation_id.trim() : null;
      if (convId !== conversationFilter) continue;
    }
    rollups.push(buildJobRollup(job, now));
  }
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
  const totals = {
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
    total_elapsed_seconds: round2(totalsAgg.total_elapsed_seconds)
  };
  const modelBuckets = /* @__PURE__ */ new Map();
  const getOrCreateModelBucket = (harnessId, backend, model) => {
    const key = `${harnessId}:${model}`;
    let bucket = modelBuckets.get(key);
    if (!bucket) {
      bucket = {
        key,
        harness_id: harnessId,
        backend,
        model,
        agg: createAggregate()
      };
      modelBuckets.set(key, bucket);
    }
    return bucket;
  };
  for (const rollup of rollups) {
    const priorAttempts = Array.isArray(rollup.job.prior_attempts) ? rollup.job.prior_attempts : [];
    const hasDifferentPriorModel = priorAttempts.some(
      (attempt) => attempt && (attempt.harness_id !== rollup.harnessId || attempt.model !== rollup.model)
    );
    if (priorAttempts.length > 0 && hasDifferentPriorModel) {
      for (const attempt of priorAttempts) {
        if (!attempt || !attempt.usage) continue;
        const pBucket = getOrCreateModelBucket(
          attempt.harness_id || String(attempt.backend),
          String(attempt.backend),
          attempt.model || ""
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
      const finalRollup = {
        ...rollup,
        inputTokens: fInput,
        uncachedInputTokens: fUncached,
        promptTokens: fPrompt,
        outputTokens: fOut,
        tpsOutputTokens: fOut,
        cacheReadTokens: fCache,
        reasoningTokens: fReason,
        totalTokens: fTotal
      };
      const bucket = getOrCreateModelBucket(
        rollup.harnessId,
        rollup.backend,
        rollup.model
      );
      addToAggregate(bucket.agg, finalRollup);
    } else {
      const bucket = getOrCreateModelBucket(
        rollup.harnessId,
        rollup.backend,
        rollup.model
      );
      addToAggregate(bucket.agg, rollup);
    }
  }
  const by_model = [...modelBuckets.values()].map((bucket) => ({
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
    total_elapsed_seconds: round2(bucket.agg.total_elapsed_seconds)
  })).sort((a, b) => {
    if (b.total_tokens !== a.total_tokens) {
      return b.total_tokens - a.total_tokens;
    }
    return b.job_count - a.job_count;
  });
  const conversationBuckets = /* @__PURE__ */ new Map();
  for (const rollup of rollups) {
    const normalizedWorkdir = normalizeWorkdirForGroup(rollup.workdir);
    const groupKey = rollup.conversationId ? `conv:${rollup.conversationId}` : normalizedWorkdir ? `ws:${normalizedWorkdir}` : "unlinked";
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
        workers: []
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
  const by_conversation = [...conversationBuckets.values()].map((bucket) => {
    const workers = [...bucket.workers].sort((a, b) => b.startedAt - a.startedAt).map((rollup) => ({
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
      usage: rollup.usage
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
      workers
    };
  }).sort((a, b) => b.last_activity_ms - a.last_activity_ms);
  const recent_runs = [...rollups].sort((a, b) => {
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return b.lastActivityMs - a.lastActivityMs;
  }).slice(0, RECENT_RUNS_LIMIT).map((rollup) => ({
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
    conversation_title: rollup.conversationTitle
  }));
  return {
    range,
    generated_at_ms: now,
    totals,
    by_model,
    by_conversation,
    recent_runs
  };
}

// mcp-server/src/jobs.ts
var MAX_PENDING_FOLLOWUPS = 10;
function ensureFollowupId(item) {
  if (typeof item.followup_id !== "string" || !item.followup_id.trim()) {
    item.followup_id = `fu_${randomBytes2(4).toString("hex")}`;
  }
  return item;
}
function makeFollowupView(item, index) {
  ensureFollowupId(item);
  return {
    followup_id: item.followup_id,
    index,
    prompt: item.prompt,
    reasoning_effort: item.reasoning_effort ?? null,
    label: item.label ?? null,
    requested_at_ms: item.requested_at_ms
  };
}
function isNonRetryableWorkerError(error) {
  if (!error) return false;
  const text = error.toLowerCase();
  return [
    /cyber_policy/,
    /invalid_prompt/,
    /safety filter/,
    /\bhttp\s*(400|401|403|404)\b/,
    /\bstatus\s*(400|401|403|404)\b/,
    /knows no model/,
    /model not found/,
    /does not support sandbox/,
    /full-access mode .* is disabled/,
    /\bunauthorized\b/,
    /\bforbidden\b/,
    /authentication failed/,
    /invalid api key/
  ].some((pattern) => pattern.test(text));
}
function isTerminalStatus(status) {
  return status === "done" || status === "error" || status === "cancelled";
}
var USAGE_TOKEN_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "reasoning_tokens"
];
function usageComponentsTotal(usage) {
  if (!usage) return 0;
  return Math.max(0, usage.input_tokens ?? 0) + Math.max(0, usage.cache_read_tokens ?? 0) + Math.max(0, usage.output_tokens ?? 0);
}
function addUsageTotals(base, extra) {
  if (!base && !extra) return null;
  const result = { ...base ?? {} };
  for (const key of USAGE_TOKEN_KEYS) {
    const extraValue = extra?.[key];
    if (typeof extraValue === "number" && Number.isFinite(extraValue)) {
      result[key] = Math.max(0, result[key] ?? 0) + Math.max(0, extraValue);
    }
  }
  const baseTotal = base?.total_tokens;
  const extraTotal = extra?.total_tokens;
  if (baseTotal !== void 0 || extraTotal !== void 0) {
    const baseEffective = baseTotal !== void 0 ? Math.max(0, baseTotal) : usageComponentsTotal(base);
    const extraEffective = extraTotal !== void 0 ? Math.max(0, extraTotal) : usageComponentsTotal(extra);
    result.total_tokens = baseEffective + extraEffective;
  }
  return result;
}
function makeActivity(title, text) {
  const cleanTitle = singleLine(title) || "event";
  const cleanText = singleLine(text);
  const combined = cleanText ? `${cleanTitle}: ${cleanText}` : cleanTitle;
  if (combined.length <= MAX_ACTIVITY_CHARS) return combined;
  return `${combined.slice(0, MAX_ACTIVITY_CHARS - 1)}\u2026`;
}
var Job = class {
  job_id;
  prompt;
  label;
  backend;
  harness_id;
  model;
  reasoning_effort;
  workdir;
  order;
  worktree;
  _status = "queued";
  session_id = null;
  started_at_ms;
  finished_at_ms = null;
  run_started_at_ms = null;
  first_token_at_ms = null;
  generation_ms = null;
  genSpanStartMs = null;
  final_output = null;
  error = null;
  exit_code = null;
  usage = null;
  committedUsage = null;
  currentAttemptUsage = null;
  priorAttempts = [];
  from_history = false;
  events = [];
  lastSeq = 0;
  last_activity = "queued";
  last_event_at_ms;
  fallback_used = false;
  fallback_from = null;
  fallbackCandidate = null;
  context_files;
  conversation_id = null;
  conversation_title = null;
  role = null;
  agent_name = null;
  child = null;
  lastSpawnedChild = null;
  cancelled = false;
  _pendingFollowups = [];
  transport = null;
  steered_live_count = 0;
  liveTurnHandle = null;
  interruptingPreserveSession = false;
  steered_to_job_id = null;
  steered_from_job_id = null;
  originSandbox;
  effectiveSandbox;
  originWorktreeFlag;
  intendedResumeSessionId = null;
  done;
  resolveDoneFn;
  now;
  onSession;
  onActivity;
  cancelController = new AbortController();
  constructor(params) {
    this.job_id = params.job_id;
    this.prompt = params.prompt;
    this.label = params.label;
    this.backend = params.backend;
    this.harness_id = params.harness_id ?? params.backend;
    this.model = params.model;
    this.reasoning_effort = params.reasoning_effort;
    this.workdir = params.workdir;
    this.worktree = params.worktree;
    this.order = params.order;
    this.now = params.now;
    this.onSession = params.onSession;
    this.onActivity = params.onActivity;
    this.started_at_ms = params.started_at_ms ?? params.now();
    this.last_event_at_ms = this.started_at_ms;
    if (params.context_files !== void 0) {
      this.context_files = [...params.context_files];
    }
    this.conversation_id = params.conversation_id?.trim() || null;
    this.conversation_title = params.conversation_title?.trim() || null;
    this.role = params.role ?? null;
    this.agent_name = params.agent_name?.trim() || null;
    this.fallbackCandidate = params.fallbackCandidate ?? null;
    this.from_history = params.from_history === true;
    this.originSandbox = params.originSandbox;
    this.effectiveSandbox = params.effectiveSandbox;
    this.originWorktreeFlag = params.originWorktreeFlag === true;
    this.intendedResumeSessionId = params.intendedResumeSessionId?.trim() || null;
    this.done = new Promise((resolve) => {
      this.resolveDoneFn = resolve;
    });
  }
  get status() {
    return this._status;
  }
  get pendingFollowups() {
    return this._pendingFollowups;
  }
  set pendingFollowups(items) {
    this._pendingFollowups = (Array.isArray(items) ? items : []).map(
      ensureFollowupId
    );
  }
  set status(value) {
    if (value === "running" && this.run_started_at_ms === null && !this.from_history) {
      this.run_started_at_ms = this.now();
    }
    if (isTerminalStatus(value)) {
      this.markGenerationEnd();
    }
    this._status = value;
  }
  resolveDone() {
    this.resolveDoneFn();
  }
  get cancelSignal() {
    return this.cancelController.signal;
  }
  abort() {
    if (!this.cancelController.signal.aborted) {
      this.cancelController.abort();
    }
  }
  addEvent(kind, title, text) {
    const safeTitle = title || kind;
    const clipped = clipText(text ?? "", MAX_EVENT_TEXT_CHARS);
    this.lastSeq += 1;
    const now = this.now();
    const event = {
      seq: this.lastSeq,
      ts_ms: now,
      kind,
      title: safeTitle,
      text: clipped
    };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS_PER_JOB) {
      this.events.splice(0, this.events.length - MAX_EVENTS_PER_JOB);
    }
    if (this.status === "running" && this.first_token_at_ms === null && isSubstantiveEventKind(kind)) {
      this.first_token_at_ms = now;
    }
    this.last_activity = makeActivity(safeTitle, clipped);
    this.last_event_at_ms = now;
    this.notifyActivity();
  }
  updateActivity(text) {
    this.last_event_at_ms = this.now();
    const clean = singleLine(text);
    if (!clean) return;
    this.last_activity = clean.length <= MAX_ACTIVITY_CHARS ? clean : `${clean.slice(0, MAX_ACTIVITY_CHARS - 1)}\u2026`;
    this.notifyActivity();
  }
  notifyActivity() {
    try {
      this.onActivity?.();
    } catch {
    }
  }
  setSessionId(sessionId) {
    const id = sessionId.trim();
    if (!id || id === this.session_id) return;
    this.session_id = id;
    this.onSession?.(id);
  }
  setUsage(usage) {
    if (!usage) return;
    this.currentAttemptUsage = { ...usage };
    this.usage = addUsageTotals(this.committedUsage, this.currentAttemptUsage);
  }
  get final_attempt_usage() {
    return this.currentAttemptUsage ? { ...this.currentAttemptUsage } : null;
  }
  get prior_attempts() {
    return this.priorAttempts;
  }
  hydrateAttemptUsage(finalAttemptUsage, priorAttempts) {
    if (finalAttemptUsage) {
      this.currentAttemptUsage = { ...finalAttemptUsage };
    }
    if (Array.isArray(priorAttempts)) {
      this.priorAttempts = priorAttempts.map((attempt) => ({
        backend: attempt.backend,
        harness_id: attempt.harness_id,
        model: attempt.model,
        usage: { ...attempt.usage }
      }));
    }
  }
  beginNewAttempt(now) {
    this.markGenerationEnd();
    if (this.currentAttemptUsage) {
      this.priorAttempts.push({
        backend: this.backend,
        harness_id: this.harness_id,
        model: this.model,
        usage: { ...this.currentAttemptUsage }
      });
    }
    if (this.usage) {
      this.committedUsage = { ...this.usage };
    }
    this.currentAttemptUsage = null;
    this.first_token_at_ms = null;
    this.generation_ms = null;
    this.genSpanStartMs = null;
    this.run_started_at_ms = now;
    this.liveTurnHandle = null;
    this.interruptingPreserveSession = false;
  }
  markFirstToken() {
    if (this._status !== "running") return;
    if (this.first_token_at_ms === null) {
      this.first_token_at_ms = this.now();
    }
    this.markGenerationStart();
  }
  markGenerationStart() {
    if (this._status !== "running") return;
    if (this.genSpanStartMs === null) {
      this.genSpanStartMs = this.now();
    }
  }
  markGenerationEnd() {
    if (this.genSpanStartMs === null) return;
    const elapsed = Math.max(0, this.now() - this.genSpanStartMs);
    this.generation_ms = (this.generation_ms ?? 0) + elapsed;
    this.genSpanStartMs = null;
  }
  effectiveGenerationMs(now = this.now()) {
    const active = this.genSpanStartMs !== null && !isTerminalStatus(this._status) ? Math.max(0, now - this.genSpanStartMs) : 0;
    const total = (this.generation_ms ?? 0) + active;
    return total > 0 ? Math.round(total) : null;
  }
  setChild(child) {
    this.child = child;
    if (child) {
      this.lastSpawnedChild = child;
    }
  }
  setLiveTurnHandle(handle) {
    this.liveTurnHandle = handle;
    this.notifyActivity();
  }
  queueFollowup(followup) {
    if (this.pendingFollowups.length >= MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${this.job_id} already has ${MAX_PENDING_FOLLOWUPS} queued follow-ups. Wait for the current turn to finish before queueing more.`
      );
    }
    ensureFollowupId(followup);
    this.pendingFollowups.push(followup);
    const preview = singleLine(followup.prompt).slice(0, PROMPT_PREVIEW_CHARS);
    this.addEvent(
      "status",
      "Follow-up queued",
      `Queued follow-up: ${preview}`
    );
  }
  queuedFollowupViews() {
    return this.pendingFollowups.map(
      (item, index) => makeFollowupView(item, index)
    );
  }
  summary(now = this.now()) {
    const endMs = this.finished_at_ms ?? now;
    const elapsedSeconds = Math.max(0, (endMs - this.started_at_ms) / 1e3);
    const genMs = this.effectiveGenerationMs(now);
    const telemetry = computeJobTelemetry(
      {
        backend: this.backend,
        started_at_ms: this.started_at_ms,
        run_started_at_ms: this.run_started_at_ms,
        first_token_at_ms: this.first_token_at_ms,
        generation_ms: genMs,
        finished_at_ms: this.finished_at_ms,
        event_count: Math.max(this.lastSeq, this.events.length),
        events: this.events,
        usage: this.usage,
        tps_output_tokens: this.currentAttemptUsage?.output_tokens ?? this.usage?.output_tokens
      },
      now
    );
    return {
      job_id: this.job_id,
      label: this.label,
      backend: this.backend,
      harness_id: this.harness_id,
      model: this.model,
      reasoning_effort: this.reasoning_effort,
      status: this.status,
      workdir: this.workdir,
      worktree: this.worktree,
      session_id: this.session_id,
      prompt_preview: this.prompt.slice(0, PROMPT_PREVIEW_CHARS),
      started_at_ms: this.started_at_ms,
      finished_at_ms: this.finished_at_ms,
      elapsed_seconds: Math.round(elapsedSeconds * 100) / 100,
      event_count: this.events.length,
      last_activity: this.last_activity,
      last_event_at_ms: this.last_event_at_ms,
      idle_seconds: isTerminalStatus(this.status) ? 0 : Math.max(0, Math.round((now - this.last_event_at_ms) / 1e3)),
      usage: this.usage ? { ...this.usage } : null,
      from_history: this.from_history,
      pending_followups: this.pendingFollowups.length,
      steered_to_job_id: this.steered_to_job_id,
      steered_from_job_id: this.steered_from_job_id,
      fallback_used: this.fallback_used,
      fallback_from: this.fallback_from,
      fallback_candidate: this.fallbackCandidate ?? null,
      conversation_id: this.conversation_id,
      conversation_title: this.conversation_title,
      role: this.role,
      agent_name: this.agent_name,
      sandbox: this.effectiveSandbox ?? this.originSandbox ?? null,
      run_started_at_ms: this.run_started_at_ms,
      first_token_at_ms: this.first_token_at_ms,
      generation_ms: genMs,
      ttft_ms: telemetry.ttft_ms,
      output_tps: telemetry.output_tps,
      cache_hit_pct: telemetry.cache_hit_pct,
      transport: this.transport,
      live_steerable: this.status === "running" && Boolean(this.liveTurnHandle?.supportsLiveSteer),
      steered_live_count: this.steered_live_count
    };
  }
  detail(now = this.now()) {
    const detail = {
      ...this.summary(now),
      prompt: this.prompt,
      final_output: this.final_output,
      error: this.error,
      queued_followups: this.queuedFollowupViews()
    };
    if (this.context_files !== void 0) {
      detail.context_files = [...this.context_files];
    }
    return detail;
  }
  historySnapshot(options = {}) {
    const persistThinking = options.persistThinking === true;
    const omitEvents = options.omitEvents === true;
    const snapshotEvents = omitEvents ? void 0 : persistThinking ? this.events.map((event) => ({ ...event })) : this.events.filter((event) => event.kind !== "thinking").map((event) => ({ ...event }));
    return {
      job_id: this.job_id,
      label: this.label,
      backend: this.backend,
      harness_id: this.harness_id,
      model: this.model,
      reasoning_effort: this.reasoning_effort,
      status: this.status,
      workdir: this.workdir,
      worktree: this.worktree,
      session_id: this.session_id,
      prompt_preview: this.prompt.slice(0, PROMPT_PREVIEW_CHARS),
      started_at_ms: this.started_at_ms,
      finished_at_ms: this.finished_at_ms,
      elapsed_seconds: this.summary().elapsed_seconds,
      event_count: this.events.length,
      last_activity: this.last_activity,
      usage: this.usage ? { ...this.usage } : null,
      prompt: this.prompt,
      final_output: this.final_output,
      error: this.error,
      events: snapshotEvents,
      ...options.transcriptSource !== void 0 ? { transcript_source: options.transcriptSource } : omitEvents ? { transcript_source: "cli" } : {},
      pending_followups: this.pendingFollowups.length,
      steered_to_job_id: this.steered_to_job_id,
      steered_from_job_id: this.steered_from_job_id,
      last_event_at_ms: this.last_event_at_ms,
      fallback_used: this.fallback_used,
      fallback_from: this.fallback_from,
      final_attempt_usage: this.currentAttemptUsage ? { ...this.currentAttemptUsage } : null,
      prior_attempts: this.priorAttempts.length > 0 ? this.priorAttempts.map((attempt) => ({
        ...attempt,
        usage: { ...attempt.usage }
      })) : void 0,
      origin_worktree: this.originWorktreeFlag,
      ...this.context_files !== void 0 ? { context_files: [...this.context_files] } : {},
      ...this.conversation_id !== null ? { conversation_id: this.conversation_id } : {},
      ...this.conversation_title !== null ? { conversation_title: this.conversation_title } : {},
      ...this.role !== null ? { role: this.role } : {},
      ...this.agent_name !== null ? { agent_name: this.agent_name } : {},
      ...this.originSandbox !== void 0 ? { origin_sandbox: this.originSandbox } : {},
      ...this.effectiveSandbox !== void 0 ? { effective_sandbox: this.effectiveSandbox } : {},
      checkpoint: !isTerminalStatus(this._status) ? true : void 0,
      run_started_at_ms: this.run_started_at_ms,
      first_token_at_ms: this.first_token_at_ms,
      transport: this.transport,
      steered_live_count: this.steered_live_count,
      ...this.effectiveGenerationMs() !== null ? { generation_ms: this.effectiveGenerationMs() } : {}
    };
  }
};
function hydrateHistoryJob(job, snapshot, options = {}) {
  const persistThinking = options.persistThinking === true;
  job.status = snapshot.status;
  job.finished_at_ms = snapshot.finished_at_ms ?? null;
  job.final_output = snapshot.final_output ?? null;
  job.error = snapshot.error ?? null;
  job.session_id = snapshot.session_id ?? null;
  job.usage = snapshot.usage ? { ...snapshot.usage } : null;
  job.steered_to_job_id = snapshot.steered_to_job_id ?? null;
  job.steered_from_job_id = snapshot.steered_from_job_id ?? null;
  job.last_activity = snapshot.last_activity ?? "Restored from history";
  job.last_event_at_ms = typeof snapshot.last_event_at_ms === "number" ? snapshot.last_event_at_ms : snapshot.finished_at_ms ?? snapshot.started_at_ms;
  job.fallback_used = snapshot.fallback_used === true;
  job.fallback_from = typeof snapshot.fallback_from === "string" ? snapshot.fallback_from : null;
  job.run_started_at_ms = typeof snapshot.run_started_at_ms === "number" ? snapshot.run_started_at_ms : null;
  job.first_token_at_ms = typeof snapshot.first_token_at_ms === "number" ? snapshot.first_token_at_ms : null;
  job.generation_ms = typeof snapshot.generation_ms === "number" && snapshot.generation_ms > 0 ? snapshot.generation_ms : null;
  job.transport = snapshot.transport ?? null;
  job.steered_live_count = typeof snapshot.steered_live_count === "number" && Number.isFinite(snapshot.steered_live_count) ? Math.max(0, Math.floor(snapshot.steered_live_count)) : 0;
  job.originWorktreeFlag = snapshot.origin_worktree === true || Boolean(snapshot.worktree);
  job.hydrateAttemptUsage(
    snapshot.final_attempt_usage,
    snapshot.prior_attempts
  );
  if (Array.isArray(snapshot.events)) {
    const events = persistThinking ? snapshot.events : snapshot.events.filter((event) => event.kind !== "thinking");
    job.events = events.map((event) => ({ ...event }));
    job.lastSeq = job.events.reduce(
      (max, event) => Math.max(max, event.seq ?? 0),
      0
    );
  }
}
var RETRY_SESSION_WORK_EVENT_KINDS = /* @__PURE__ */ new Set([
  "tool_call",
  "tool_result",
  "thinking",
  "command"
]);
function computeAttemptWorkScore(job, attemptSeqStart) {
  const outputTokens = job.final_attempt_usage?.output_tokens ?? 0;
  let substantiveEvents = 0;
  for (const event of job.events) {
    if (event.seq <= attemptSeqStart) continue;
    if (RETRY_SESSION_WORK_EVENT_KINDS.has(event.kind)) {
      substantiveEvents += 1;
    }
  }
  return outputTokens * 1e3 + substantiveEvents;
}
function recordFailedAttemptSession(job, outcome, attemptSeqStart, best) {
  if (outcome.isError !== true) return best;
  const sessionId = job.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim()) return best;
  const score = computeAttemptWorkScore(job, attemptSeqStart);
  if (!best || best.harnessId !== job.harness_id || best.model !== job.model || score > best.workScore) {
    return {
      sessionId,
      harnessId: job.harness_id,
      model: job.model,
      workScore: score
    };
  }
  return best;
}
var JobManager = class _JobManager {
  jobs = /* @__PURE__ */ new Map();
  semaphore;
  sessions;
  sessionPool = new LiveSessionPool();
  maxWorkers;
  maxStoredJobs;
  history;
  maxHistoryJobs;
  hasCliTranscript;
  now;
  env;
  isHistoryEnabled;
  redactSecrets;
  persistThinkingProvider;
  activeRuns = /* @__PURE__ */ new Map();
  orderCounter = 0;
  onJobTerminal;
  onJobStateChange;
  shuttingDown = false;
  lastActiveHistoryPersistAt = Number.NEGATIVE_INFINITY;
  static ACTIVE_HISTORY_PERSIST_INTERVAL_MS = 15e3;
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.maxWorkers = options.maxWorkers ?? getMaxWorkers(this.env);
    this.semaphore = new Semaphore(this.maxWorkers);
    this.sessions = options.sessions ?? new SessionStore();
    this.maxStoredJobs = Math.max(1, options.maxStoredJobs ?? MAX_STORED_JOBS);
    this.now = options.now ?? (() => Date.now());
    this.history = options.history;
    this.isHistoryEnabled = options.isHistoryEnabled;
    this.redactSecrets = options.redactSecrets;
    this.persistThinkingProvider = options.persistThinking;
    if (this.history && this.isHistoryEnabled) {
      this.history.setEnabledPredicate(this.isHistoryEnabled);
    }
    this.maxHistoryJobs = Math.max(1, options.maxHistoryJobs ?? MAX_HISTORY_JOBS);
    this.onJobTerminal = options.onJobTerminal;
    this.onJobStateChange = options.onJobStateChange;
    this.hasCliTranscript = options.hasCliTranscript;
  }
  setHasCliTranscriptProvider(fn) {
    this.hasCliTranscript = fn;
  }
  setJobTerminalHandler(fn) {
    this.onJobTerminal = fn;
  }
  setJobStateChangeHandler(fn) {
    this.onJobStateChange = fn;
  }
  emitJobStateChange(job) {
    try {
      this.onJobStateChange?.(job);
    } catch {
    }
  }
  isShuttingDown() {
    return this.shuttingDown;
  }
  queueFollowup(job, followup, options) {
    const position = options?.position === "front" ? "front" : "back";
    if (job.pendingFollowups.length >= MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${job.job_id} already has ${MAX_PENDING_FOLLOWUPS} queued follow-ups. Wait for the current turn to finish before queueing more.`
      );
    }
    job.pendingFollowups.forEach(ensureFollowupId);
    const item = ensureFollowupId(followup);
    if (position === "front") {
      job.pendingFollowups.unshift(item);
    } else {
      job.pendingFollowups.push(item);
    }
    const preview = singleLine(item.prompt).slice(0, PROMPT_PREVIEW_CHARS);
    job.addEvent(
      "status",
      position === "front" ? "Steer queued next" : "Follow-up queued",
      `Queued follow-up: ${preview}`
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    const index = position === "front" ? 0 : job.pendingFollowups.length - 1;
    return makeFollowupView(item, index);
  }
  locatePendingFollowup(job, selector) {
    job.pendingFollowups.forEach(ensureFollowupId);
    const id = typeof selector.followup_id === "string" ? selector.followup_id.trim() : "";
    if (id) {
      const idx = job.pendingFollowups.findIndex(
        (item) => item.followup_id === id
      );
      if (idx < 0) {
        throw new Error(
          `Queued follow-up with followup_id '${id}' was not found on job ${job.job_id}.`
        );
      }
      return idx;
    }
    const rawIndex = selector.index;
    if (typeof rawIndex === "number" && Number.isInteger(rawIndex)) {
      if (rawIndex < 0 || rawIndex >= job.pendingFollowups.length) {
        throw new Error(
          `Follow-up index ${rawIndex} is out of range for job ${job.job_id} (queue length: ${job.pendingFollowups.length}).`
        );
      }
      return rawIndex;
    }
    throw new Error(
      `Provide a non-empty followup_id or a 0-based followup_index for job ${job.job_id}.`
    );
  }
  editPendingFollowup(job, selector, patch) {
    const idx = this.locatePendingFollowup(job, selector);
    const len = job.pendingFollowups.length;
    if (patch.new_index !== void 0 && patch.new_index !== null) {
      if (!Number.isInteger(patch.new_index) || patch.new_index < 0 || patch.new_index >= len) {
        throw new Error(
          `new_index ${String(patch.new_index)} is out of range for job ${job.job_id} (queue length: ${len}).`
        );
      }
    }
    const item = job.pendingFollowups[idx];
    if (patch.prompt !== void 0) item.prompt = patch.prompt;
    if (patch.has_reasoning_effort) {
      item.reasoning_effort = patch.reasoning_effort ?? null;
    } else if (patch.reasoning_effort !== void 0) {
      item.reasoning_effort = patch.reasoning_effort;
    }
    if (patch.has_label) {
      item.label = patch.label ?? null;
    } else if (patch.label !== void 0) {
      item.label = patch.label;
    }
    if (patch.allow_user_gated_effort !== void 0) {
      item.allow_user_gated_effort = patch.allow_user_gated_effort;
    }
    let finalIndex = idx;
    if (patch.new_index !== void 0 && patch.new_index !== null) {
      job.pendingFollowups.splice(idx, 1);
      job.pendingFollowups.splice(patch.new_index, 0, item);
      finalIndex = patch.new_index;
    }
    const preview = singleLine(item.prompt).slice(0, PROMPT_PREVIEW_CHARS);
    job.addEvent(
      "status",
      "Follow-up updated",
      `Updated queued follow-up ${item.followup_id}: ${preview}`
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return makeFollowupView(item, finalIndex);
  }
  removePendingFollowup(job, selector) {
    const idx = this.locatePendingFollowup(job, selector);
    const item = job.pendingFollowups[idx];
    const view = makeFollowupView(item, idx);
    job.pendingFollowups.splice(idx, 1);
    const preview = singleLine(item.prompt).slice(0, PROMPT_PREVIEW_CHARS);
    job.addEvent(
      "status",
      "Follow-up removed",
      `Removed queued follow-up ${item.followup_id}: ${preview}`
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return view;
  }
  replacePendingFollowups(job, items) {
    if (items.length > MAX_PENDING_FOLLOWUPS) {
      throw new Error(
        `Job ${job.job_id} cannot have more than ${MAX_PENDING_FOLLOWUPS} queued follow-ups.`
      );
    }
    job.pendingFollowups = items.map(
      (item) => ensureFollowupId({ ...item })
    );
    job.addEvent(
      "status",
      "Follow-up queue updated",
      `Queue replaced with ${job.pendingFollowups.length} follow-up(s).`
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return job.queuedFollowupViews();
  }
  clearPendingFollowups(job) {
    const cleared = job.pendingFollowups.length;
    if (cleared === 0) return 0;
    job.pendingFollowups = [];
    job.addEvent(
      "status",
      "Follow-up queue cleared",
      `Cleared ${cleared} queued follow-up(s).`
    );
    this.emitJobStateChange(job);
    this.persistHistorySoon();
    return cleared;
  }
  maybePersistActiveHistory(job) {
    if (job.status !== "running") return;
    const now = this.now();
    if (now - this.lastActiveHistoryPersistAt < _JobManager.ACTIVE_HISTORY_PERSIST_INTERVAL_MS) {
      return;
    }
    this.lastActiveHistoryPersistAt = now;
    this.persistHistorySoon();
  }
  attachHistory(history, isEnabled) {
    this.history = history;
    this.isHistoryEnabled = isEnabled;
    if (isEnabled) {
      history.setEnabledPredicate(isEnabled);
    }
  }
  setRedactionSecretsProvider(fn) {
    this.redactSecrets = fn;
  }
  setPersistThinkingProvider(fn) {
    this.persistThinkingProvider = fn;
  }
  get size() {
    return this.jobs.size;
  }
  nowMs() {
    return this.now();
  }
  get(jobId) {
    return this.jobs.get(jobId);
  }
  isJobActive(jobId) {
    return this.activeRuns.has(jobId);
  }
  listSummaries(now = this.now()) {
    return [...this.jobs.values()].sort((a, b) => b.order - a.order).map((job) => job.summary(now));
  }
  createJob(params, options) {
    const protectedSet = options?.protectJobIds ? new Set(options.protectJobIds) : void 0;
    this.pruneForNewJob(protectedSet);
    const jobId = randomBytes2(6).toString("hex");
    const order = ++this.orderCounter;
    const job = new Job({
      job_id: jobId,
      prompt: params.prompt,
      label: params.label,
      backend: params.backend,
      harness_id: params.harness_id ?? params.backend,
      model: params.model,
      reasoning_effort: params.reasoning_effort,
      workdir: params.workdir,
      worktree: params.worktree ?? null,
      order,
      now: this.now,
      originSandbox: params.originSandbox,
      effectiveSandbox: params.effectiveSandbox,
      originWorktreeFlag: params.originWorktreeFlag,
      intendedResumeSessionId: params.intendedResumeSessionId ?? null,
      context_files: params.context_files,
      conversation_id: params.conversation_id ?? null,
      conversation_title: params.conversation_title ?? null,
      role: params.role ?? null,
      agent_name: params.agent_name ?? null,
      fallbackCandidate: params.fallbackCandidate ?? null,
      onSession: (sessionId) => {
        this.sessions.set(sessionId, {
          backend: job.backend,
          model: job.model,
          harness_id: job.harness_id,
          reasoning_effort: job.reasoning_effort,
          sandbox: job.originSandbox,
          role: job.role,
          worktree: job.worktree,
          agent_name: job.agent_name
        });
        this.persistHistorySoon();
      },
      onActivity: () => {
        this.maybePersistActiveHistory(job);
      }
    });
    const effortNote = job.reasoning_effort ? ` \xB7 ${job.reasoning_effort}` : "";
    job.addEvent(
      "status",
      "Queued",
      `Waiting for a worker slot (${job.backend} \xB7 ${job.model}${effortNote}).`
    );
    this.jobs.set(jobId, job);
    this.emitJobStateChange(job);
    return job;
  }
  loadHistory(snapshots) {
    if (snapshots.length === 0) return 0;
    let persistThinking = false;
    try {
      persistThinking = this.persistThinkingProvider?.() === true;
    } catch {
      persistThinking = false;
    }
    const ordered = [...snapshots].sort((a, b) => {
      const aTime = a.finished_at_ms ?? a.started_at_ms;
      const bTime = b.finished_at_ms ?? b.started_at_ms;
      return aTime - bTime;
    });
    let loaded = 0;
    for (const snapshot of ordered) {
      if (this.jobs.has(snapshot.job_id)) continue;
      if (this.jobs.size >= this.maxStoredJobs) break;
      const crashRecovered = snapshot.status === "running" || snapshot.status === "queued";
      const effectiveSnapshot = crashRecovered ? {
        ...snapshot,
        status: "error",
        finished_at_ms: snapshot.last_event_at_ms ?? snapshot.started_at_ms,
        error: "Interrupted by unexpected server crash or restart. Resume the session to continue."
      } : snapshot;
      const job = new Job({
        job_id: snapshot.job_id,
        prompt: snapshot.prompt ?? "",
        label: snapshot.label ?? null,
        backend: snapshot.backend,
        harness_id: snapshot.harness_id ?? snapshot.backend,
        model: snapshot.model,
        reasoning_effort: snapshot.reasoning_effort ?? null,
        workdir: snapshot.workdir ?? null,
        worktree: snapshot.worktree ?? null,
        order: ++this.orderCounter,
        now: this.now,
        started_at_ms: snapshot.started_at_ms,
        from_history: true,
        context_files: Array.isArray(snapshot.context_files) ? snapshot.context_files.filter(
          (entry) => typeof entry === "string"
        ) : void 0,
        conversation_id: typeof snapshot.conversation_id === "string" ? snapshot.conversation_id : null,
        conversation_title: typeof snapshot.conversation_title === "string" ? snapshot.conversation_title : null,
        role: snapshot.role === "execution" || snapshot.role === "advisor" ? snapshot.role : null,
        agent_name: typeof snapshot.agent_name === "string" ? snapshot.agent_name : null,
        originSandbox: snapshot.origin_sandbox,
        effectiveSandbox: snapshot.effective_sandbox,
        originWorktreeFlag: Boolean(
          snapshot.origin_worktree || snapshot.worktree
        )
      });
      hydrateHistoryJob(job, effectiveSnapshot, { persistThinking });
      if (crashRecovered) {
        job.addEvent(
          "status",
          "Crash recovered",
          job.error ?? "Interrupted by unexpected server crash or restart. Resume the session to continue."
        );
      }
      job.resolveDone();
      this.jobs.set(job.job_id, job);
      if (job.session_id) {
        this.sessions.set(job.session_id, {
          backend: job.backend,
          model: job.model,
          harness_id: job.harness_id,
          reasoning_effort: job.reasoning_effort,
          sandbox: job.originSandbox,
          role: job.role,
          worktree: job.worktree,
          origin_worktree: job.originWorktreeFlag,
          agent_name: job.agent_name,
          conversation_id: job.conversation_id,
          conversation_title: job.conversation_title
        });
      }
      loaded += 1;
    }
    return loaded;
  }
  exportHistorySnapshots(limit = this.maxHistoryJobs) {
    const secrets = this.redactSecrets?.() ?? [];
    let persistThinking = false;
    try {
      persistThinking = this.persistThinkingProvider?.() === true;
    } catch {
      persistThinking = false;
    }
    return [...this.jobs.values()].filter(
      (job) => isTerminalStatus(job.status) || (job.status === "running" || job.status === "queued") && (job.run_started_at_ms !== null || job.session_id !== null)
    ).sort((a, b) => {
      const aFinished = a.finished_at_ms ?? a.started_at_ms;
      const bFinished = b.finished_at_ms ?? b.started_at_ms;
      return bFinished - aFinished;
    }).slice(0, this.maxHistoryJobs).map((job) => {
      const omitEvents = isTerminalStatus(job.status) && Boolean(job.session_id && job.session_id.trim()) && this.hasCliTranscript?.(job) === true;
      return redactSnapshotSecrets(
        job.historySnapshot({
          persistThinking,
          ...omitEvents ? { omitEvents: true, transcriptSource: "cli" } : isTerminalStatus(job.status) ? { transcriptSource: "plugin" } : {}
        }),
        secrets
      );
    }).slice(0, Math.max(1, limit));
  }
  persistHistorySoon(removedJobIds = []) {
    if (!this.history) return;
    if (this.isHistoryEnabled && !this.isHistoryEnabled()) return;
    this.history.schedule(
      this.exportHistorySnapshots(),
      removedJobIds
    );
  }
  flushHistory() {
    this.history?.flush();
  }
  startJob(job, prep) {
    const shutdownReason = "Interrupted by server shutdown / reload.";
    if (this.shuttingDown) {
      this.cancelForShutdown(job, shutdownReason);
      return Promise.resolve();
    }
    const run = (async () => {
      let release = null;
      try {
        release = await this.semaphore.acquire(job.cancelSignal);
        if (this.shuttingDown) {
          this.cancelForShutdown(job, shutdownReason);
          return;
        }
        if (job.status !== "queued" || job.cancelled) return;
        if (prep.prepareWorkspace) {
          const workspace = prep.prepareWorkspace();
          prep.worktree = workspace.worktree;
          prep.cwd = workspace.cwd;
          job.worktree = workspace.worktree;
          if (job.cancelled || job.status === "cancelled" || this.shuttingDown) {
            if (workspace.worktree) {
              removeTempWorktree(workspace.worktree);
              job.worktree = null;
            }
            return;
          }
        }
        job.status = "running";
        const effortNote = prep.reasoning_effort ? ` \xB7 effort ${prep.reasoning_effort}` : "";
        job.addEvent(
          "status",
          "Started",
          `Running ${prep.backend} worker (${prep.model}${effortNote}).`
        );
        this.emitJobStateChange(job);
        let activePrep = prep;
        let bestFailedSameWorkerSession = null;
        const runOptions = {
          sessionPool: this.sessionPool,
          preserveSessionOnAbort: () => job.interruptingPreserveSession
        };
        let attemptSeqStart = job.lastSeq;
        let outcome = await runPreparedJob(
          job,
          activePrep,
          this.env,
          runOptions
        );
        bestFailedSameWorkerSession = recordFailedAttemptSession(
          job,
          outcome,
          attemptSeqStart,
          bestFailedSameWorkerSession
        );
        const maxRetries = Math.max(
          0,
          Math.min(3, prep.maxRetries ?? (prep.fallbackPrep ? 1 : 0))
        );
        for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
          if (outcome.isError !== true || job.cancelled || this.shuttingDown) {
            break;
          }
          if (job.child) {
            await waitForChildExit(job.child, 3e3);
          }
          if (job.cancelled || this.shuttingDown) return;
          const autoFallbackAvailable = !job.fallback_used && Boolean(prep.fallbackPrep);
          if (isNonRetryableWorkerError(outcome.error) && !autoFallbackAvailable) {
            break;
          }
          if (!job.fallback_used && prep.fallbackPrep) {
            let nextPrep = null;
            try {
              nextPrep = prep.fallbackPrep(job.worktree);
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              job.addEvent(
                "status",
                "Fallback skipped",
                `Automatic fallback unavailable: ${reason}`
              );
              nextPrep = null;
            }
            if (nextPrep) {
              if (job.worktree) {
                nextPrep.worktree = job.worktree;
                nextPrep.cwd = job.worktree;
              }
              const fallbackFrom = `${job.harness_id} \xB7 ${job.model}`;
              await this.sessionPool.evict(job.harness_id, job.session_id);
              job.fallback_used = true;
              job.fallback_from = fallbackFrom;
              bestFailedSameWorkerSession = null;
              job.session_id = null;
              job.addEvent(
                "status",
                "Fallback triggered",
                `Primary worker (${fallbackFrom}) failed: ${outcome.error ?? "Worker failed."}. Falling back to ${nextPrep.harness_id} \xB7 ${nextPrep.model}.`
              );
              job.beginNewAttempt(this.now());
              job.backend = nextPrep.backend;
              job.harness_id = nextPrep.harness_id;
              job.model = nextPrep.model;
              job.reasoning_effort = nextPrep.reasoning_effort;
              job.originSandbox = nextPrep.originSandbox ?? nextPrep.sandbox;
              job.effectiveSandbox = nextPrep.sandbox;
              activePrep = nextPrep;
              attemptSeqStart = job.lastSeq;
              outcome = await runPreparedJob(
                job,
                activePrep,
                this.env,
                runOptions
              );
              bestFailedSameWorkerSession = recordFailedAttemptSession(
                job,
                outcome,
                attemptSeqStart,
                bestFailedSameWorkerSession
              );
              if (job.status === "cancelled") return;
              continue;
            }
          }
          if (prep.useWorktree && !job.worktree) {
            break;
          }
          await this.sessionPool.evict(job.harness_id, job.session_id);
          job.session_id = null;
          job.addEvent(
            "status",
            `Retry ${attempt}/${maxRetries}`,
            `Worker (${job.harness_id} \xB7 ${job.model}) failed: ${outcome.error ?? "Worker failed."}. Retrying (${attempt}/${maxRetries})\u2026`
          );
          job.beginNewAttempt(this.now());
          attemptSeqStart = job.lastSeq;
          outcome = await runPreparedJob(
            job,
            activePrep,
            this.env,
            runOptions
          );
          bestFailedSameWorkerSession = recordFailedAttemptSession(
            job,
            outcome,
            attemptSeqStart,
            bestFailedSameWorkerSession
          );
          if (job.status === "cancelled") return;
        }
        if (job.status === "cancelled") return;
        if (outcome.isError === true && bestFailedSameWorkerSession !== null && bestFailedSameWorkerSession.harnessId === job.harness_id && bestFailedSameWorkerSession.model === job.model && job.session_id !== bestFailedSameWorkerSession.sessionId) {
          const preserved = bestFailedSameWorkerSession;
          job.session_id = preserved.sessionId;
          this.sessions.set(preserved.sessionId, {
            backend: job.backend,
            model: job.model,
            harness_id: job.harness_id,
            reasoning_effort: job.reasoning_effort,
            sandbox: job.originSandbox,
            role: job.role,
            worktree: job.worktree,
            agent_name: job.agent_name
          });
          job.addEvent(
            "status",
            "Session preserved",
            `Restored earlier productive session ${preserved.sessionId} after retry failed without further progress.`
          );
        }
        this.finishJob(job, outcome);
        this.notifyJobTerminal(job);
      } catch (error) {
        if (job.status === "cancelled" || job.cancelled) return;
        const message = errorMessage(error);
        job.addEvent("error", "Worker error", message);
        this.finishJob(job, {
          finalOutput: job.final_output,
          error: message,
          isError: true,
          exitCode: null
        });
        this.notifyJobTerminal(job);
      } finally {
        if (job.cancelled && !job.interruptingPreserveSession && job.lastSpawnedChild && job.lastSpawnedChild.exitCode === null && job.lastSpawnedChild.signalCode === null) {
          await waitForChildExit(job.lastSpawnedChild, 3e3);
        }
        job.lastSpawnedChild = null;
        release?.();
        job.resolveDone();
      }
    })();
    this.activeRuns.set(job.job_id, run);
    void run.then(
      () => {
        if (this.activeRuns.get(job.job_id) === run) {
          this.activeRuns.delete(job.job_id);
        }
      },
      () => {
        if (this.activeRuns.get(job.job_id) === run) {
          this.activeRuns.delete(job.job_id);
        }
      }
    );
    return run;
  }
  async interruptJobForSteer(job, reason = "Interrupted for steering.", options) {
    if (isTerminalStatus(job.status)) return true;
    const preserveQueue = options?.preserveQueue === true;
    job.interruptingPreserveSession = true;
    job.cancelled = true;
    if (!preserveQueue) {
      job.pendingFollowups = [];
    }
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? reason;
    job.addEvent("status", "Cancelled", reason);
    this.emitJobStateChange(job);
    job.abort();
    if (!job.liveTurnHandle && job.child) {
      terminateChild(job.child);
    }
    const active = this.activeRuns.get(job.job_id);
    if (active) {
      let settled = false;
      await new Promise((resolve) => {
        let done = false;
        const finish = (didSettle) => {
          if (done) return;
          done = true;
          settled = didSettle;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => finish(false), 1800);
        timer.unref?.();
        void active.then(
          () => finish(true),
          () => finish(true)
        );
      });
      if (!settled) {
        job.interruptingPreserveSession = false;
        await this.sessionPool.evict(job.harness_id, job.session_id);
        if (job.child) terminateChild(job.child);
        return await this.awaitJobSettled(job.job_id, 2500);
      }
    }
    return await this.awaitJobSettled(job.job_id, 2500);
  }
  cancelJob(job, reason) {
    if (isTerminalStatus(job.status)) {
      return { cancelled: false, status: job.status };
    }
    job.interruptingPreserveSession = false;
    void this.sessionPool.evict(job.harness_id, job.session_id);
    const normalizedReason = reason?.trim() || "Cancelled by user.";
    const hadLiveHandle = Boolean(job.liveTurnHandle);
    const child = job.child;
    job.cancelled = true;
    job.pendingFollowups = [];
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? normalizedReason;
    job.addEvent("status", "Cancelled", normalizedReason);
    this.emitJobStateChange(job);
    job.abort();
    if (child && !hadLiveHandle) {
      terminateChild(child);
    } else if (child) {
      const safetyTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          terminateChild(child);
        }
      }, 80);
      safetyTimer.unref?.();
    }
    this.persistHistorySoon();
    const hasLiveChild = Boolean(child) && child.exitCode === null && child.signalCode === null;
    if (!this.activeRuns.has(job.job_id) || !hasLiveChild) {
      job.resolveDone();
    }
    return { cancelled: true, status: "cancelled" };
  }
  isWorktreeReferencedByAnyJob(worktreePath) {
    const needle = worktreePath.toLowerCase();
    for (const job of this.jobs.values()) {
      if (job.worktree && job.worktree.toLowerCase() === needle) {
        return true;
      }
    }
    return false;
  }
  deleteJobs(jobIds) {
    const removedIds = [];
    const candidateSessionIds = /* @__PURE__ */ new Set();
    for (const rawId of jobIds) {
      if (typeof rawId !== "string" || !rawId) continue;
      const jobId = rawId;
      if (removedIds.includes(jobId)) continue;
      const job = this.jobs.get(jobId);
      if (!job) continue;
      if (!isTerminalStatus(job.status) || this.activeRuns.has(jobId)) continue;
      this.jobs.delete(jobId);
      removedIds.push(jobId);
      if (job.session_id) candidateSessionIds.add(job.session_id);
    }
    for (const sessionId of candidateSessionIds) {
      let stillReferenced = false;
      for (const job of this.jobs.values()) {
        if (job.session_id === sessionId) {
          stillReferenced = true;
          break;
        }
      }
      if (!stillReferenced) this.sessions.delete(sessionId);
    }
    this.persistHistorySoon(removedIds);
    this.flushHistory();
    return removedIds;
  }
  clearFinished() {
    let removed = 0;
    const removedIds = [];
    const candidateWorktrees = [];
    for (const [jobId, job] of this.jobs) {
      if (isTerminalStatus(job.status) && !this.activeRuns.has(jobId)) {
        if (job.worktree) {
          candidateWorktrees.push({
            worktree: job.worktree,
            workdir: job.workdir
          });
        }
        this.jobs.delete(jobId);
        removedIds.push(jobId);
        removed += 1;
      }
    }
    for (const candidate of candidateWorktrees) {
      const wt = candidate.worktree;
      if (this.isWorktreeReferencedByAnyJob(wt)) continue;
      if (isWorktreeDirty(wt, candidate.workdir)) continue;
      removeTempWorktree(wt);
    }
    if (removed > 0) this.persistHistorySoon(removedIds);
    return removed;
  }
  async awaitJobSettled(jobId, timeoutMs = 4e3) {
    const boundedMs = Math.max(0, timeoutMs);
    const deadline = Date.now() + boundedMs;
    const job = this.jobs.get(jobId);
    const active = this.activeRuns.get(jobId);
    if (active) {
      let timedOut = false;
      await new Promise((resolve) => {
        let settled = false;
        const finish = (didTimeout) => {
          if (settled) return;
          settled = true;
          timedOut = didTimeout;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => finish(true), boundedMs);
        timer.unref?.();
        void active.then(
          () => finish(false),
          () => finish(false)
        );
      });
      if (timedOut) return false;
    }
    const child = job?.child ?? null;
    if (!child) return true;
    const remainingMs = Math.max(0, deadline - Date.now());
    await waitForChildExit(child, remainingMs);
    return child.exitCode !== null || child.signalCode !== null;
  }
  cancelForShutdown(job, reason) {
    if (isTerminalStatus(job.status)) return;
    job.cancelled = true;
    job.pendingFollowups = [];
    job.abort();
    job.status = "cancelled";
    job.finished_at_ms = this.now();
    job.error = job.error ?? reason;
    job.addEvent("status", "Shutdown", reason);
    this.emitJobStateChange(job);
    job.resolveDone();
    if (job.child) terminateChild(job.child);
    this.persistHistorySoon();
  }
  shutdown() {
    const reason = "Interrupted by server shutdown / reload.";
    this.shuttingDown = true;
    for (const job of this.jobs.values()) {
      job.pendingFollowups = [];
    }
    for (const job of this.jobs.values()) {
      this.cancelForShutdown(job, reason);
    }
    void this.sessionPool.closeAll();
  }
  async shutdownAndWait(timeoutMs = 2500) {
    const reason = "Interrupted by server shutdown / reload.";
    const activeRuns = [...this.activeRuns.values()];
    const children = [];
    for (const job of this.jobs.values()) {
      if (job.child) children.push(job.child);
    }
    this.shuttingDown = true;
    for (const job of this.jobs.values()) {
      job.pendingFollowups = [];
    }
    for (const job of this.jobs.values()) {
      this.cancelForShutdown(job, reason);
    }
    const poolClose = this.sessionPool.closeAll(timeoutMs);
    this.flushHistory();
    const live = children.filter(
      (child) => child.exitCode === null && child.signalCode === null
    );
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const tasks = [
      poolClose.then(
        () => void 0,
        () => void 0
      ),
      ...activeRuns.map((run) => run.then(() => void 0, () => void 0)),
      ...live.map(
        (child) => waitForChildExit(child, Math.max(0, deadline - Date.now()))
      )
    ];
    if (tasks.length === 0) return;
    const boundedMs = Math.max(0, timeoutMs);
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, boundedMs);
      timer.unref?.();
      void Promise.all(tasks).then(finish, finish);
    });
  }
  notifyJobTerminal(job) {
    if (this.shuttingDown) return;
    if (job.status !== "done" && job.status !== "error") return;
    if (job.pendingFollowups.length === 0) return;
    try {
      this.onJobTerminal?.(job);
    } catch (error) {
      job.pendingFollowups = [];
      job.addEvent(
        "error",
        "Follow-up skipped",
        `Queued follow-up skipped: ${errorMessage(error)}`
      );
    }
  }
  finishJob(job, outcome) {
    if (job.status === "cancelled") return;
    job.finished_at_ms = this.now();
    job.final_output = outcome.finalOutput;
    job.exit_code = outcome.exitCode;
    if (outcome.isError) {
      job.status = "error";
      job.error = outcome.error || outcome.finalOutput || "Worker failed.";
      job.addEvent("status", "Failed", job.error);
    } else {
      job.status = "done";
      job.error = null;
      const elapsed = job.summary().elapsed_seconds;
      job.addEvent("status", "Completed", `Completed in ${elapsed}s.`);
    }
    this.emitJobStateChange(job);
    this.persistHistorySoon();
  }
  collectProtectedChainIds(extra) {
    const protectedIds = new Set(extra);
    for (const job of this.jobs.values()) {
      if (!isTerminalStatus(job.status) || this.activeRuns.has(job.job_id)) {
        let cursor = job;
        let hops = 0;
        while (cursor && hops < 64) {
          protectedIds.add(cursor.job_id);
          cursor = cursor.steered_from_job_id ? this.jobs.get(cursor.steered_from_job_id) : void 0;
          hops += 1;
        }
      }
    }
    return protectedIds;
  }
  pruneForNewJob(extraProtected) {
    if (this.jobs.size < this.maxStoredJobs) return;
    const protectedIds = this.collectProtectedChainIds(extraProtected);
    const finished = [...this.jobs.values()].filter(
      (job) => isTerminalStatus(job.status) && !this.activeRuns.has(job.job_id) && !protectedIds.has(job.job_id)
    ).sort((a, b) => {
      const aFinished = a.finished_at_ms ?? a.started_at_ms;
      const bFinished = b.finished_at_ms ?? b.started_at_ms;
      return aFinished - bFinished;
    });
    const prunedWorktrees = [];
    for (const job of finished) {
      if (this.jobs.size < this.maxStoredJobs) break;
      if (job.worktree) {
        prunedWorktrees.push({
          worktree: job.worktree,
          workdir: job.workdir
        });
      }
      this.jobs.delete(job.job_id);
    }
    for (const candidate of prunedWorktrees) {
      const wt = candidate.worktree;
      if (this.isWorktreeReferencedByAnyJob(wt)) continue;
      if (isWorktreeDirty(wt, candidate.workdir)) continue;
      removeTempWorktree(wt);
    }
    if (this.jobs.size >= this.maxStoredJobs) {
      throw new Error(
        "Job queue is full. Wait for a job to finish before retrying."
      );
    }
  }
};

// mcp-server/src/exec.ts
import fs13 from "node:fs";
import path15 from "node:path";
function optionString(args, key) {
  const value = args[key];
  return typeof value === "string" ? value.trim() : "";
}
var MAX_CONTEXT_FILES = 32;
function normalizeForPathCompare(value) {
  const normalized = path15.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
function isStrictlyInsidePath(root, target) {
  const rel = path15.relative(
    normalizeForPathCompare(root),
    normalizeForPathCompare(target)
  );
  if (!rel || rel === ".") return false;
  if (rel === ".." || rel.startsWith(`..${path15.sep}`) || path15.isAbsolute(rel)) {
    return false;
  }
  return true;
}
function formatContextFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}
function resolveContextFiles(workdir, rawFiles) {
  if (rawFiles === void 0 || rawFiles === null) {
    return { relativePaths: [], header: "" };
  }
  if (!Array.isArray(rawFiles)) {
    throw new Error("'context_files' must be an array of file paths.");
  }
  const candidates = [];
  for (const entry of rawFiles) {
    if (typeof entry !== "string") {
      throw new Error("'context_files' entries must be strings.");
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    candidates.push(trimmed);
  }
  if (candidates.length > MAX_CONTEXT_FILES) {
    throw new Error(
      `Too many context_files: ${candidates.length} provided (maximum ${MAX_CONTEXT_FILES}).`
    );
  }
  if (candidates.length === 0) {
    return { relativePaths: [], header: "" };
  }
  const resolvedWorkdir = path15.resolve(workdir);
  let realRoot;
  try {
    realRoot = fs13.realpathSync(resolvedWorkdir);
  } catch {
    throw new Error(`Working directory cannot be resolved: ${workdir}`);
  }
  const seen = /* @__PURE__ */ new Set();
  const relativePaths = [];
  const lines = [];
  for (const candidate of candidates) {
    const target = path15.resolve(resolvedWorkdir, candidate);
    let stat;
    try {
      stat = fs13.statSync(target);
    } catch {
      throw new Error(`Context file does not exist: ${candidate}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Context file is not a regular file: ${candidate}`);
    }
    let realTarget;
    try {
      realTarget = fs13.realpathSync(target);
    } catch {
      throw new Error(`Context file cannot be resolved: ${candidate}`);
    }
    if (!isStrictlyInsidePath(realRoot, realTarget)) {
      throw new Error(`Refusing context file outside workdir: ${candidate}`);
    }
    const relRaw = path15.relative(resolvedWorkdir, target);
    const rel = relRaw.split(/[\\/]+/).join("/");
    if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || path15.isAbsolute(rel)) {
      throw new Error(`Refusing context file outside workdir: ${candidate}`);
    }
    if (seen.has(rel)) continue;
    seen.add(rel);
    relativePaths.push(rel);
    lines.push(`- ${rel} (${formatContextFileSize(stat.size)})`);
  }
  const header = relativePaths.length > 0 ? `[Attached Context Files \u2014 inspect these first]
${lines.join("\n")}` : "";
  return { relativePaths, header };
}
function resolveFallbackTarget(params) {
  const { config, role, currentHarness, currentModel } = params;
  const rawFallbackId = role === "advisor" ? config.fallbackAdvisorProfile : config.fallbackExecutionProfile;
  const fallbackId = rawFallbackId?.trim();
  if (!fallbackId) return null;
  const fbProfile = config.models.find((profile) => profile.id === fallbackId);
  if (!fbProfile) return null;
  const fbHarness = config.harnesses[fbProfile.harness];
  if (!fbHarness || !fbHarness.enabled) return null;
  if (fbHarness.id === currentHarness.id && fbProfile.model === currentModel) {
    return null;
  }
  return { profile: fbProfile, harness: fbHarness };
}
function toFallbackCandidate(target) {
  const candidate = {
    profile_id: target.profile.id,
    harness_id: target.harness.id,
    model: target.profile.model
  };
  if (target.profile.label) candidate.label = target.profile.label;
  return candidate;
}
function buildFallbackPrep(params) {
  const {
    config,
    env,
    platform,
    args,
    role,
    resolvedSandbox,
    currentHarness,
    currentModel,
    workdir,
    prompt,
    contextFiles
  } = params;
  if (config.policy?.autoFallback !== true) {
    return void 0;
  }
  const maxRetriesForRole = role === "advisor" ? config.policy?.advisorMaxRetries ?? 1 : config.policy?.executionMaxRetries ?? 1;
  if (maxRetriesForRole <= 0) {
    return void 0;
  }
  const target = resolveFallbackTarget({
    config,
    role,
    currentHarness,
    currentModel
  });
  if (!target) return void 0;
  const fbProfile = target.profile;
  const requestedWorktree = args.worktree === true;
  return (existingWorktree) => {
    if (requestedWorktree && !existingWorktree) {
      return null;
    }
    return prepareExec(
      {
        ...args,
        harness: fbProfile.harness,
        model: fbProfile.id,
        role,
        sandbox: resolvedSandbox,
        allow_user_gated_effort: args.allow_user_gated_effort,
        reasoning_effort: void 0,
        worktree: false,
        workdir,
        prompt,
        context_files: void 0
      },
      env,
      config,
      {
        fromFallback: true,
        existingWorktree: existingWorktree ?? null,
        fallbackContextFiles: contextFiles,
        platform
      }
    );
  };
}
function resolveWorkdir(rawArgs) {
  const raw = optionString(rawArgs, "workdir");
  if (!raw) {
    return { workdir: process.cwd(), explicit: false };
  }
  const resolved = path15.resolve(raw);
  if (!isDirectory(resolved)) {
    throw new Error(`Working directory does not exist: ${raw}`);
  }
  return { workdir: resolved, explicit: true };
}
function resolveLabel(args) {
  const value = optionString(args, "label");
  return value || null;
}
function resolveRequestedAgentName(args) {
  const value = optionString(args, "agent_name");
  return value || null;
}
function resolveConfigContext(env, input) {
  if (input instanceof ConfigStore) {
    return { config: input.getConfig(), hasFile: input.hasConfigFile() };
  }
  if (input && typeof input === "object" && "version" in input) {
    return { config: input, hasFile: true };
  }
  const store = new ConfigStore({ env });
  return { config: store.getConfig(), hasFile: store.hasConfigFile() };
}
function disabledHarnessError(harness) {
  return new Error(
    `Harness '${harness.id}' (${harness.displayName}) is disabled. Enable it in Workers Monitor Settings or in config.json by setting harnesses.${harness.id}.enabled = true.`
  );
}
function requireHarness(config, harnessId) {
  const harness = config.harnesses[harnessId];
  if (!harness) {
    const available = Object.keys(config.harnesses).join(", ");
    throw new Error(
      `Unknown harness '${harnessId}'. Configured harnesses: ${available || "(none)"}.`
    );
  }
  if (!harness.enabled) throw disabledHarnessError(harness);
  return harness;
}
function findProfile(config, raw) {
  const needle = raw.trim();
  if (!needle) return void 0;
  const lower = needle.toLowerCase();
  return config.models.find((profile) => {
    if (profile.id === needle || profile.id.toLowerCase() === lower) return true;
    if (profile.model === needle || profile.model.toLowerCase() === lower) {
      return true;
    }
    if (profile.aliases) {
      for (const alias of profile.aliases) {
        if (alias === needle || alias.toLowerCase() === lower) return true;
      }
    }
    return false;
  });
}
function defaultProfileForHarness(config, harnessId) {
  return config.models.find((profile) => profile.harness === harnessId);
}
function resolveDefaultProfileTarget(config, role) {
  const isHarnessEnabled = (entry) => Boolean(config.harnesses[entry.harness]?.enabled);
  const defaultId = role === "advisor" ? config.defaultAdvisorProfile : config.defaultExecutionProfile;
  let profile = config.models.find(
    (entry) => entry.id === defaultId && isHarnessEnabled(entry)
  );
  if (!profile && role === "advisor") {
    profile = config.models.find(
      (entry) => isHarnessEnabled(entry) && (entry.role === "advisor" || entry.role === "both")
    ) ?? config.models.find(
      (entry) => entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry)
    );
  }
  profile ??= config.models.find(
    (entry) => entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry)
  ) ?? config.models.find(isHarnessEnabled) ?? config.models[0];
  if (!profile) {
    throw new Error(
      "No model profiles are configured. Add a ModelProfile in config.json."
    );
  }
  const harness = requireHarness(config, profile.harness);
  return { harness, model: profile.model, profile };
}
function resolveHarnessTarget(config, explicitHarnessRaw, rawModelRaw, options = {}) {
  const env = options.env ?? process.env;
  const explicitHarness = explicitHarnessRaw.trim();
  let rawModel = rawModelRaw.trim();
  const role = options.role;
  if (role !== void 0 && role !== "execution" && role !== "advisor") {
    throw new Error(
      `Invalid role '${String(role)}'. Expected 'execution' or 'advisor'.`
    );
  }
  if (explicitHarness) {
    const harness2 = requireHarness(config, explicitHarness);
    if (rawModel.startsWith(`${explicitHarness}:`)) {
      rawModel = rawModel.slice(explicitHarness.length + 1).trim();
    }
    if (!rawModel) {
      const profile2 = defaultProfileForHarness(config, harness2.id);
      if (profile2) {
        return { harness: harness2, model: profile2.model, profile: profile2 };
      }
      return { harness: harness2, model: "", profile: void 0 };
    }
    const profile = findProfile(config, rawModel);
    if (profile && profile.harness === harness2.id) {
      return { harness: harness2, model: profile.model, profile };
    }
    const model = harness2.type === "pi" ? canonicalPiModel(rawModel) : rawModel;
    return {
      harness: harness2,
      model,
      profile: profile && profile.harness === harness2.id ? profile : void 0
    };
  }
  if (!rawModel) {
    if (role === "advisor") {
      return resolveDefaultProfileTarget(config, "advisor");
    }
    if (role === "execution") {
      return resolveDefaultProfileTarget(config, "execution");
    }
    if (options.hasFile === false || !options.hasFile) {
      rawModel = getDefaultModel(env);
    }
    if (!rawModel) {
      return resolveDefaultProfileTarget(config, "execution");
    }
  }
  const colonIndex = rawModel.indexOf(":");
  if (colonIndex > 0) {
    const prefix = rawModel.slice(0, colonIndex).trim();
    const rest = rawModel.slice(colonIndex + 1).trim();
    if (Object.prototype.hasOwnProperty.call(config.harnesses, prefix)) {
      const harness2 = requireHarness(config, prefix);
      if (!rest) {
        const profile2 = defaultProfileForHarness(config, harness2.id);
        if (!profile2) {
          throw new Error(
            `No model configured for harness '${harness2.id}'. Add a ModelProfile in config.json.`
          );
        }
        return { harness: harness2, model: profile2.model, profile: profile2 };
      }
      const profile = findProfile(config, rest);
      if (profile && profile.harness === harness2.id) {
        return { harness: harness2, model: profile.model, profile };
      }
      const model = harness2.type === "pi" ? canonicalPiModel(rest) : rest;
      return {
        harness: harness2,
        model,
        profile: profile && profile.harness === harness2.id ? profile : void 0
      };
    }
  }
  const matched = findProfile(config, rawModel);
  if (matched) {
    const harness2 = requireHarness(config, matched.harness);
    return { harness: harness2, model: matched.model, profile: matched };
  }
  const codexHarness = (config.harnesses.codex && config.harnesses.codex.enabled ? config.harnesses.codex : Object.values(config.harnesses).find(
    (entry) => entry.type === "codex" && entry.enabled
  )) ?? null;
  if (codexHarness && rawModel) {
    return { harness: codexHarness, model: rawModel };
  }
  const isHarnessEnabled = (entry) => Boolean(config.harnesses[entry.harness]?.enabled);
  const fallback = config.models.find(
    (entry) => entry.id === config.defaultExecutionProfile && isHarnessEnabled(entry)
  ) ?? config.models.find(isHarnessEnabled) ?? config.models[0];
  if (!fallback) {
    throw new Error(
      "No model profiles are configured. Add a ModelProfile in config.json."
    );
  }
  const harness = requireHarness(config, fallback.harness);
  return { harness, model: fallback.model, profile: fallback };
}
function resolveEffortForTarget(model, profile, requestedRaw) {
  const explicit = typeof requestedRaw === "string" ? requestedRaw.trim() : "";
  const defaultEffort = profile?.defaultEffort ?? MODEL_DEFAULT_EFFORT[model] ?? "";
  const resolved = explicit || defaultEffort;
  if (!resolved) return { effort: null };
  if (!VALID_REASONING_EFFORTS.includes(resolved)) {
    return {
      effort: null,
      error: `Error: invalid reasoning_effort '${resolved}'. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
    };
  }
  const profileSupported = profile?.supportedEfforts && profile.supportedEfforts.length > 0 ? profile.supportedEfforts : void 0;
  const supported = profileSupported ?? MODEL_SUPPORTED_EFFORTS[model];
  if (supported) {
    if (!supported.includes(resolved)) {
      return {
        effort: null,
        error: `Error: reasoning_effort '${resolved}' is not supported on '${model}' (supported: ${supported.join(", ")}).`
      };
    }
    return { effort: resolved };
  }
  return { effort: resolved };
}
function resolveSandbox(args, profile, config, role, usePiReadOnlyDefault) {
  const fromArgs = optionString(args, "sandbox");
  if (fromArgs) return fromArgs;
  if (profile?.defaultSandbox) return profile.defaultSandbox;
  if (role === "advisor") return "read-only";
  const inherited = config.defaultSandbox ?? "workspace-write";
  if (usePiReadOnlyDefault && inherited === "workspace-write") {
    return "read-only";
  }
  return inherited;
}
function makePreparedRun(params, createCommand) {
  const prepared = {
    ...params,
    createCommand: (outFile) => createCommand(prepared, outFile)
  };
  if (params.useWorktree && !params.worktree) {
    prepared.prepareWorkspace = () => {
      const worktreePath = createTempWorktree(prepared.workdir);
      return { worktree: worktreePath, cwd: worktreePath };
    };
  }
  return prepared;
}
function harnessModes(harness) {
  const promptMode = harness.promptMode ?? "stdin";
  let outputMode;
  if (harness.type === "custom") {
    outputMode = harness.outputMode ?? "text";
  } else {
    outputMode = "jsonl";
  }
  return { promptMode, outputMode };
}
function envOverridesFor(harness) {
  if (!harness.env) return void 0;
  return { ...harness.env };
}
function mergeResolvedEnv(resolvedEnv, harnessEnv) {
  if (!resolvedEnv && !harnessEnv) return void 0;
  return { ...resolvedEnv ?? {}, ...harnessEnv ?? {} };
}
var AMP_BIDIRECTIONAL_MODES = /* @__PURE__ */ new Set([
  "smart",
  "rush",
  "deep",
  "free",
  "large"
]);
function filterPiRpcExtraArgs(extraArgs) {
  if (!extraArgs?.length) return [];
  const filtered = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === "--print" || arg === "-p") continue;
    if (arg === "--mode") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) continue;
    filtered.push(arg);
  }
  return filtered;
}
function filterClaudeStreamExtraArgs(extraArgs) {
  if (!extraArgs?.length) return [];
  const filtered = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === "--input-format" || arg === "--output-format") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--input-format=") || arg.startsWith("--output-format=")) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}
function resolveCommandResolvedPath(command) {
  const first = command[0];
  if (!first) return void 0;
  if (command.length > 1) {
    const base = path15.basename(first).toLowerCase();
    if (base === "node" || base === "node.exe" || path15.resolve(first) === path15.resolve(process.execPath)) {
      return command[1];
    }
  }
  return first;
}
function probeHarnessCapability(params) {
  const { harness, command, sandbox, env } = params;
  let capability = null;
  try {
    capability = probeBidirectionalCapability({
      backend: harness.type,
      command,
      resolvedPath: resolveCommandResolvedPath(command),
      sandbox,
      env,
      transportPreference: harness.transport
    });
  } catch {
    capability = null;
  }
  if (harness.transport === "oneshot") return null;
  return capability;
}
function allowOneShotFallbackFor(harness) {
  return harness.type !== "acp" && harness.transport !== "bidirectional";
}
function createAcpBidirectionalSpec(params) {
  const { harness, command, capability, extraArgs, validateOneShotFallback } = params;
  return {
    protocol: "acp",
    createCommand: () => [
      ...command,
      ...capability.modeArgs ?? [],
      ...extraArgs ?? []
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback: allowOneShotFallbackFor(harness),
    ...validateOneShotFallback ? { validateOneShotFallback } : {}
  };
}
function createClaudeBidirectionalSpec(params) {
  const {
    command,
    capability,
    model,
    effort,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback
  } = params;
  return {
    protocol: "claude-stream-json",
    createCommand: () => {
      const args = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        ...model && model.toLowerCase() !== "default" ? ["--model", model] : []
      ];
      if (capability.features?.claudeReplayUserMessages) {
        args.push("--replay-user-messages");
      }
      if (effort && !resume) {
        args.push("--effort", effort);
      }
      if (sandbox === "read-only") {
        args.push(
          "--permission-mode",
          "plan",
          "--allowedTools",
          CLAUDE_READ_ONLY_ALLOWED_TOOLS.join(",")
        );
      } else if (sandbox === "danger-full-access") {
        args.push("--dangerously-skip-permissions");
      } else if (sandbox === "workspace-write") {
        args.push("--permission-mode", "acceptEdits");
      }
      if (sandbox !== "danger-full-access") {
        if (capability.features?.claudePermissionPromptTool) {
          args.push("--permission-prompt-tool", "stdio");
        } else if (capability.features?.claudePermissionPromptsHost) {
          args.push("--permission-prompts", "host");
        }
      }
      if (resume) {
        if (sessionId) {
          args.push("--resume", sessionId);
        } else {
          args.push("--continue");
        }
      }
      args.push(...filterClaudeStreamExtraArgs(extraArgs));
      return [...command, ...args];
    },
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback
  };
}
function createQwenBidirectionalSpec(params) {
  const {
    command,
    capability,
    model,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback
  } = params;
  return {
    protocol: "qwen-stream-json",
    createCommand: () => [
      ...command,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      ...model && model.toLowerCase() !== "default" ? ["-m", model] : [],
      ...sandbox === "read-only" ? ["--approval-mode", "plan"] : sandbox === "workspace-write" ? ["--approval-mode", "auto-edit"] : sandbox === "danger-full-access" ? ["--yolo"] : [],
      ...resume ? ["--resume", sessionId || "latest"] : [],
      ...extraArgs ?? []
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback
  };
}
function createAmpBidirectionalSpec(params) {
  const {
    command,
    capability: _capability,
    model,
    sandbox,
    resume,
    sessionId,
    extraArgs,
    allowOneShotFallback
  } = params;
  return {
    protocol: "amp-stream-json",
    createCommand: () => [
      ...command,
      ...resume ? [
        "threads",
        "continue",
        ...sessionId ? [sessionId] : []
      ] : [],
      "--execute",
      "--stream-json",
      "--stream-json-input",
      ...model && AMP_BIDIRECTIONAL_MODES.has(model.toLowerCase()) ? ["--mode", model.toLowerCase()] : [],
      ...sandbox === "danger-full-access" ? ["--dangerously-allow-all"] : [],
      ...extraArgs ?? []
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback
  };
}
function createDroidBidirectionalSpec(params) {
  const {
    command,
    capability: _capability,
    model,
    effort,
    sandbox,
    extraArgs,
    allowOneShotFallback
  } = params;
  return {
    protocol: "droid-jsonrpc",
    createCommand: () => [
      ...command,
      "exec",
      "--input-format",
      "stream-jsonrpc",
      "--output-format",
      "stream-jsonrpc",
      ...model && model.toLowerCase() !== "default" ? ["-m", model] : [],
      ...effort ? ["--reasoning-effort", effort] : [],
      ...sandbox === "workspace-write" ? ["--auto", "medium"] : sandbox === "danger-full-access" ? ["--auto", "high"] : [],
      ...extraArgs ?? []
    ],
    resolvedPath: resolveCommandResolvedPath(command),
    allowOneShotFallback
  };
}
function prepareExec(args, env = process.env, configInput, internal = {}) {
  const rawPrompt = optionString(args, "prompt");
  if (!rawPrompt) {
    throw new Error("'prompt' is required.");
  }
  const { config, hasFile } = resolveConfigContext(env, configInput);
  const explicitHarness = optionString(args, "harness");
  const requestedModel = optionString(args, "model");
  const roleArg = optionString(args, "role");
  const role = roleArg || void 0;
  const target = resolveHarnessTarget(config, explicitHarness, requestedModel, {
    env,
    hasFile,
    role
  });
  const { harness, profile } = target;
  const resolveEnv = {
    ...env,
    ...harness.env ?? {}
  };
  const model = harness.type === "pi" ? canonicalPiModel(target.model) : target.model;
  const requestedEffort = optionString(args, "reasoning_effort");
  const usesAdvisorRoleDefault = roleArg === "advisor" && !explicitHarness && !requestedModel;
  let effortResult;
  if (!requestedEffort && usesAdvisorRoleDefault) {
    const advisorEffort = config.policy?.advisorDefaultEffort?.trim() || null;
    effortResult = resolveEffortForTarget(model, profile, advisorEffort);
    if (effortResult.error) {
      const profileFallback = resolveEffortForTarget(model, profile, null);
      if (!profileFallback.error) effortResult = profileFallback;
    }
  } else {
    effortResult = resolveEffortForTarget(model, profile, requestedEffort || null);
  }
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;
  const allowUserGatedEffort = args.allow_user_gated_effort === true;
  if ((role === "advisor" || profile?.role === "advisor") && effort && !allowUserGatedEffort) {
    const policy = config.policy;
    const gatedSet = /* @__PURE__ */ new Set([
      ...policy?.advisorUserGatedEfforts ?? [],
      ...profile?.userGatedEfforts ?? []
    ]);
    if (gatedSet.has(effort)) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' is user-gated by policy (advisorUserGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`
      );
    }
    const maxProactive = policy?.advisorMaxProactiveEffort?.trim();
    if (maxProactive && compareEffort(effort, maxProactive) > 0) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' exceeds policy.advisorMaxProactiveEffort ('${maxProactive}'). Lower reasoning_effort or set allow_user_gated_effort: true only when explicitly requested by the user.`
      );
    }
  }
  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const platform = internal.platform ?? process.platform;
  const isAdvisor = role === "advisor" || !role && profile?.role === "advisor";
  const allowWindowsPiWorkspaceWrite = harness.type === "pi" && platform === "win32" && harness.mapWorkspaceWriteToFullAccess === true && !isAdvisor && internal.fromFallback !== true;
  const effectiveRole = isAdvisor ? "advisor" : role;
  const resolvedSandbox = resolveSandbox(
    args,
    profile,
    config,
    effectiveRole,
    harness.type === "pi" && !allowWindowsPiWorkspaceWrite
  );
  if (internal.fromFallback === true && harness.type === "pi" && resolvedSandbox === "workspace-write") {
    throw new Error(
      "Pi CLI fallback refuses sandbox 'workspace-write' to avoid escalating to 'danger-full-access'. Use 'read-only' or 'danger-full-access'."
    );
  }
  const sandbox = harness.type === "pi" ? resolvePiSandbox(resolvedSandbox, {
    platform,
    mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite
  }) : resolvedSandbox;
  const useWorktree = args.worktree === true;
  const skipGitRepoCheck = args.skip_git_repo_check === void 0 ? true : args.skip_git_repo_check === true;
  let context;
  let prompt;
  if (internal.fromFallback && internal.fallbackContextFiles !== void 0) {
    context = {
      relativePaths: [...internal.fallbackContextFiles],
      header: ""
    };
    prompt = rawPrompt;
  } else {
    context = resolveContextFiles(workdir, args.context_files);
    prompt = context.header ? `${context.header}

${rawPrompt}` : rawPrompt;
  }
  const existingWorktree = internal.existingWorktree?.trim() || null;
  const configuredMaxRetries = internal.fromFallback ? 0 : Math.max(
    0,
    Math.min(
      3,
      effectiveRole === "advisor" ? config.policy?.advisorMaxRetries ?? 1 : config.policy?.executionMaxRetries ?? 1
    )
  );
  const fallbackTarget = internal.fromFallback === true ? null : resolveFallbackTarget({
    config,
    role: effectiveRole,
    currentHarness: harness,
    currentModel: model
  });
  const fallbackCandidate = fallbackTarget ? toFallbackCandidate(fallbackTarget) : null;
  const fallbackPrep = internal.fromFallback ? void 0 : buildFallbackPrep({
    config,
    env,
    platform,
    args,
    role: effectiveRole,
    // The Windows Pi conversion applies only to the Pi invocation.
    resolvedSandbox,
    currentHarness: harness,
    currentModel: model,
    workdir,
    prompt,
    contextFiles: context.relativePaths
  });
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    backend: harness.type,
    harness_id: harness.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args),
    ...effectiveRole ? { role: effectiveRole } : {},
    workdir,
    worktree: existingWorktree,
    cwd: existingWorktree ?? workdir,
    maxRetries: configuredMaxRetries,
    sandbox,
    originSandbox: resolvedSandbox,
    resumeSessionId: null,
    promptMode,
    outputMode,
    envOverrides,
    inheritLocalCredentials: harness.inheritLocalCredentials === true,
    inheritDesktopProviders: harness.inheritDesktopProviders === true,
    useWorktree,
    ...context.relativePaths.length > 0 ? { contextFiles: context.relativePaths } : {},
    ...fallbackPrep ? { fallbackPrep } : {},
    ...fallbackCandidate ? { fallbackCandidate } : {}
  };
  switch (harness.type) {
    case "pi": {
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs(
        { model, effort, sandbox, extraArgs },
        { platform, mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite }
      );
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = piCap?.protocol === "pi-rpc" ? {
        protocol: "pi-rpc",
        createCommand: () => [
          ...piCommand,
          "--mode",
          "rpc",
          ...model && model.toLowerCase() !== "default" ? ["--model", model] : [],
          ...effort ? ["--thinking", effort] : [],
          ...sandbox === "read-only" ? ["--tools", "read,grep,find,ls"] : [],
          ...filterPiRpcExtraArgs(extraArgs)
        ],
        resolvedPath: resolveCommandResolvedPath(piCommand),
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      } : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...piCommand,
        ...piArgs
      ]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      const codexCap = probeHarnessCapability({
        harness,
        command: codexCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = codexCap?.protocol === "codex-app-server" ? {
        protocol: "codex-app-server",
        createCommand: () => [
          ...codexCommand,
          ...codexCap.modeArgs ?? [],
          ...extraArgs ?? []
        ],
        resolvedPath: resolveCommandResolvedPath(codexCommand),
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      } : null;
      return makePreparedRun({ ...base, bidirectional }, (self, outFile) => {
        if (!outFile) {
          throw new Error("Codex execution requires a temporary output file.");
        }
        return [
          ...codexCommand,
          ...buildCodexExecArgs({
            model,
            sandbox,
            effort,
            workdir: explicitWorkdir || Boolean(self.worktree) ? self.cwd : null,
            worktree: false,
            skipGitRepoCheck,
            outFile,
            extraArgs
          })
        ];
      });
    }
    case "claude": {
      const claudeSandbox = resolveClaudeSandbox(
        sandbox,
        harness.allowFullAccess === true
      );
      const claudeCommand = findClaudeCommand(resolveEnv, harness);
      const claudeArgs = buildClaudeArgs({
        model,
        effort,
        sandbox: claudeSandbox,
        extraArgs
      });
      const claudeCap = probeHarnessCapability({
        harness,
        command: claudeCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = claudeCap?.protocol === "claude-stream-json" ? createClaudeBidirectionalSpec({
        command: claudeCommand,
        capability: claudeCap,
        model,
        effort,
        sandbox: claudeSandbox,
        resume: false,
        sessionId: null,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox, bidirectional },
        () => [...claudeCommand, ...claudeArgs]
      );
    }
    case "gemini": {
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiCap = probeHarnessCapability({
        harness,
        command: geminiCommand,
        sandbox,
        env: resolveEnv
      });
      const geminiAcp = geminiCap?.protocol === "acp";
      let geminiOneShotArgs = null;
      if (!geminiAcp) {
        assertGeminiSandbox(sandbox);
        geminiOneShotArgs = buildGeminiArgs({
          model,
          effort,
          sandbox,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : void 0
        });
      }
      const bidirectional = geminiAcp && geminiCap ? createAcpBidirectionalSpec({
        harness,
        command: geminiCommand,
        capability: geminiCap,
        extraArgs,
        validateOneShotFallback: () => assertGeminiSandbox(sandbox)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertGeminiSandbox(sandbox);
        const args2 = geminiOneShotArgs ?? buildGeminiArgs({
          model,
          effort,
          sandbox,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : void 0
        });
        return [...geminiCommand, ...args2];
      });
    }
    case "opencode": {
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeCap = probeHarnessCapability({
        harness,
        command: opencodeCommand,
        sandbox,
        env: resolveEnv
      });
      const opencodeAcp = opencodeCap?.protocol === "acp";
      let opencodeOneShotArgs = null;
      if (!opencodeAcp) {
        assertOpencodeSandbox(sandbox);
        opencodeOneShotArgs = buildOpencodeArgs({
          model,
          effort,
          sandbox,
          extraArgs
        });
      }
      const bidirectional = opencodeAcp && opencodeCap ? createAcpBidirectionalSpec({
        harness,
        command: opencodeCommand,
        capability: opencodeCap,
        extraArgs,
        validateOneShotFallback: () => assertOpencodeSandbox(sandbox)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertOpencodeSandbox(sandbox);
        const args2 = opencodeOneShotArgs ?? buildOpencodeArgs({
          model,
          effort,
          sandbox,
          extraArgs
        });
        return [...opencodeCommand, ...args2];
      });
    }
    case "dsh": {
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshCap = probeHarnessCapability({
        harness,
        command: resolved.command,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = dshCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: resolved.command,
        capability: dshCap,
        extraArgs
      }) : null;
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
        bidirectional
      };
      return makePreparedRun(dshBase, (self, patchFile) => {
        if (!patchFile) {
          throw new Error(
            "DeepSeek Harness (dsh) execution requires a temporary patch overlay file."
          );
        }
        const addDirs = [];
        if ((useWorktree || Boolean(self.worktree)) && sandbox !== "read-only") {
          const commonGitDir = resolveDshWorktreeAddDir(self.cwd);
          if (commonGitDir) addDirs.push(commonGitDir);
        }
        return [
          ...resolved.command,
          ...buildDshArgs({
            patchFile,
            sandbox,
            addDirs,
            extraArgs
          })
        ];
      });
    }
    case "copilot": {
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotCap = probeHarnessCapability({
        harness,
        command: copilotCommand,
        sandbox,
        env: resolveEnv
      });
      const copilotAcp = copilotCap?.protocol === "acp";
      let copilotOneShotArgs = null;
      if (!copilotAcp) {
        assertCopilotSandbox(sandbox);
        copilotOneShotArgs = buildCopilotArgs({
          model,
          effort,
          sandbox,
          prompt,
          extraArgs
        });
      }
      const bidirectional = copilotAcp && copilotCap ? createAcpBidirectionalSpec({
        harness,
        command: copilotCommand,
        capability: copilotCap,
        extraArgs,
        validateOneShotFallback: () => assertCopilotSandbox(sandbox)
      }) : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertCopilotSandbox(sandbox);
          const args2 = copilotOneShotArgs ?? buildCopilotArgs({
            model,
            effort,
            sandbox,
            prompt,
            extraArgs
          });
          return [...copilotCommand, ...args2];
        }
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorCap = probeHarnessCapability({
        harness,
        command: cursorCommand,
        sandbox,
        env: resolveEnv
      });
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        extraArgs
      });
      const bidirectional = cursorCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: cursorCommand,
        capability: cursorCap,
        extraArgs
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...cursorCommand,
        ...cursorArgs
      ]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenCap = probeHarnessCapability({
        harness,
        command: qwenCommand,
        sandbox,
        env: resolveEnv
      });
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : void 0
      });
      const bidirectional = qwenCap?.protocol === "qwen-stream-json" ? createQwenBidirectionalSpec({
        command: qwenCommand,
        capability: qwenCap,
        model,
        sandbox,
        resume: false,
        sessionId: null,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...qwenCommand,
        ...qwenArgs
      ]);
    }
    case "kimi": {
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiCap = probeHarnessCapability({
        harness,
        command: kimiCommand,
        sandbox,
        env: resolveEnv
      });
      const kimiAcp = kimiCap?.protocol === "acp";
      let kimiOneShotArgs = null;
      if (!kimiAcp) {
        assertKimiSandbox(sandbox);
        kimiOneShotArgs = buildKimiArgs({
          model,
          effort,
          sandbox,
          prompt,
          extraArgs
        });
      }
      const bidirectional = kimiAcp && kimiCap ? createAcpBidirectionalSpec({
        harness,
        command: kimiCommand,
        capability: kimiCap,
        extraArgs,
        validateOneShotFallback: () => assertKimiSandbox(sandbox)
      }) : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertKimiSandbox(sandbox);
          const args2 = kimiOneShotArgs ?? buildKimiArgs({
            model,
            effort,
            sandbox,
            prompt,
            extraArgs
          });
          return [...kimiCommand, ...args2];
        }
      );
    }
    case "droid": {
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidCap = probeHarnessCapability({
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv
      });
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        extraArgs
      });
      const bidirectional = droidCap?.protocol === "droid-jsonrpc" ? createDroidBidirectionalSpec({
        command: droidCommand,
        capability: droidCap,
        model,
        effort,
        sandbox,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs
      ]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampArgs = buildAmpArgs({
        model,
        effort,
        sandbox,
        extraArgs
      });
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = ampCap?.protocol === "amp-stream-json" ? createAmpBidirectionalSpec({
        command: ampCommand,
        capability: ampCap,
        model,
        sandbox,
        resume: false,
        sessionId: null,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...ampCommand,
        ...ampArgs
      ]);
    }
    case "goose": {
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseCap = probeHarnessCapability({
        harness,
        command: gooseCommand,
        sandbox,
        env: resolveEnv
      });
      const gooseAcp = gooseCap?.protocol === "acp";
      let gooseOneShotArgs = null;
      if (!gooseAcp) {
        assertGooseSandbox(sandbox);
        gooseOneShotArgs = buildGooseArgs({
          model,
          effort,
          sandbox,
          extraArgs
        });
      }
      const bidirectional = gooseAcp && gooseCap ? createAcpBidirectionalSpec({
        harness,
        command: gooseCommand,
        capability: gooseCap,
        extraArgs,
        validateOneShotFallback: () => assertGooseSandbox(sandbox)
      }) : null;
      const gooseBase = {
        ...base,
        envOverrides: sandbox === "danger-full-access" ? mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env) : mergeResolvedEnv(harness.env, { GOOSE_MODE: "approve" }),
        bidirectional
      };
      return makePreparedRun(gooseBase, () => {
        assertGooseSandbox(sandbox);
        const args2 = gooseOneShotArgs ?? buildGooseArgs({
          model,
          effort,
          sandbox,
          extraArgs
        });
        return [...gooseCommand, ...args2];
      });
    }
    case "acp": {
      const acpCommand = findAcpCommand(harness, resolveEnv);
      const acpCap = probeHarnessCapability({
        harness,
        command: acpCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = acpCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: acpCommand,
        capability: acpCap,
        extraArgs
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...acpCommand,
        ...extraArgs ?? []
      ]);
    }
    case "custom": {
      const customCommand = findCustomCommand(harness, resolveEnv);
      return makePreparedRun(base, (self) => {
        const values = resolveCustomTemplateValues({
          prompt: self.prompt,
          model: self.model,
          effort: self.reasoning_effort,
          workdir: self.cwd,
          sessionId: self.resumeSessionId,
          sandbox: self.sandbox
        });
        const customArgs = buildCustomArgs(harness, values, { resume: false });
        return [...customCommand, ...customArgs];
      });
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}
function prepareResume(args, env = process.env, sessions, configInput, platform = process.platform) {
  const prompt = optionString(args, "prompt");
  if (!prompt) {
    throw new Error("'prompt' is required.");
  }
  const rawSessionId = optionString(args, "session_id");
  if (rawSessionId.startsWith("-")) {
    throw new Error(
      "Invalid session_id: must not start with '-'. Expected a session UUID or name."
    );
  }
  const sessionId = rawSessionId || null;
  const { config, hasFile } = resolveConfigContext(env, configInput);
  const explicitHarness = optionString(args, "harness");
  const explicitModel = optionString(args, "model");
  let target;
  if (explicitHarness || explicitModel) {
    target = resolveHarnessTarget(config, explicitHarness, explicitModel, {
      env,
      hasFile
    });
  } else {
    const recorded2 = sessionId ? sessions?.get(sessionId) : void 0;
    if (recorded2) {
      const harnessId = recorded2.harness_id ?? recorded2.backend;
      const harness2 = requireHarness(config, harnessId);
      if (!recorded2.model) {
        const profile2 = defaultProfileForHarness(config, harness2.id);
        target = {
          harness: harness2,
          model: profile2?.model ?? "",
          profile: profile2
        };
      } else {
        const profile2 = findProfile(config, recorded2.model);
        target = {
          harness: harness2,
          model: recorded2.model,
          profile: profile2 && profile2.harness === harness2.id ? profile2 : void 0
        };
      }
    } else {
      target = resolveHarnessTarget(config, "", "", { env, hasFile });
    }
  }
  const { harness, profile } = target;
  const resolveEnv = {
    ...env,
    ...harness.env ?? {}
  };
  const model = harness.type === "pi" ? canonicalPiModel(target.model) : target.model;
  const recorded = sessionId ? sessions?.get(sessionId) : void 0;
  const roleArg = optionString(args, "role");
  const isAdvisor = roleArg === "advisor" || !roleArg && (recorded?.role === "advisor" || profile?.role === "advisor");
  const requestedEffort = optionString(args, "reasoning_effort");
  const effortResult = resolveEffortForTarget(
    model,
    profile,
    requestedEffort || recorded?.reasoning_effort || null
  );
  if (effortResult.error) throw new Error(effortResult.error);
  const effort = effortResult.effort;
  const { workdir, explicit: explicitWorkdir } = resolveWorkdir(args);
  const recordedWorktree = recorded?.worktree ?? null;
  const worktree = explicitWorkdir && recordedWorktree && normalizeForPathCompare(path15.resolve(workdir)) !== normalizeForPathCompare(path15.resolve(recordedWorktree)) ? null : recordedWorktree;
  const allowUserGatedEffort = args.allow_user_gated_effort === true;
  if (isAdvisor && effort && !allowUserGatedEffort) {
    const policy = config.policy;
    const gatedSet = /* @__PURE__ */ new Set([
      ...policy?.advisorUserGatedEfforts ?? [],
      ...profile?.userGatedEfforts ?? []
    ]);
    if (gatedSet.has(effort)) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' is user-gated by policy (advisorUserGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`
      );
    }
    const maxProactive = policy?.advisorMaxProactiveEffort?.trim();
    if (maxProactive && compareEffort(effort, maxProactive) > 0) {
      throw new Error(
        `Advisor reasoning_effort '${effort}' exceeds policy.advisorMaxProactiveEffort ('${maxProactive}'). Lower reasoning_effort or set allow_user_gated_effort: true only when explicitly requested by the user.`
      );
    }
  }
  const requestedSandbox = optionString(args, "sandbox");
  const allowWindowsPiWorkspaceWrite = harness.type === "pi" && platform === "win32" && harness.mapWorkspaceWriteToFullAccess === true && !isAdvisor;
  let resolvedSandbox;
  if (isAdvisor && !requestedSandbox) {
    resolvedSandbox = "read-only";
  } else {
    resolvedSandbox = requestedSandbox || recorded?.sandbox || profile?.defaultSandbox || (isAdvisor ? "read-only" : void 0) || config.defaultSandbox || (isAdvisor ? "read-only" : "workspace-write");
  }
  if (harness.type === "pi" && !allowWindowsPiWorkspaceWrite && !requestedSandbox && !profile?.defaultSandbox && resolvedSandbox === "workspace-write") {
    resolvedSandbox = "read-only";
  }
  const sandbox = harness.type === "pi" ? resolvePiSandbox(resolvedSandbox, {
    platform,
    mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite
  }) : resolvedSandbox;
  const { promptMode, outputMode } = harnessModes(harness);
  const extraArgs = harness.extraArgs;
  const envOverrides = envOverridesFor(harness);
  const base = {
    backend: harness.type,
    harness_id: harness.id,
    harness_name: harness.displayName,
    model,
    reasoning_effort: effort,
    prompt,
    label: resolveLabel(args),
    agent_name: resolveRequestedAgentName(args) ?? recorded?.agent_name ?? null,
    ...isAdvisor ? { role: "advisor" } : {},
    workdir,
    worktree,
    cwd: worktree ?? workdir,
    sandbox,
    originSandbox: resolvedSandbox,
    resumeSessionId: sessionId,
    promptMode,
    outputMode,
    envOverrides,
    inheritLocalCredentials: harness.inheritLocalCredentials === true,
    inheritDesktopProviders: harness.inheritDesktopProviders === true
  };
  switch (harness.type) {
    case "pi": {
      const piCommand = findPiCommand(resolveEnv, harness.command);
      const piArgs = buildPiArgs(
        { model, effort, sandbox, resume: true, sessionId, extraArgs },
        { platform, mapWorkspaceWriteToFullAccess: allowWindowsPiWorkspaceWrite }
      );
      const piCap = probeHarnessCapability({
        harness,
        command: piCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = piCap?.protocol === "pi-rpc" ? {
        protocol: "pi-rpc",
        createCommand: () => [
          ...piCommand,
          "--mode",
          "rpc",
          ...model && model.toLowerCase() !== "default" ? ["--model", model] : [],
          ...effort ? ["--thinking", effort] : [],
          ...sandbox === "read-only" ? ["--tools", "read,grep,find,ls"] : [],
          ...sessionId ? ["--session", sessionId] : ["--continue"],
          ...filterPiRpcExtraArgs(extraArgs)
        ],
        resolvedPath: resolveCommandResolvedPath(piCommand),
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      } : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...piCommand,
        ...piArgs
      ]);
    }
    case "codex": {
      const codexCommand = findCodexCommand(resolveEnv, harness.command);
      const codexCap = probeHarnessCapability({
        harness,
        command: codexCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = codexCap?.protocol === "codex-app-server" ? {
        protocol: "codex-app-server",
        createCommand: () => [
          ...codexCommand,
          ...codexCap.modeArgs ?? [],
          ...extraArgs ?? []
        ],
        resolvedPath: resolveCommandResolvedPath(codexCommand),
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      } : null;
      return makePreparedRun({ ...base, bidirectional }, (_self, outFile) => {
        if (!outFile) {
          throw new Error("Codex resume requires a temporary output file.");
        }
        return [
          ...codexCommand,
          ...buildCodexResumeArgs({
            model,
            effort,
            sandbox,
            sessionId,
            skipGitRepoCheck: true,
            outFile,
            extraArgs
          })
        ];
      });
    }
    case "claude": {
      const claudeSandbox = resolveClaudeSandbox(
        sandbox,
        harness.allowFullAccess === true
      );
      const claudeCommand = findClaudeCommand(resolveEnv, harness);
      const claudeArgs = buildClaudeArgs({
        model,
        effort,
        sandbox: claudeSandbox,
        resume: true,
        sessionId,
        extraArgs
      });
      const claudeCap = probeHarnessCapability({
        harness,
        command: claudeCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = claudeCap?.protocol === "claude-stream-json" ? createClaudeBidirectionalSpec({
        command: claudeCommand,
        capability: claudeCap,
        model,
        effort,
        sandbox: claudeSandbox,
        resume: true,
        sessionId,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun(
        { ...base, sandbox: claudeSandbox, bidirectional },
        () => [...claudeCommand, ...claudeArgs]
      );
    }
    case "gemini": {
      const geminiCommand = findGeminiCommand(resolveEnv, harness);
      const geminiCap = probeHarnessCapability({
        harness,
        command: geminiCommand,
        sandbox,
        env: resolveEnv
      });
      const geminiAcp = geminiCap?.protocol === "acp";
      let geminiOneShotArgs = null;
      if (!geminiAcp) {
        assertGeminiSandbox(sandbox);
        geminiOneShotArgs = buildGeminiArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : void 0
        });
      }
      const bidirectional = geminiAcp && geminiCap ? createAcpBidirectionalSpec({
        harness,
        command: geminiCommand,
        capability: geminiCap,
        extraArgs,
        validateOneShotFallback: () => assertGeminiSandbox(sandbox)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertGeminiSandbox(sandbox);
        const args2 = geminiOneShotArgs ?? buildGeminiArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs,
          prompt: promptMode === "arg" ? prompt : void 0
        });
        return [...geminiCommand, ...args2];
      });
    }
    case "opencode": {
      const opencodeCommand = findOpencodeCommand(resolveEnv, harness);
      const opencodeCap = probeHarnessCapability({
        harness,
        command: opencodeCommand,
        sandbox,
        env: resolveEnv
      });
      const opencodeAcp = opencodeCap?.protocol === "acp";
      let opencodeOneShotArgs = null;
      if (!opencodeAcp) {
        assertOpencodeSandbox(sandbox);
        opencodeOneShotArgs = buildOpencodeArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs
        });
      }
      const bidirectional = opencodeAcp && opencodeCap ? createAcpBidirectionalSpec({
        harness,
        command: opencodeCommand,
        capability: opencodeCap,
        extraArgs,
        validateOneShotFallback: () => assertOpencodeSandbox(sandbox)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => {
        assertOpencodeSandbox(sandbox);
        const args2 = opencodeOneShotArgs ?? buildOpencodeArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs
        });
        return [...opencodeCommand, ...args2];
      });
    }
    case "dsh": {
      if (!sessionId) {
        throw new Error(DSH_RESUME_SESSION_REQUIRED_ERROR);
      }
      const resolved = findDshCommand(resolveEnv, harness.command);
      const dshCap = probeHarnessCapability({
        harness,
        command: resolved.command,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = dshCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: resolved.command,
        capability: dshCap,
        extraArgs
      }) : null;
      const dshBase = {
        ...base,
        envOverrides: mergeResolvedEnv(resolved.env, harness.env),
        bidirectional
      };
      return makePreparedRun(dshBase, (self, patchFile) => {
        if (!patchFile) {
          throw new Error(
            "DeepSeek Harness (dsh) resume requires a temporary patch overlay file."
          );
        }
        const addDirs = [];
        if (Boolean(self.worktree) && sandbox !== "read-only") {
          const commonGitDir = resolveDshWorktreeAddDir(self.cwd);
          if (commonGitDir) addDirs.push(commonGitDir);
        }
        return [
          ...resolved.command,
          ...buildDshArgs({
            patchFile,
            sandbox,
            addDirs,
            resume: true,
            sessionId,
            extraArgs
          })
        ];
      });
    }
    case "copilot": {
      const copilotCommand = findCopilotCommand(resolveEnv, harness.command);
      const copilotCap = probeHarnessCapability({
        harness,
        command: copilotCommand,
        sandbox,
        env: resolveEnv
      });
      const copilotAcp = copilotCap?.protocol === "acp";
      let copilotOneShotArgs = null;
      if (!copilotAcp) {
        assertCopilotSandbox(sandbox);
        copilotOneShotArgs = buildCopilotArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          prompt,
          extraArgs
        });
      }
      const bidirectional = copilotAcp && copilotCap ? createAcpBidirectionalSpec({
        harness,
        command: copilotCommand,
        capability: copilotCap,
        extraArgs,
        validateOneShotFallback: () => assertCopilotSandbox(sandbox)
      }) : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertCopilotSandbox(sandbox);
          const args2 = copilotOneShotArgs ?? buildCopilotArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            prompt,
            extraArgs
          });
          return [...copilotCommand, ...args2];
        }
      );
    }
    case "cursor": {
      const cursorCommand = findCursorCommand(resolveEnv, harness.command);
      const cursorCap = probeHarnessCapability({
        harness,
        command: cursorCommand,
        sandbox,
        env: resolveEnv
      });
      const cursorArgs = buildCursorArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs
      });
      const bidirectional = cursorCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: cursorCommand,
        capability: cursorCap,
        extraArgs
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...cursorCommand,
        ...cursorArgs
      ]);
    }
    case "qwen": {
      const qwenCommand = findQwenCommand(resolveEnv, harness.command);
      const qwenCap = probeHarnessCapability({
        harness,
        command: qwenCommand,
        sandbox,
        env: resolveEnv
      });
      const qwenArgs = buildQwenArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        prompt: promptMode === "arg" ? prompt : void 0
      });
      const bidirectional = qwenCap?.protocol === "qwen-stream-json" ? createQwenBidirectionalSpec({
        command: qwenCommand,
        capability: qwenCap,
        model,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...qwenCommand,
        ...qwenArgs
      ]);
    }
    case "kimi": {
      const kimiCommand = findKimiCommand(resolveEnv, harness.command);
      const kimiCap = probeHarnessCapability({
        harness,
        command: kimiCommand,
        sandbox,
        env: resolveEnv
      });
      const kimiAcp = kimiCap?.protocol === "acp";
      let kimiOneShotArgs = null;
      if (!kimiAcp) {
        assertKimiSandbox(sandbox);
        kimiOneShotArgs = buildKimiArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          prompt,
          extraArgs
        });
      }
      const bidirectional = kimiAcp && kimiCap ? createAcpBidirectionalSpec({
        harness,
        command: kimiCommand,
        capability: kimiCap,
        extraArgs,
        validateOneShotFallback: () => assertKimiSandbox(sandbox)
      }) : null;
      return makePreparedRun(
        { ...base, promptMode: "arg", bidirectional },
        () => {
          assertKimiSandbox(sandbox);
          const args2 = kimiOneShotArgs ?? buildKimiArgs({
            model,
            effort,
            sandbox,
            resume: true,
            sessionId,
            prompt,
            extraArgs
          });
          return [...kimiCommand, ...args2];
        }
      );
    }
    case "droid": {
      if (!sessionId) {
        throw new Error(DROID_RESUME_SESSION_REQUIRED_ERROR);
      }
      const droidCommand = findDroidCommand(resolveEnv, harness.command);
      const droidCap = probeHarnessCapability({
        harness,
        command: droidCommand,
        sandbox,
        env: resolveEnv
      });
      const droidArgs = buildDroidArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs
      });
      const bidirectional = droidCap?.protocol === "droid-jsonrpc" ? createDroidBidirectionalSpec({
        command: droidCommand,
        capability: droidCap,
        model,
        effort,
        sandbox,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...droidCommand,
        ...droidArgs
      ]);
    }
    case "amp": {
      assertAmpSandbox(sandbox);
      const ampCommand = findAmpCommand(resolveEnv, harness.command);
      const ampArgs = buildAmpArgs({
        model,
        effort,
        sandbox,
        resume: true,
        sessionId,
        extraArgs
      });
      const ampCap = probeHarnessCapability({
        harness,
        command: ampCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = ampCap?.protocol === "amp-stream-json" ? createAmpBidirectionalSpec({
        command: ampCommand,
        capability: ampCap,
        model,
        sandbox,
        resume: true,
        sessionId,
        extraArgs,
        allowOneShotFallback: allowOneShotFallbackFor(harness)
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...ampCommand,
        ...ampArgs
      ]);
    }
    case "goose": {
      const gooseCommand = findGooseCommand(resolveEnv, harness.command);
      const gooseCap = probeHarnessCapability({
        harness,
        command: gooseCommand,
        sandbox,
        env: resolveEnv
      });
      const gooseAcp = gooseCap?.protocol === "acp";
      let gooseOneShotArgs = null;
      if (!gooseAcp) {
        assertGooseSandbox(sandbox);
        gooseOneShotArgs = buildGooseArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs
        });
      }
      const bidirectional = gooseAcp && gooseCap ? createAcpBidirectionalSpec({
        harness,
        command: gooseCommand,
        capability: gooseCap,
        extraArgs,
        validateOneShotFallback: () => assertGooseSandbox(sandbox)
      }) : null;
      const gooseBase = {
        ...base,
        envOverrides: sandbox === "danger-full-access" ? mergeResolvedEnv({ GOOSE_MODE: "auto" }, harness.env) : mergeResolvedEnv(harness.env, { GOOSE_MODE: "approve" }),
        bidirectional
      };
      return makePreparedRun(gooseBase, () => {
        assertGooseSandbox(sandbox);
        const args2 = gooseOneShotArgs ?? buildGooseArgs({
          model,
          effort,
          sandbox,
          resume: true,
          sessionId,
          extraArgs
        });
        return [...gooseCommand, ...args2];
      });
    }
    case "acp": {
      if (!sessionId) {
        throw new Error(
          "ACP resume requires an explicit non-empty session_id."
        );
      }
      const acpCommand = findAcpCommand(harness, resolveEnv);
      const acpCap = probeHarnessCapability({
        harness,
        command: acpCommand,
        sandbox,
        env: resolveEnv
      });
      const bidirectional = acpCap?.protocol === "acp" ? createAcpBidirectionalSpec({
        harness,
        command: acpCommand,
        capability: acpCap,
        extraArgs
      }) : null;
      return makePreparedRun({ ...base, bidirectional }, () => [
        ...acpCommand,
        ...extraArgs ?? []
      ]);
    }
    case "custom": {
      const customCommand = findCustomCommand(harness, resolveEnv);
      return makePreparedRun(base, (self) => {
        const values = resolveCustomTemplateValues({
          prompt: self.prompt,
          model: self.model,
          effort: self.reasoning_effort,
          workdir: self.cwd,
          sessionId: self.resumeSessionId,
          sandbox: self.sandbox
        });
        const customArgs = buildCustomArgs(harness, values, { resume: true });
        return [...customCommand, ...customArgs];
      });
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}

// mcp-server/src/html.ts
import fs14 from "node:fs";
import path16 from "node:path";
import { fileURLToPath } from "node:url";
var FALLBACK_MONITOR_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Workers Monitor | Harnesses Orchestrator</title>
    <style>
      body {
        font-family: system-ui, -apple-system, Segoe UI, sans-serif;
        margin: 0;
        padding: 24px;
        background: #14161a;
        color: #eef1f6;
      }
      main {
        max-width: 640px;
        margin: 0 auto;
      }
      code {
        background: #232730;
        padding: 2px 6px;
        border-radius: 4px;
      }
      p {
        line-height: 1.5;
        color: #a6b0c3;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Workers Monitor</h1>
      <p>The full Workers Monitor UI asset was not found on this machine.</p>
      <p>
        Build the UI so <code>ui/monitor.html</code> exists beside this server,
        or set <code>HARNESSES_APP_HTML</code> to a custom monitor HTML file.
      </p>
      <p>Worker jobs are still available through the MCP tools.</p>
    </main>
  </body>
</html>
`;
function defaultScriptDir() {
  return path16.dirname(fileURLToPath(import.meta.url));
}
function resolveMonitorHtml(options = {}) {
  const env = options.env ?? process.env;
  const envPath = env.HARNESSES_APP_HTML?.trim();
  if (envPath) {
    try {
      return fs14.readFileSync(envPath, "utf8");
    } catch {
    }
  }
  const scriptDir = options.scriptDir ?? defaultScriptDir();
  const candidate = path16.resolve(scriptDir, "..", "ui", "monitor.html");
  try {
    return fs14.readFileSync(candidate, "utf8");
  } catch {
  }
  return FALLBACK_MONITOR_HTML;
}
var MONITOR_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: []
    }
  }
};
var CARD_RESOURCE_META = {
  ui: {
    prefersBorder: false,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: []
    }
  },
  "com.google.antigravity/ui": {
    scrollable: false
  }
};
function monitorResourceDescriptor() {
  return {
    uri: MONITOR_URI,
    name: MONITOR_NAME,
    description: MONITOR_DESCRIPTION,
    mimeType: MONITOR_MIME,
    _meta: MONITOR_RESOURCE_META
  };
}
var FALLBACK_WORKER_CARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>Worker Card | Harnesses Orchestrator</title>
    <style>
      body {
        font-family: system-ui, -apple-system, Segoe UI, sans-serif;
        margin: 0;
        padding: 8px 12px;
        background: transparent;
        color: #98a0ae;
        font-size: 13px;
      }
    </style>
  </head>
  <body>Worker Card asset (<code>ui/worker-card.html</code>) not found.</body>
</html>
`;
function resolveWorkerCardHtml(options = {}) {
  const env = options.env ?? process.env;
  const envPath = env.HARNESSES_CARD_HTML?.trim();
  if (envPath) {
    try {
      return fs14.readFileSync(envPath, "utf8");
    } catch {
    }
  }
  const scriptDir = options.scriptDir ?? defaultScriptDir();
  const candidate = path16.resolve(scriptDir, "..", "ui", "worker-card.html");
  try {
    return fs14.readFileSync(candidate, "utf8");
  } catch {
  }
  return FALLBACK_WORKER_CARD_HTML;
}
function workerCardResourceDescriptor() {
  return {
    uri: WORKER_CARD_URI,
    name: WORKER_CARD_NAME,
    description: WORKER_CARD_DESCRIPTION,
    mimeType: MONITOR_MIME,
    _meta: CARD_RESOURCE_META
  };
}

// mcp-server/src/live-signals.ts
import fs15 from "node:fs";
import path17 from "node:path";
function isTerminalJobStatus(status) {
  return status === "done" || status === "error" || status === "cancelled";
}
var LIVE_SIGNALS_DIRNAME = "live";
var SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
var MAX_SIGNAL_FILES = 200;
var SIGNAL_TTL_MS = 24 * 60 * 60 * 1e3;
function isSafeJobId(jobId) {
  return SAFE_JOB_ID_RE.test(jobId);
}
var LiveSignalStore = class {
  dir;
  redactSecrets;
  now;
  writesSincePrune = 0;
  constructor(options) {
    this.dir = path17.resolve(options.dir);
    this.redactSecrets = options.redactSecrets;
    this.now = options.now ?? (() => Date.now());
  }
  setRedactionSecretsProvider(fn) {
    this.redactSecrets = fn;
  }
  signalPath(jobId) {
    if (!isSafeJobId(jobId)) return null;
    return path17.join(this.dir, `${jobId}.json`);
  }
  writeJob(job) {
    const filePath = this.signalPath(job.job_id);
    if (!filePath) return;
    try {
      const secrets = this.redactSecrets?.() ?? [];
      const safeActivity = clipText(
        redactTextSecrets(job.last_activity || "", secrets),
        240
      );
      const safeError = job.error ? clipText(redactTextSecrets(job.error, secrets), 400) : null;
      const payload = {
        job_id: job.job_id,
        status: job.status,
        terminal: isTerminalJobStatus(job.status),
        agent_name: job.agent_name ?? null,
        label: job.label ?? null,
        backend: job.backend,
        model: job.model,
        session_id: job.session_id ?? null,
        worktree: job.worktree ?? null,
        elapsed_seconds: job.summary().elapsed_seconds,
        started_at_ms: job.started_at_ms,
        finished_at_ms: job.finished_at_ms ?? null,
        updated_at_ms: this.now(),
        last_activity: safeActivity,
        error: safeError,
        server_pid: process.pid
      };
      atomicWriteFileSync(filePath, `${JSON.stringify(payload)}
`);
      this.writesSincePrune += 1;
      if (this.writesSincePrune >= 25) {
        this.writesSincePrune = 0;
        this.pruneStale();
      }
    } catch {
    }
  }
  pruneStale() {
    try {
      if (!fs15.existsSync(this.dir)) return;
      const entries = fs15.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".json"));
      if (entries.length === 0) return;
      const cutoff = this.now() - SIGNAL_TTL_MS;
      const dated = [];
      for (const entry of entries) {
        const filePath = path17.join(this.dir, entry.name);
        try {
          const stat = fs15.statSync(filePath);
          if (stat.mtimeMs < cutoff) {
            fs15.rmSync(filePath, { force: true });
          } else {
            dated.push({ filePath, mtimeMs: stat.mtimeMs });
          }
        } catch {
        }
      }
      if (dated.length > MAX_SIGNAL_FILES) {
        dated.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = dated.length - MAX_SIGNAL_FILES;
        for (let i = 0; i < excess; i += 1) {
          try {
            fs15.rmSync(dated[i].filePath, { force: true });
          } catch {
          }
        }
      }
    } catch {
    }
  }
};

// mcp-server/src/backends/registry.ts
function resolveHarnessCommand(harness, env = process.env) {
  switch (harness.type) {
    case "pi": {
      const command = findPiCommand(env, harness.command);
      const resolvedPath = command.length > 1 ? command[command.length - 1] : command[0];
      return { command, resolvedPath };
    }
    case "codex": {
      const exe = findCodexExe(env, harness.command);
      const command = findCodexCommand(env, harness.command);
      return { command, resolvedPath: exe };
    }
    case "claude": {
      const command = findClaudeCommand(env, harness);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "gemini": {
      const command = findGeminiCommand(env, harness);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "opencode": {
      const command = findOpencodeCommand(env, harness);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "dsh": {
      return findDshCommand(env, harness.command);
    }
    case "copilot": {
      const command = findCopilotCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "cursor": {
      const command = findCursorCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "qwen": {
      const command = findQwenCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "kimi": {
      const command = findKimiCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "droid": {
      const command = findDroidCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "amp": {
      const command = findAmpCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "goose": {
      const command = findGooseCommand(env, harness.command);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "acp": {
      const command = findAcpCommand(harness, env);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    case "custom": {
      const command = findCustomCommand(harness, env);
      return {
        command,
        resolvedPath: command.length > 1 ? command[command.length - 1] : command[0]
      };
    }
    default:
      throw new Error(`Unsupported harness type: ${String(harness.type)}`);
  }
}

// mcp-server/src/probe.ts
var PROBE_TIMEOUT_MS = 5e3;
var STUB_SHIM_VERSION_RE = /was not found|run copilot in a terminal to install/i;
function runVersionCommand(command, env, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
      }
      resolve({
        version: result.version,
        error: result.error,
        stubShim: result.stubShim === true,
        spawnError: result.spawnError === true
      });
    };
    try {
      child = spawnProcess([...command, "--version"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      finish({ version: null, error: errorMessage(error), spawnError: true });
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length < 65536) stdout += chunk.slice(0, 65536 - stdout.length);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 65536) stderr += chunk.slice(0, 65536 - stderr.length);
    });
    child.once("error", (error) => {
      finish({ version: null, error: errorMessage(error), spawnError: true });
    });
    child.once("close", (code) => {
      const combined = `${stdout}
${stderr}`.trim();
      if (code === 0) {
        const firstLine = combined.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
        finish({
          version: firstLine ?? null,
          error: firstLine ? null : "Command produced no version output."
        });
        return;
      }
      finish({
        version: null,
        error: combined.slice(0, 500) || `--version exited with code ${code ?? "unknown"}.`,
        stubShim: code !== 0 && STUB_SHIM_VERSION_RE.test(combined)
      });
    });
    timer = setTimeout(() => {
      if (child) terminateChild(child);
      finish({
        version: null,
        error: `Timed out after ${Math.round(timeoutMs / 1e3)}s.`
      });
    }, timeoutMs);
    timer.unref?.();
  });
}
async function probeHarness(harness, env = process.env) {
  const base = {
    id: harness.id,
    type: harness.type,
    displayName: harness.displayName,
    enabled: harness.enabled
  };
  const mergedEnv = {
    ...env,
    ...harness.env ?? {}
  };
  let resolved;
  try {
    resolved = resolveHarnessCommand(harness, mergedEnv);
  } catch (error) {
    return {
      ...base,
      installed: false,
      resolvedPath: null,
      version: null,
      error: errorMessage(error)
    };
  }
  const spawnEnv = {
    ...mergedEnv,
    ...resolved.env ?? {},
    ...harness.env ?? {}
  };
  const versionResult = await runVersionCommand(resolved.command, spawnEnv);
  return {
    ...base,
    installed: !versionResult.stubShim && !versionResult.spawnError,
    resolvedPath: resolved.resolvedPath,
    version: versionResult.version,
    error: versionResult.error
  };
}
async function probeHarnesses(config, options = {}) {
  const env = options.env ?? process.env;
  const requested = options.harnessIds;
  if (requested && requested.length > 0) {
    return Promise.all(
      requested.map(async (id) => {
        const harness = config.harnesses[id];
        if (!harness) {
          return {
            id,
            type: "custom",
            displayName: id,
            enabled: false,
            installed: false,
            resolvedPath: null,
            version: null,
            error: `Unknown harness id '${id}'.`
          };
        }
        return probeHarness(harness, env);
      })
    );
  }
  return Promise.all(
    Object.values(config.harnesses).map((harness) => probeHarness(harness, env))
  );
}

// mcp-server/src/model-discovery.ts
import fs16 from "node:fs";
import path18 from "node:path";
var DISCOVERY_COMMAND_TIMEOUT_MS = 5e3;
var DISCOVERY_STDOUT_LIMIT_CHARS = 256 * 1024;
var DISCOVERY_STDERR_LIMIT_CHARS = 32 * 1024;
function isPlainObject4(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function stripJsonc(text) {
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      withoutComments += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) withoutComments += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") withoutComments += "\n";
        i += 1;
      }
      if (i < text.length) i += 1;
      continue;
    }
    withoutComments += ch;
  }
  let result = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i];
    if (inString) {
      result += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j += 1;
      }
      const next = withoutComments[j];
      if (next === "}" || next === "]") continue;
    }
    result += ch;
  }
  return result;
}
function parseJsonc(text) {
  return JSON.parse(stripJsonc(text));
}
function isReasoningEffort(value) {
  return typeof value === "string" && VALID_REASONING_EFFORTS.includes(value);
}
function filterReasoningEfforts(values) {
  const result = [];
  const seen = /* @__PURE__ */ new Set();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!isReasoningEffort(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}
function normalizeDefaultEffort(candidate, supportedEfforts) {
  const supported = filterReasoningEfforts(supportedEfforts);
  const validCandidate = typeof candidate === "string" && isReasoningEffort(candidate.trim()) ? candidate.trim() : null;
  if (supported.length > 0) {
    if (validCandidate && supported.includes(validCandidate)) {
      return validCandidate;
    }
    const preferred = ["medium", "high", "low", "xhigh", "max", "ultra", "persistent"];
    for (const effort of preferred) {
      if (supported.includes(effort)) return effort;
    }
    return supported[0] ?? null;
  }
  return validCandidate;
}
function slugifyModelIdPart(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function sourceFromOption(options, fallback) {
  if (typeof options === "string") return options.trim() || fallback;
  return options?.source?.trim() || fallback;
}
var SECRET_LIKE_TOKEN_RE = /^(?:sk-|pk-|rk-|ghp_|gho_|ghu_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|eyJ[A-Za-z0-9_-]{8,}\.|bearer\b)/i;
var SAFE_PROVIDER_TOKEN_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
var SAFE_MODEL_TOKEN_RE = /^[a-z0-9][a-z0-9._:@/-]{0,160}$/i;
function isSafeProviderToken(value) {
  if (!SAFE_PROVIDER_TOKEN_RE.test(value)) return false;
  if (SECRET_LIKE_TOKEN_RE.test(value)) return false;
  return true;
}
function isSafeModelToken(value) {
  if (!SAFE_MODEL_TOKEN_RE.test(value)) return false;
  if (value.includes("://") || value.includes("..")) return false;
  if (SECRET_LIKE_TOKEN_RE.test(value)) return false;
  return true;
}
function containsAnySecret(candidate, secrets) {
  if (secrets.length === 0) return false;
  const hay = `${candidate.model}
${candidate.label}`;
  for (const secret of secrets) {
    if (secret.length >= 6 && hay.includes(secret)) return true;
  }
  return false;
}
function displayPath(filePath, home) {
  const resolvedFile = path18.resolve(filePath);
  const resolvedHome = path18.resolve(home);
  const relative = path18.relative(resolvedHome, resolvedFile);
  if (relative && !relative.startsWith("..") && !path18.isAbsolute(relative)) {
    return `~/${relative.split(path18.sep).join("/")}`;
  }
  if (!relative) return "~";
  return path18.basename(resolvedFile) || "config";
}
function expandHomePath(raw, home) {
  const value = raw.trim();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path18.join(home, value.slice(2));
  }
  return value;
}
function resolveDirectorySetting(raw, home, fallback) {
  const value = raw?.trim();
  if (!value) return fallback;
  return path18.resolve(expandHomePath(value, home));
}
function readTextFile(filePath) {
  try {
    if (!fs16.statSync(filePath).isFile()) {
      return { text: null, exists: false, error: null };
    }
  } catch {
    return { text: null, exists: false, error: null };
  }
  try {
    return { text: fs16.readFileSync(filePath, "utf8"), exists: true, error: null };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "read_error";
    return { text: null, exists: true, error: code };
  }
}
function runDiscoveryCommand(command, env, timeoutMs = DISCOVERY_COMMAND_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child = null;
    let timer = null;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      } catch {
      }
      resolve(result);
    };
    try {
      child = spawnProcess(command, {
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      finish({
        stdout: "",
        stderr: "",
        code: null,
        error: errorMessage(error),
        timedOut: false
      });
      return;
    }
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      if (stdout.length >= DISCOVERY_STDOUT_LIMIT_CHARS) return;
      const remaining = DISCOVERY_STDOUT_LIMIT_CHARS - stdout.length;
      stdout += chunk.slice(0, remaining);
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length >= DISCOVERY_STDERR_LIMIT_CHARS) return;
      const remaining = DISCOVERY_STDERR_LIMIT_CHARS - stderr.length;
      stderr += chunk.slice(0, remaining);
    });
    child.once("error", (error) => {
      finish({
        stdout,
        stderr,
        code: null,
        error: errorMessage(error),
        timedOut
      });
    });
    child.once("close", (code) => {
      finish({
        stdout,
        stderr,
        code,
        error: null,
        timedOut
      });
    });
    timer = setTimeout(() => {
      timedOut = true;
      if (child) terminateChild(child);
      finish({
        stdout,
        stderr,
        code: null,
        error: `Timed out after ${Math.round(timeoutMs / 1e3)}s.`,
        timedOut: true
      });
    }, timeoutMs);
    timer.unref?.();
  });
}
function spawnEnvFor(harness, env, resolvedEnv) {
  return {
    ...env,
    ...resolvedEnv ?? {},
    ...harness.env ?? {}
  };
}
function harnessCommand(harness, env) {
  try {
    const resolved = resolveHarnessCommand(harness, env);
    return { command: resolved.command, resolvedEnv: resolved.env };
  } catch {
    return null;
  }
}
var STUB_SHIM_CONTENT_RE = /github copilot cli was not found|run copilot in a terminal to install/i;
function pathLooksLikeStubShim(resolvedPath) {
  const normalized = resolvedPath.replace(/\\/g, "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  return segments.some(
    (segment) => /(?:^|[-_.])copilot-shim(?:$|[-_.])/.test(segment)
  );
}
function fileLooksLikeStubShim(filePath) {
  try {
    const stat = fs16.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return false;
    const text = fs16.readFileSync(filePath, "utf8");
    return STUB_SHIM_CONTENT_RE.test(text);
  } catch {
    return false;
  }
}
function harnessInstallState(harness, env) {
  let resolved;
  try {
    resolved = resolveHarnessCommand(harness, env);
  } catch {
    return "missing";
  }
  for (const entry of [resolved.resolvedPath, ...resolved.command]) {
    if (entry && pathLooksLikeStubShim(entry)) return "stub";
  }
  if (fileLooksLikeStubShim(resolved.resolvedPath)) return "stub";
  for (const entry of resolved.command) {
    if (entry !== resolved.resolvedPath && fileLooksLikeStubShim(entry)) {
      return "stub";
    }
  }
  return "installed";
}
function isHarnessInstalled(harness, env) {
  return harnessInstallState(harness, env) === "installed";
}
function parsePiModelEfforts(model) {
  const map = model.thinkingLevelMap;
  if (isPlainObject4(map)) {
    const keys = Object.keys(map).filter(
      (key) => map[key] !== null && map[key] !== false && map[key] !== void 0
    );
    return filterReasoningEfforts(keys);
  }
  if (model.reasoning === true) {
    return ["low", "medium", "high"];
  }
  return [];
}
function parsePiModelsJson(text, options = {}) {
  const source = sourceFromOption(options, "models.json");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isPlainObject4(data) || !isPlainObject4(data.providers)) return [];
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [providerName, providerValue] of Object.entries(data.providers)) {
    if (!isPlainObject4(providerValue)) continue;
    const models = providerValue.models;
    if (!Array.isArray(models)) continue;
    for (const rawModel of models) {
      if (!isPlainObject4(rawModel)) continue;
      const id = typeof rawModel.id === "string" ? rawModel.id.trim() : typeof rawModel.model === "string" ? rawModel.model.trim() : "";
      if (!id) continue;
      const slug = `${providerName.trim()}/${id}`;
      const key = slug.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const name = typeof rawModel.name === "string" && rawModel.name.trim() ? rawModel.name.trim() : id;
      const supportedEfforts = parsePiModelEfforts(rawModel);
      const defaultCandidate = typeof rawModel.defaultThinkingLevel === "string" ? rawModel.defaultThinkingLevel : typeof rawModel.defaultReasoningEffort === "string" ? rawModel.defaultReasoningEffort : typeof rawModel.defaultEffort === "string" ? rawModel.defaultEffort : null;
      results.push({
        model: slug,
        label: `Pi \xB7 ${name}`,
        supportedEfforts,
        defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
        source
      });
    }
  }
  return results;
}
var ANSI_ESCAPE_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_PATTERN, "");
}
function parsePiListModelsOutput(output, options = {}) {
  const source = sourceFromOption(options, "pi --list-models");
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  const lines = stripAnsi(output).replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=_\s]+$/.test(line)) continue;
    if (/^provider\s+model\b/i.test(line)) continue;
    if (/^provider\b/i.test(line) && /\bmodel\b/i.test(line)) continue;
    let columns = line.split(/\t+|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    if (columns.length < 2) {
      columns = line.split(/\s+/).filter(Boolean);
    }
    if (columns.length < 2 || columns.length > 6) continue;
    const provider = columns[0] ?? "";
    const model = columns[1] ?? "";
    if (!provider || !model) continue;
    if (/^(provider|model)$/i.test(provider) || /^model$/i.test(model)) continue;
    if (!isSafeProviderToken(provider) || !isSafeModelToken(model)) continue;
    const rawThinking = (columns[4] ?? "").trim().toLowerCase();
    if (rawThinking && !/^(yes|no|-|true|false)$/.test(rawThinking)) continue;
    const slug = `${provider}/${model}`;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const thinking = rawThinking;
    const supportedEfforts = thinking === "yes" || thinking === "true" ? ["low", "medium", "high"] : [];
    results.push({
      model: slug,
      label: `Pi \xB7 ${model}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(null, supportedEfforts),
      source
    });
  }
  return results;
}
function parsePiSettingsJson(text) {
  const empty = {
    defaultProvider: null,
    defaultModel: null,
    enabledModels: []
  };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!isPlainObject4(data)) return empty;
  const defaultProvider = typeof data.defaultProvider === "string" && data.defaultProvider.trim() ? data.defaultProvider.trim() : null;
  const defaultModel = typeof data.defaultModel === "string" && data.defaultModel.trim() ? data.defaultModel.trim() : null;
  const enabledModels = [];
  if (Array.isArray(data.enabledModels)) {
    const seen = /* @__PURE__ */ new Set();
    for (const item of data.enabledModels) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      enabledModels.push(trimmed);
    }
  }
  return { defaultProvider, defaultModel, enabledModels };
}
function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}
function stripPiEnabledThinkingSuffix(pattern) {
  const match = /^(.+):(?:off|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i.exec(
    pattern
  );
  return match?.[1] ?? pattern;
}
function piEnabledModelsMatch(model, enabledModels) {
  const full = model.trim().toLowerCase();
  const slash = full.indexOf("/");
  const modelPart = slash >= 0 ? full.slice(slash + 1) : full;
  for (const entry of enabledModels) {
    const rawPattern = entry.trim().toLowerCase();
    if (!rawPattern) continue;
    if (rawPattern === full || rawPattern === modelPart) return true;
    if (rawPattern.includes("*")) {
      const rawRe = globToRegExp(rawPattern);
      if (rawRe.test(full) || rawRe.test(modelPart)) return true;
    }
    const pattern = stripPiEnabledThinkingSuffix(rawPattern);
    if (!pattern) continue;
    if (pattern === full || pattern === modelPart) return true;
    if (pattern.includes("*")) {
      const re = globToRegExp(pattern);
      if (re.test(full) || re.test(modelPart)) return true;
    }
  }
  return false;
}
async function discoverPi(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  let settings = {
    defaultProvider: null,
    defaultModel: null,
    enabledModels: []
  };
  let authoritativeCatalog = false;
  const agentDir = resolveDirectorySetting(
    env.PI_CODING_AGENT_DIR,
    home,
    path18.join(home, ".pi", "agent")
  );
  const modelsPath = path18.join(agentDir, "models.json");
  const modelsSource = displayPath(modelsPath, home);
  const file = readTextFile(modelsPath);
  if (file.exists && file.text !== null) {
    sources.push(modelsSource);
    let parsedOk = false;
    try {
      JSON.parse(file.text);
      parsedOk = true;
    } catch (error) {
      errors.push(`Failed to parse ${modelsSource}: ${errorMessage(error)}`);
    }
    if (parsedOk) {
      const candidates = parsePiModelsJson(file.text, { source: modelsSource });
      if (candidates.length > 0) authoritativeCatalog = true;
      for (const candidate of candidates) {
        const key = candidate.model.toLowerCase();
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
    }
  } else if (file.error) {
    errors.push(`Failed to read ${modelsSource}: ${file.error}`);
  }
  const settingsPath = path18.join(agentDir, "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  if (settingsFile.exists && settingsFile.text !== null) {
    try {
      JSON.parse(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    settings = parsePiSettingsJson(settingsFile.text);
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }
  const resolved = harnessCommand(harness, env);
  if (resolved) {
    const capture = await runDiscoveryCommand(
      [...resolved.command, "--list-models"],
      spawnEnvFor(harness, env, resolved.resolvedEnv)
    );
    if (capture.error) {
      errors.push(`pi --list-models failed: ${capture.error}`);
    } else if (capture.code !== 0) {
      errors.push(`pi --list-models exited with code ${capture.code ?? "unknown"}.`);
    }
    if (capture.stdout.trim()) {
      const secrets = Object.values(harness.env ?? {}).filter(Boolean);
      let acceptedFromList = 0;
      for (const candidate of parsePiListModelsOutput(capture.stdout, {
        source: "pi --list-models"
      })) {
        if (containsAnySecret(candidate, secrets)) continue;
        acceptedFromList += 1;
        const key = candidate.model.toLowerCase();
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
      if (acceptedFromList > 0) {
        sources.push("pi --list-models");
        authoritativeCatalog = true;
      }
    }
  }
  let models = [...modelsByKey.values()];
  if (settings.enabledModels.length > 0) {
    const allModels = models;
    models = allModels.filter(
      (candidate) => piEnabledModelsMatch(candidate.model, settings.enabledModels)
    );
    if (models.length < allModels.length) authoritativeCatalog = false;
  }
  return { models, sources, errors, authoritativeCatalog };
}
function parseTomlStringValue(raw) {
  const value = raw.trim();
  if (!value) return null;
  const quote = value[0];
  if (quote === '"') {
    let out = "";
    for (let i = 1; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === '"') return out;
      if (ch === "\\") {
        const next = value[i + 1];
        if (next === void 0) break;
        if (next === "n") out += "\n";
        else if (next === "t") out += "	";
        else if (next === "r") out += "\r";
        else out += next;
        i += 1;
        continue;
      }
      out += ch;
    }
    return out.trim() || null;
  }
  if (quote === "'") {
    const end = value.indexOf("'", 1);
    if (end === -1) return value.slice(1).trim() || null;
    return value.slice(1, end).trim() || null;
  }
  const comment = value.indexOf("#");
  const scalar = (comment === -1 ? value : value.slice(0, comment)).trim();
  return scalar || null;
}
function parseCodexConfigToml(text) {
  const summary = {
    model: null,
    modelReasoningEffort: null,
    modelCatalogJson: null
  };
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let inTable = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inTable = true;
      continue;
    }
    if (inTable) continue;
    const match = /^(model|model_reasoning_effort|model_catalog_json)\s*=\s*(.*)$/.exec(
      line
    );
    if (!match) continue;
    const key = match[1];
    const value = parseTomlStringValue(match[2] ?? "");
    if (!value) continue;
    if (key === "model") summary.model = value;
    else if (key === "model_reasoning_effort") summary.modelReasoningEffort = value;
    else if (key === "model_catalog_json") summary.modelCatalogJson = value;
  }
  return summary;
}
function parseCodexModelCatalog(input, options = {}) {
  const source = sourceFromOption(options, "codex models catalog");
  let data = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      return [];
    }
  }
  const entries = isPlainObject4(data) && Array.isArray(data.models) ? data.models : Array.isArray(data) ? data : [];
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawEntry of entries) {
    if (!isPlainObject4(rawEntry)) continue;
    const visibility = typeof rawEntry.visibility === "string" ? rawEntry.visibility.trim().toLowerCase() : "";
    if (visibility === "hide" || visibility === "hidden") continue;
    const slug = typeof rawEntry.slug === "string" && rawEntry.slug.trim() ? rawEntry.slug.trim() : typeof rawEntry.id === "string" && rawEntry.id.trim() ? rawEntry.id.trim() : "";
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const displayName = typeof rawEntry.display_name === "string" && rawEntry.display_name.trim() ? rawEntry.display_name.trim() : typeof rawEntry.name === "string" && rawEntry.name.trim() ? rawEntry.name.trim() : slug;
    const defaultCandidate = typeof rawEntry.default_reasoning_level === "string" ? rawEntry.default_reasoning_level.trim() : typeof rawEntry.default_effort === "string" ? rawEntry.default_effort.trim() : null;
    const rawLevels = rawEntry.supported_reasoning_levels;
    const effortValues = [];
    if (Array.isArray(rawLevels)) {
      for (const level of rawLevels) {
        if (typeof level === "string") {
          effortValues.push(level);
        } else if (isPlainObject4(level)) {
          effortValues.push(level.effort ?? level.level ?? level.name);
        }
      }
    }
    const supportedEfforts = filterReasoningEfforts(effortValues);
    results.push({
      model: slug,
      label: `Codex \xB7 ${displayName}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
      source
    });
  }
  return results;
}
async function discoverCodex(harness, env, home) {
  void harness;
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const codexHome = resolveDirectorySetting(
    env.CODEX_HOME,
    home,
    path18.join(home, ".codex")
  );
  const configPath = path18.join(codexHome, "config.toml");
  const configSource = displayPath(configPath, home);
  let configSummary = {
    model: null,
    modelReasoningEffort: null,
    modelCatalogJson: null
  };
  const configFile = readTextFile(configPath);
  if (configFile.exists && configFile.text !== null) {
    sources.push(configSource);
    configSummary = parseCodexConfigToml(configFile.text);
  } else if (configFile.error) {
    errors.push(`Failed to read ${configSource}: ${configFile.error}`);
  }
  const catalogPaths = [];
  const addCatalogPath = (candidate) => {
    if (!candidate) return;
    const resolved = path18.resolve(candidate);
    if (catalogPaths.some((existing) => path18.resolve(existing) === resolved)) return;
    catalogPaths.push(resolved);
  };
  const explicitCatalogSetting = Boolean(configSummary.modelCatalogJson);
  if (explicitCatalogSetting) {
    const expanded = expandHomePath(configSummary.modelCatalogJson ?? "", home);
    const resolved = path18.isAbsolute(expanded) ? path18.resolve(expanded) : path18.resolve(codexHome, expanded);
    let isRegularFile = false;
    try {
      isRegularFile = fs16.statSync(resolved).isFile();
    } catch {
      isRegularFile = false;
    }
    if (isRegularFile) {
      addCatalogPath(resolved);
    } else {
      errors.push(
        `Configured model_catalog_json not found: ${displayPath(resolved, home)}`
      );
    }
  } else {
    addCatalogPath(path18.join(codexHome, "models_cache.json"));
    addCatalogPath(path18.join(codexHome, "models.json"));
  }
  const mergeCandidate = (candidate) => {
    const key = candidate.model.toLowerCase();
    const existing = modelsByKey.get(key);
    if (!existing) {
      modelsByKey.set(key, candidate);
      return;
    }
    const mergedEfforts = filterReasoningEfforts([
      ...existing.supportedEfforts,
      ...candidate.supportedEfforts
    ]);
    existing.supportedEfforts = mergedEfforts;
    existing.defaultEffort = normalizeDefaultEffort(
      existing.defaultEffort ?? candidate.defaultEffort,
      mergedEfforts
    );
    if (!existing.label || existing.label === `Codex \xB7 ${existing.model}`) {
      if (candidate.label) existing.label = candidate.label;
    }
  };
  let loadedCatalog = false;
  for (const catalogPath of catalogPaths) {
    const catalogSource = displayPath(catalogPath, home);
    const file = readTextFile(catalogPath);
    if (!file.exists || file.text === null) {
      if (file.error) {
        errors.push(`Failed to read ${catalogSource}: ${file.error}`);
      } else if (explicitCatalogSetting) {
        errors.push(`Configured model_catalog_json not found: ${catalogSource}`);
      }
      continue;
    }
    sources.push(catalogSource);
    let parsedOk = false;
    try {
      JSON.parse(file.text);
      parsedOk = true;
    } catch (error) {
      errors.push(`Failed to parse ${catalogSource}: ${errorMessage(error)}`);
    }
    if (!parsedOk) continue;
    const candidates = parseCodexModelCatalog(file.text, {
      source: catalogSource
    });
    if (candidates.length > 0) loadedCatalog = true;
    for (const candidate of candidates) {
      mergeCandidate(candidate);
    }
  }
  const activeModel = configSummary.model?.trim() ?? "";
  if (activeModel && !modelsByKey.has(activeModel.toLowerCase())) {
    const supportedEfforts = [];
    const defaultEffort = normalizeDefaultEffort(
      configSummary.modelReasoningEffort,
      supportedEfforts
    );
    modelsByKey.set(activeModel.toLowerCase(), {
      model: activeModel,
      label: `Codex \xB7 ${activeModel}`,
      supportedEfforts,
      defaultEffort,
      source: configFile.exists ? configSource : "codex config.toml"
    });
  }
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: loadedCatalog
  };
}
function leadingIndent2(raw) {
  let count = 0;
  while (count < raw.length && (raw[count] === " " || raw[count] === "	")) {
    count += 1;
  }
  return count;
}
function sanitizeYamlLines(text) {
  const rawLines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const lines = [];
  let skipIndent = null;
  for (const raw of rawLines) {
    const indent = leadingIndent2(raw);
    const trimmed = raw.trim();
    if (skipIndent !== null) {
      if (!trimmed || indent > skipIndent) continue;
      skipIndent = null;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.includes("!!js")) {
      skipIndent = indent;
      continue;
    }
    lines.push({ indent, content: trimmed, raw });
  }
  return lines;
}
function stripYamlComment(value) {
  let quote = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && value[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(value[i - 1] ?? ""))) {
      return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}
function parseYamlScalar(raw) {
  const value = stripYamlComment(raw.trim()).trim();
  if (!value) return "";
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
    }
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}
function parseYamlKey(content) {
  const colon = content.indexOf(":");
  if (colon === -1) return parseYamlScalar(content);
  return parseYamlScalar(content.slice(0, colon));
}
function extractItemBlocks(lines, targetId) {
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const match = /^-\s+id:\s*(.+)$/.exec(line.content);
    if (!match) continue;
    if (parseYamlScalar(match[1] ?? "") !== targetId) continue;
    const itemIndent = line.indent;
    const prefixMatch = /^(\s*)-\s+/.exec(line.raw);
    const fieldIndent = prefixMatch ? prefixMatch[0].length : itemIndent + 2;
    const block = [
      {
        indent: fieldIndent,
        content: line.content.replace(/^-\s+/, ""),
        raw: line.raw
      }
    ];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next || next.indent <= itemIndent) break;
      block.push(next);
    }
    blocks.push(block);
    i = j - 1;
  }
  return blocks;
}
function childrenAfter(lines, index, parentIndent) {
  const result = [];
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.indent <= parentIndent) break;
    result.push(line);
  }
  return result;
}
function minIndent(lines) {
  let min = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.indent < min) min = line.indent;
  }
  return min;
}
function findDirectField(lines, fieldName) {
  if (lines.length === 0) return null;
  const baseIndent = minIndent(lines);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.indent !== baseIndent) continue;
    if (line.content.startsWith("- ")) continue;
    const match = new RegExp(`^${fieldName}\\s*:(.*)$`).exec(line.content);
    if (!match) continue;
    return { index: i, line, value: parseYamlScalar(match[1] ?? "") };
  }
  return null;
}
function findAnyField(lines, fieldName) {
  let best = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.content.startsWith("- ")) continue;
    const match = new RegExp(`^${fieldName}\\s*:(.*)$`).exec(line.content);
    if (!match) continue;
    const candidate = { index: i, line, value: parseYamlScalar(match[1] ?? "") };
    if (!best || candidate.line.indent < best.line.indent) best = candidate;
  }
  return best;
}
function splitYamlSequenceItems(lines) {
  if (lines.length === 0) return [];
  let listIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.content === "-" || line.content.startsWith("- ")) {
      if (line.indent < listIndent) listIndent = line.indent;
    }
  }
  if (!Number.isFinite(listIndent)) return [];
  const items = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i += 1;
      continue;
    }
    if (line.indent < listIndent) break;
    if (line.indent !== listIndent || !(line.content === "-" || line.content.startsWith("- "))) {
      i += 1;
      continue;
    }
    const item = [];
    const afterDash = line.content.replace(/^-\s*/, "");
    if (afterDash) {
      const prefixMatch = /^(\s*)-\s+/.exec(line.raw);
      const fieldIndent = prefixMatch ? prefixMatch[0].length : listIndent + 2;
      item.push({ indent: fieldIndent, content: afterDash, raw: line.raw });
    }
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (!next) break;
      if (next.indent < listIndent) break;
      if (next.indent === listIndent && (next.content === "-" || next.content.startsWith("- "))) {
        break;
      }
      item.push(next);
    }
    if (item.length > 0) items.push(item);
    i = j;
  }
  return items;
}
function parseEffortKeysAfter(itemLines, effortLineIndex, effortLine) {
  const inline = stripYamlComment(
    effortLine.content.slice(effortLine.content.indexOf(":") + 1)
  ).trim();
  if (inline) {
    if (inline.startsWith("{")) {
      const end = inline.lastIndexOf("}");
      const inner = end > 0 ? inline.slice(1, end) : inline.slice(1);
      const keys2 = [];
      let depth = 0;
      let current = "";
      const parts = [];
      for (const ch of inner) {
        if (ch === "{" || ch === "[") depth += 1;
        else if (ch === "}" || ch === "]") depth -= 1;
        if (ch === "," && depth === 0) {
          parts.push(current);
          current = "";
        } else {
          current += ch;
        }
      }
      if (current.trim()) parts.push(current);
      for (const part of parts) {
        const colon = part.indexOf(":");
        const rawKey = colon === -1 ? part : part.slice(0, colon);
        const key = parseYamlScalar(rawKey);
        if (key) keys2.push(key);
      }
      return keys2;
    }
    if (inline.startsWith("[")) {
      const end = inline.lastIndexOf("]");
      const inner = end > 0 ? inline.slice(1, end) : inline.slice(1);
      return inner.split(",").map((part) => parseYamlScalar(part)).filter((part) => part.length > 0);
    }
    return [];
  }
  const descendants = [];
  for (let i = effortLineIndex + 1; i < itemLines.length; i += 1) {
    const line = itemLines[i];
    if (!line) break;
    if (line.indent <= effortLine.indent) break;
    descendants.push(line);
  }
  if (descendants.length === 0) return [];
  const childIndent = minIndent(descendants);
  const keys = [];
  for (const line of descendants) {
    if (line.indent !== childIndent) continue;
    if (line.content.startsWith("- ")) {
      const key2 = parseYamlScalar(line.content.replace(/^-\s+/, ""));
      if (key2) keys.push(key2);
      continue;
    }
    const key = parseYamlKey(line.content);
    if (key) keys.push(key);
  }
  return keys;
}
function parseDshModelItem(itemLines) {
  if (itemLines.length === 0) return null;
  const fieldIndent = minIndent(itemLines);
  let id = "";
  let name = "";
  let effortLine = null;
  for (let i = 0; i < itemLines.length; i += 1) {
    const line = itemLines[i];
    if (!line || line.indent !== fieldIndent) continue;
    if (!id) {
      const idMatch = /^(?:id|model)\s*:(.*)$/.exec(line.content);
      if (idMatch) {
        id = parseYamlScalar(idMatch[1] ?? "");
        continue;
      }
    }
    if (!name) {
      const nameMatch = /^(?:name|displayName)\s*:(.*)$/.exec(line.content);
      if (nameMatch) {
        name = parseYamlScalar(nameMatch[1] ?? "");
        continue;
      }
    }
    const effortMatch = /^reasoningEfforts\s*:(.*)$/.exec(line.content);
    if (effortMatch && !effortLine) {
      effortLine = { index: i, line };
    }
  }
  if (!id) return null;
  const rawEfforts = effortLine ? parseEffortKeysAfter(itemLines, effortLine.index, effortLine.line) : [];
  return {
    id,
    name,
    efforts: filterReasoningEfforts(rawEfforts)
  };
}
function parseDshModelsInSequence(lines) {
  const models = [];
  for (const item of splitYamlSequenceItems(lines)) {
    const parsed = parseDshModelItem(item);
    if (parsed) models.push(parsed);
  }
  return models;
}
function parseDshModelsFromProviderLines(providerLines) {
  let modelsLineIndex = -1;
  for (let i = 0; i < providerLines.length; i += 1) {
    const line = providerLines[i];
    if (!line || line.content.startsWith("- ")) continue;
    if (/^models\s*:/.test(line.content)) {
      modelsLineIndex = i;
      break;
    }
  }
  if (modelsLineIndex === -1) return [];
  const modelsLine = providerLines[modelsLineIndex];
  if (!modelsLine) return [];
  const inline = stripYamlComment(
    modelsLine.content.slice(modelsLine.content.indexOf(":") + 1)
  ).trim();
  if (inline && !inline.startsWith("[")) return [];
  const region = childrenAfter(providerLines, modelsLineIndex, modelsLine.indent);
  return parseDshModelsInSequence(region);
}
function parseDshProviderBlocks(block) {
  const configField = findDirectField(block, "config");
  if (!configField) return [];
  const configChildren = childrenAfter(block, configField.index, configField.line.indent);
  if (configChildren.length === 0) return [];
  const configChildIndent = minIndent(configChildren);
  let providersIndex = -1;
  for (let i = 0; i < configChildren.length; i += 1) {
    const line = configChildren[i];
    if (!line || line.indent !== configChildIndent) continue;
    if (/^providers\s*:/.test(line.content)) {
      providersIndex = i;
      break;
    }
  }
  if (providersIndex === -1) return [];
  const providersLine = configChildren[providersIndex];
  if (!providersLine) return [];
  const providerRegion = childrenAfter(
    configChildren,
    providersIndex,
    providersLine.indent
  );
  if (providerRegion.length === 0) return [];
  const rawModels = [];
  const firstLine = providerRegion[0];
  if (firstLine && (firstLine.content === "-" || firstLine.content.startsWith("- "))) {
    for (const item of splitYamlSequenceItems(providerRegion)) {
      const idField = findAnyField(item, "id");
      const providerId = idField?.value.trim() ?? "";
      if (!providerId) continue;
      rawModels.push({
        providerId,
        models: parseDshModelsFromProviderLines(item)
      });
    }
  } else {
    const keyIndent = minIndent(providerRegion);
    for (let i = 0; i < providerRegion.length; i += 1) {
      const line = providerRegion[i];
      if (!line || line.indent !== keyIndent) continue;
      if (line.content.startsWith("- ")) continue;
      const providerId = parseYamlKey(line.content);
      if (!providerId) continue;
      const providerLines = [];
      for (let j = i + 1; j < providerRegion.length; j += 1) {
        const next = providerRegion[j];
        if (!next || next.indent <= keyIndent) break;
        providerLines.push(next);
      }
      rawModels.push({
        providerId,
        models: parseDshModelsFromProviderLines(providerLines)
      });
    }
  }
  const candidates = [];
  for (const provider of rawModels) {
    for (const model of provider.models) {
      const supportedEfforts = filterReasoningEfforts(model.efforts);
      candidates.push({
        model: `${provider.providerId}/${model.id}`,
        label: `DSH \xB7 ${model.name || model.id}`,
        supportedEfforts,
        defaultEffort: normalizeDefaultEffort(null, supportedEfforts),
        source: "",
        reasoningEffort: null
      });
    }
  }
  return candidates;
}
function parseDshAgentDefaultBlock(block) {
  const configField = findDirectField(block, "config");
  if (!configField) return null;
  const configChildren = childrenAfter(block, configField.index, configField.line.indent);
  const provider = findDirectField(configChildren, "provider")?.value.trim() ?? "";
  const model = findDirectField(configChildren, "model")?.value.trim() ?? "";
  if (!provider || !model) return null;
  const reasoningEffort = findDirectField(configChildren, "reasoningEffort")?.value.trim() ?? "";
  return { provider, model, reasoningEffort };
}
function parseDshPatchYaml(text, options = {}) {
  const source = sourceFromOption(options, "cordis.patch.yml");
  const lines = sanitizeYamlLines(text);
  const modelsByKey = /* @__PURE__ */ new Map();
  for (const block of extractItemBlocks(lines, "llm-pi-ai")) {
    for (const candidate of parseDshProviderBlocks(block)) {
      candidate.source = source;
      const key = candidate.model.toLowerCase();
      if (!modelsByKey.has(key)) {
        modelsByKey.set(key, {
          model: candidate.model,
          label: candidate.label,
          supportedEfforts: candidate.supportedEfforts,
          defaultEffort: candidate.defaultEffort,
          source
        });
      }
    }
  }
  for (const block of extractItemBlocks(lines, "agent-default-model")) {
    const fallback = parseDshAgentDefaultBlock(block);
    if (!fallback) continue;
    const slug = `${fallback.provider}/${fallback.model}`;
    const key = slug.toLowerCase();
    const validEffort = isReasoningEffort(fallback.reasoningEffort) ? fallback.reasoningEffort : null;
    const existing = modelsByKey.get(key);
    if (existing) {
      if (validEffort) {
        existing.defaultEffort = normalizeDefaultEffort(
          validEffort,
          existing.supportedEfforts
        );
      }
      continue;
    }
    const supportedEfforts = [];
    modelsByKey.set(key, {
      model: slug,
      label: `DSH \xB7 ${fallback.model}`,
      supportedEfforts,
      defaultEffort: normalizeDefaultEffort(validEffort, supportedEfforts),
      source
    });
  }
  return [...modelsByKey.values()];
}
function mergeParsedModels(target, incoming) {
  for (const candidate of incoming) {
    const key = candidate.model.toLowerCase();
    const existing = target.get(key);
    if (!existing) {
      target.set(key, candidate);
      continue;
    }
    const mergedEfforts = filterReasoningEfforts([
      ...existing.supportedEfforts,
      ...candidate.supportedEfforts
    ]);
    existing.supportedEfforts = mergedEfforts;
    existing.defaultEffort = normalizeDefaultEffort(
      existing.defaultEffort ?? candidate.defaultEffort,
      mergedEfforts
    );
  }
}
async function discoverDsh(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  let authoritativeCatalog = false;
  const dshHome = resolveDirectorySetting(
    env.DSH_HOME,
    home,
    path18.join(home, ".dsh")
  );
  const inheritDesktop = harness.inheritDesktopProviders === true || env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS === "1" || env.DSH_HEADLESS_INHERIT_DESKTOP_PROVIDERS?.toLowerCase() === "true";
  const patchFiles = [
    ...inheritDesktop ? [path18.join(dshHome, "profiles", "desktop", "cordis.patch.yml")] : [],
    path18.join(dshHome, "profiles", "headless", "cordis.patch.yml")
  ];
  for (const patchFile of patchFiles) {
    const source = displayPath(patchFile, home);
    const file = readTextFile(patchFile);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    sources.push(source);
    authoritativeCatalog = true;
    mergeParsedModels(
      modelsByKey,
      parseDshPatchYaml(file.text, { source })
    );
  }
  if (modelsByKey.size === 0) {
    modelsByKey.set("deepseek-official/deepseek-chat", {
      model: "deepseek-official/deepseek-chat",
      label: "DSH \xB7 DeepSeek Chat",
      supportedEfforts: ["low", "high", "max"],
      defaultEffort: "high",
      source: "dsh default"
    });
    sources.push("dsh default");
    authoritativeCatalog = false;
  }
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog
  };
}
var CLAUDE_STANDARD_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
var CLAUDE_ALIASES = ["opus", "sonnet", "haiku"];
var CLAUDE_ALIAS_LABELS = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku"
};
function claudeLabel(model) {
  const friendly = CLAUDE_ALIAS_LABELS[model.toLowerCase()];
  return `Claude \xB7 ${friendly ?? model}`;
}
function claudeCandidate(model, source, defaultCandidate = "medium", labelOverride) {
  const supportedEfforts = [...CLAUDE_STANDARD_EFFORTS];
  return {
    model,
    label: labelOverride ?? claudeLabel(model),
    supportedEfforts,
    defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
    source
  };
}
function parseClaudeSettingsDetail(text, source) {
  let data;
  try {
    data = parseJsonc(text);
  } catch {
    return {
      models: [],
      hasExplicitAvailableModels: false,
      hasModelPickerOptions: false
    };
  }
  if (!isPlainObject4(data)) {
    return {
      models: [],
      hasExplicitAvailableModels: false,
      hasModelPickerOptions: false
    };
  }
  const entries = [];
  const seen = /* @__PURE__ */ new Set();
  const addEntry = (value, label) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ model: trimmed, label });
  };
  const modelPicker = isPlainObject4(data.modelPicker) ? data.modelPicker : null;
  const rawPickerOptions = modelPicker && Array.isArray(modelPicker.options) ? modelPicker.options : null;
  const replaceBuiltInOptions = modelPicker?.replaceBuiltInOptions === true;
  const pickerEntries = [];
  const pickerSeen = /* @__PURE__ */ new Set();
  if (rawPickerOptions) {
    for (const option of rawPickerOptions) {
      if (!isPlainObject4(option)) continue;
      if (typeof option.model !== "string") continue;
      const model = option.model.trim();
      if (!model) continue;
      const key = model.toLowerCase();
      if (pickerSeen.has(key)) continue;
      pickerSeen.add(key);
      const label = typeof option.label === "string" && option.label.trim() ? option.label.trim() : void 0;
      pickerEntries.push({ model, label });
    }
  }
  const hasValidPickerOptions = pickerEntries.length > 0;
  const hasModelPickerOptions = hasValidPickerOptions;
  for (const entry of pickerEntries) addEntry(entry.model, entry.label);
  const availableModels = Array.isArray(data.availableModels) ? data.availableModels : null;
  const hasExplicitAvailableModels = availableModels !== null && availableModels.length > 0;
  const explicitAliasExempt = /* @__PURE__ */ new Set();
  if (replaceBuiltInOptions && hasValidPickerOptions) {
    for (const entry of pickerEntries) {
      explicitAliasExempt.add(entry.model.toLowerCase());
    }
    if (availableModels) {
      for (const item of availableModels) {
        if (typeof item === "string" && item.trim()) {
          explicitAliasExempt.add(item.trim().toLowerCase());
        }
      }
    }
  }
  const skipBareModel = (value) => {
    if (!replaceBuiltInOptions || !hasValidPickerOptions) return false;
    if (typeof value !== "string") return false;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return false;
    return CLAUDE_ALIASES.includes(trimmed) && !explicitAliasExempt.has(trimmed);
  };
  if (!skipBareModel(data.model)) addEntry(data.model);
  if (availableModels) {
    for (const item of availableModels) addEntry(item);
  }
  if (isPlainObject4(data.env)) {
    addEntry(data.env.ANTHROPIC_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_OPUS_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    addEntry(data.env.ANTHROPIC_DEFAULT_HAIKU_MODEL);
  }
  const modelSettings = isPlainObject4(data.modelSettings) ? data.modelSettings : null;
  const effortForModel = (slug) => {
    if (!modelSettings) return void 0;
    let entry = modelSettings[slug];
    if (entry === void 0) {
      const target = slug.toLowerCase();
      for (const [key, value] of Object.entries(modelSettings)) {
        if (key.toLowerCase() === target) {
          entry = value;
          break;
        }
      }
    }
    if (!isPlainObject4(entry)) return void 0;
    const effort = entry.effortLevel;
    return typeof effort === "string" && effort.trim() ? effort.trim() : void 0;
  };
  const results = [];
  for (const entry of entries) {
    let labelOverride;
    if (entry.label) {
      const cleaned = entry.label.replace(/^Claude\s+/i, "").trim();
      if (cleaned) labelOverride = `Claude \xB7 ${cleaned}`;
    }
    results.push(
      claudeCandidate(
        entry.model,
        source,
        effortForModel(entry.model),
        labelOverride
      )
    );
  }
  return { models: results, hasExplicitAvailableModels, hasModelPickerOptions };
}
function claudeAliasModels(source = "claude aliases") {
  return CLAUDE_ALIASES.map((alias) => claudeCandidate(alias, source));
}
async function discoverClaude(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  let hasExplicitAvailableModels = false;
  let hasModelPickerOptions = false;
  const claudeHome = resolveDirectorySetting(
    env.CLAUDE_CONFIG_DIR,
    home,
    path18.join(home, ".claude")
  );
  const settingsPath = path18.join(claudeHome, "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  const settingsExists = settingsFile.exists;
  if (settingsFile.exists && settingsFile.text !== null) {
    sources.push(settingsSource);
    try {
      parseJsonc(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    const detail = parseClaudeSettingsDetail(settingsFile.text, settingsSource);
    hasExplicitAvailableModels = detail.hasExplicitAvailableModels;
    hasModelPickerOptions = detail.hasModelPickerOptions;
    mergeParsedModels(modelsByKey, detail.models);
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }
  if (modelsByKey.size === 0 && !hasModelPickerOptions && (settingsExists || isHarnessInstalled(harness, env))) {
    const aliasSource = "claude aliases";
    const aliases = claudeAliasModels(aliasSource);
    for (const alias of aliases) {
      if (!modelsByKey.has(alias.model.toLowerCase())) {
        modelsByKey.set(alias.model.toLowerCase(), alias);
      }
    }
    if (aliases.length > 0) sources.push(aliasSource);
  }
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: hasExplicitAvailableModels || hasModelPickerOptions
  };
}
var GEMINI_STANDARD_EFFORTS = ["low", "medium", "high"];
var GEMINI_PRESETS = [
  { model: "gemini-2.5-pro", label: "Gemini \xB7 Pro", defaultEffort: "high" },
  { model: "gemini-2.5-flash", label: "Gemini \xB7 Flash", defaultEffort: "medium" }
];
function geminiLabel(model) {
  const preset = GEMINI_PRESETS.find((entry) => entry.model === model);
  return preset ? preset.label : `Gemini \xB7 ${model}`;
}
function geminiCandidate(model, source, defaultCandidate = "high") {
  const supportedEfforts = [...GEMINI_STANDARD_EFFORTS];
  return {
    model,
    label: geminiLabel(model),
    supportedEfforts,
    defaultEffort: normalizeDefaultEffort(defaultCandidate, supportedEfforts),
    source
  };
}
function parseGeminiSettingsJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.gemini/settings.json");
  let data;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  if (!isPlainObject4(data)) return [];
  let modelName = "";
  if (typeof data.model === "string" && data.model.trim()) {
    modelName = data.model.trim();
  } else if (isPlainObject4(data.model)) {
    const nested = typeof data.model.name === "string" ? data.model.name : typeof data.model.model === "string" ? data.model.model : "";
    modelName = nested.trim();
  }
  if (!modelName) return [];
  return [geminiCandidate(modelName, source)];
}
function geminiPresetModels(source = "gemini presets") {
  return GEMINI_PRESETS.map(
    (preset) => geminiCandidate(preset.model, source, preset.defaultEffort)
  );
}
async function discoverGemini(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const settingsPath = path18.join(home, ".gemini", "settings.json");
  const settingsSource = displayPath(settingsPath, home);
  const settingsFile = readTextFile(settingsPath);
  const settingsExists = settingsFile.exists;
  if (settingsFile.exists && settingsFile.text !== null) {
    sources.push(settingsSource);
    try {
      parseJsonc(settingsFile.text);
    } catch (error) {
      errors.push(`Failed to parse ${settingsSource}: ${errorMessage(error)}`);
    }
    mergeParsedModels(
      modelsByKey,
      parseGeminiSettingsJson(settingsFile.text, { source: settingsSource })
    );
  } else if (settingsFile.error) {
    errors.push(`Failed to read ${settingsSource}: ${settingsFile.error}`);
  }
  if (modelsByKey.size === 0 && (settingsExists || isHarnessInstalled(harness, env))) {
    const presetSource = "gemini presets";
    const presets = geminiPresetModels(presetSource);
    for (const preset of presets) {
      if (!modelsByKey.has(preset.model.toLowerCase())) {
        modelsByKey.set(preset.model.toLowerCase(), preset);
      }
    }
    if (presets.length > 0) sources.push(presetSource);
  }
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: false
  };
}
var OPENCODE_STANDARD_EFFORTS = [];
function opencodeCandidate(model, source) {
  return {
    model,
    label: `OpenCode \xB7 ${model}`,
    supportedEfforts: [...OPENCODE_STANDARD_EFFORTS],
    defaultEffort: null,
    source
  };
}
function parseOpenCodeConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.config/opencode/opencode.json");
  let data;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  if (!isPlainObject4(data)) return [];
  const slugs = [];
  const addSlug = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed) slugs.push(trimmed);
  };
  addSlug(data.model);
  addSlug(data.small_model);
  if (isPlainObject4(data.provider)) {
    for (const [providerId, providerValue] of Object.entries(data.provider)) {
      if (!isPlainObject4(providerValue)) continue;
      const provider = providerId.trim();
      if (!provider) continue;
      const models = providerValue.models;
      if (isPlainObject4(models)) {
        for (const modelKey of Object.keys(models)) {
          const id = modelKey.trim();
          if (id) slugs.push(`${provider}/${id}`);
        }
      } else if (Array.isArray(models)) {
        for (const item of models) {
          if (typeof item === "string" && item.trim()) {
            slugs.push(`${provider}/${item.trim()}`);
          } else if (isPlainObject4(item)) {
            const id = typeof item.id === "string" ? item.id.trim() : typeof item.name === "string" ? item.name.trim() : "";
            if (id) slugs.push(`${provider}/${id}`);
          }
        }
      }
    }
  }
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const slug of slugs) {
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(opencodeCandidate(slug, source));
  }
  return results;
}
function parseOpenCodeModelsOutput(output, options = {}) {
  const source = sourceFromOption(options, "opencode models");
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawLine of stripAnsi(output).replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/\s/.test(line)) continue;
    if (line.startsWith("#") || line.startsWith("-")) continue;
    if (line.includes("://") || line.includes("=")) continue;
    const slash = line.indexOf("/");
    if (slash <= 0 || slash >= line.length - 1) continue;
    const provider = line.slice(0, slash);
    const model = line.slice(slash + 1);
    if (!isSafeProviderToken(provider) || !isSafeModelToken(model)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(opencodeCandidate(line, source));
  }
  return results;
}
async function discoverOpencode(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  let authoritativeCatalog = false;
  const configPaths = [path18.join(home, ".config", "opencode", "opencode.json")];
  if (process.platform === "win32" && env.APPDATA?.trim()) {
    const appDataConfig = path18.join(env.APPDATA.trim(), "opencode", "opencode.json");
    if (!configPaths.some((existing) => path18.resolve(existing) === path18.resolve(appDataConfig))) {
      configPaths.push(appDataConfig);
    }
  }
  for (const configPath of configPaths) {
    const source = displayPath(configPath, home);
    const file = readTextFile(configPath);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    sources.push(source);
    try {
      parseJsonc(file.text);
    } catch (error) {
      errors.push(`Failed to parse ${source}: ${errorMessage(error)}`);
    }
    mergeParsedModels(
      modelsByKey,
      parseOpenCodeConfigJson(file.text, { source })
    );
    if (modelsByKey.size > 0) authoritativeCatalog = true;
  }
  const resolved = harnessCommand(harness, env);
  if (resolved) {
    const capture = await runDiscoveryCommand(
      [...resolved.command, "models"],
      spawnEnvFor(harness, env, resolved.resolvedEnv)
    );
    if (capture.error) {
      errors.push(`opencode models failed: ${capture.error}`);
    } else if (capture.code !== 0) {
      errors.push(`opencode models exited with code ${capture.code ?? "unknown"}.`);
    }
    if (capture.stdout.trim()) {
      const secrets = Object.values(harness.env ?? {}).filter(Boolean);
      sources.push("opencode models");
      for (const candidate of parseOpenCodeModelsOutput(capture.stdout, {
        source: "opencode models"
      })) {
        if (containsAnySecret(candidate, secrets)) continue;
        authoritativeCatalog = true;
        const key = candidate.model.toLowerCase();
        if (!modelsByKey.has(key)) modelsByKey.set(key, candidate);
      }
    }
  }
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog
  };
}
var JSON_MODEL_KEYS = [
  "model",
  "defaultModel",
  "default_model",
  "modelName",
  "model_name",
  "modelId",
  "model_id",
  "selectedModel",
  "selected_model",
  "GOOSE_MODEL",
  "amp.model",
  "amp.mode",
  "amp.defaultMode"
];
var JSON_MODEL_ARRAY_KEYS = [
  "models",
  "availableModels",
  "available_models",
  "customModels",
  "custom_models"
];
function modelNameFromValue(value) {
  if (typeof value === "string") return value.trim();
  if (!isPlainObject4(value)) return "";
  for (const key of ["id", "model", "modelId", "model_id", "slug", "name"]) {
    const inner = value[key];
    if (typeof inner === "string" && inner.trim()) return inner.trim();
  }
  return "";
}
function collectJsonModelNames(data) {
  if (!isPlainObject4(data)) return [];
  const names = [];
  const add = (value) => {
    const name = modelNameFromValue(value);
    if (name) names.push(name);
  };
  for (const key of JSON_MODEL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(data, key)) add(data[key]);
  }
  for (const key of JSON_MODEL_ARRAY_KEYS) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) add(entry);
  }
  if (isPlainObject4(data.llm)) {
    for (const key of ["model", "defaultModel", "modelName"]) {
      if (Object.prototype.hasOwnProperty.call(data.llm, key)) {
        add(data.llm[key]);
      }
    }
  }
  return names;
}
function simpleModelCandidate(harnessLabel, model, source, supportedEfforts = [], defaultEffort = null) {
  const efforts = filterReasoningEfforts(supportedEfforts);
  return {
    model,
    label: `${harnessLabel} \xB7 ${model}`,
    supportedEfforts: efforts,
    defaultEffort: normalizeDefaultEffort(defaultEffort, efforts),
    source
  };
}
function presetCandidate(label, model, source, supportedEfforts = [], defaultEffort = null) {
  const efforts = filterReasoningEfforts(supportedEfforts);
  return {
    model,
    label,
    supportedEfforts: efforts,
    defaultEffort: normalizeDefaultEffort(defaultEffort, efforts),
    source
  };
}
function modelsFromJsonText(text, source, harnessLabel, supportedEfforts = [], defaultEffort = null) {
  let data;
  try {
    data = parseJsonc(text);
  } catch {
    return [];
  }
  const names = collectJsonModelNames(data);
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(
      simpleModelCandidate(
        harnessLabel,
        name,
        source,
        supportedEfforts,
        defaultEffort
      )
    );
  }
  return results;
}
function jsonConfigHasModelCatalogList(text) {
  let data;
  try {
    data = parseJsonc(text);
  } catch {
    return false;
  }
  if (!isPlainObject4(data)) return false;
  for (const key of JSON_MODEL_ARRAY_KEYS) {
    const value = data[key];
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (modelNameFromValue(entry)) return true;
    }
  }
  return false;
}
function readLocalConfigModels(specs, home, sources, errors, modelsByKey) {
  let foundAny = false;
  let parsedCount = 0;
  let hasCatalogList = false;
  for (const spec of specs) {
    const source = displayPath(spec.filePath, home);
    const file = readTextFile(spec.filePath);
    if (!file.exists || file.text === null) {
      if (file.error) errors.push(`Failed to read ${source}: ${file.error}`);
      continue;
    }
    foundAny = true;
    sources.push(source);
    try {
      parseJsonc(file.text);
    } catch (error) {
      if (spec.filePath.toLowerCase().endsWith(".json")) {
        errors.push(`Failed to parse ${source}: ${errorMessage(error)}`);
      }
    }
    if (!hasCatalogList && jsonConfigHasModelCatalogList(file.text)) {
      hasCatalogList = true;
    }
    const parsed = spec.parse(file.text, source);
    parsedCount += parsed.length;
    mergeParsedModels(modelsByKey, parsed);
  }
  return { found: foundAny, parsedCount, hasCatalogList };
}
function addDefaultPresets(harness, env, configFound, presetSource, presets, sources, modelsByKey) {
  const installState = harnessInstallState(harness, env);
  if (installState === "stub") return;
  if (installState === "missing") {
    if (!configFound || modelsByKey.size === 0) return;
  }
  for (const preset of presets) {
    const key = preset.model.toLowerCase();
    if (!modelsByKey.has(key)) modelsByKey.set(key, preset);
  }
  if (presets.length > 0) sources.push(presetSource);
}
function parseCopilotConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.copilot/config.json");
  return modelsFromJsonText(text, source, "Copilot");
}
function parseCursorConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.cursor/cli-config.json");
  return modelsFromJsonText(text, source, "Cursor");
}
function parseQwenSettingsJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.qwen/settings.json");
  return modelsFromJsonText(text, source, "Qwen");
}
function parseKimiConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.kimi/config.json");
  return modelsFromJsonText(text, source, "Kimi");
}
function parseKimiConfigToml(text, options = {}) {
  const source = sourceFromOption(options, "~/.kimi/config.toml");
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const match = /^(?:model|default_model|model_name|defaultModel|modelName)\s*=\s*["']([^"']+)["']/.exec(
      line
    );
    const model = match?.[1]?.trim() ?? "";
    if (!model) continue;
    const key = model.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(simpleModelCandidate("Kimi", model, source));
  }
  return results;
}
function parseDroidConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.factory/config.json");
  return modelsFromJsonText(
    text,
    source,
    "Droid",
    ["low", "medium", "high"],
    "medium"
  );
}
function parseAmpConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.amp/config.json");
  return modelsFromJsonText(text, source, "Amp");
}
function parseGooseConfigJson(text, options = {}) {
  const source = sourceFromOption(options, "~/.config/goose/config.json");
  return modelsFromJsonText(text, source, "Goose");
}
function parseGooseConfigYaml(text, options = {}) {
  const source = sourceFromOption(options, "~/.config/goose/config.yaml");
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\s*(?:GOOSE_MODEL|model|default_model|model_name)\s*:\s*(.*)$/.exec(
      rawLine
    );
    if (!match) continue;
    let value = (match[1] ?? "").replace(/\s+#.*$/, "").trim();
    if (!value || value.startsWith("!")) continue;
    if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).trim();
    }
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(simpleModelCandidate("Goose", value, source));
  }
  return results;
}
async function discoverCopilot(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".copilot", "config.json"),
        parse: parseCopilotConfigJson
      },
      {
        filePath: path18.join(home, ".copilot", "settings.json"),
        parse: parseCopilotConfigJson
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "copilot presets",
    [presetCandidate("Copilot \xB7 Default", "default", "copilot presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverCursor(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".cursor", "cli-config.json"),
        parse: parseCursorConfigJson
      },
      {
        filePath: path18.join(home, ".cursor", "config.json"),
        parse: parseCursorConfigJson
      },
      {
        filePath: path18.join(home, ".cursor", "agent", "config.json"),
        parse: parseCursorConfigJson
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "cursor presets",
    [presetCandidate("Cursor \xB7 Auto", "auto", "cursor presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverQwen(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".qwen", "settings.json"),
        parse: parseQwenSettingsJson
      },
      {
        filePath: path18.join(home, ".qwen", "config.json"),
        parse: parseQwenSettingsJson
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "qwen presets",
    [presetCandidate("Qwen \xB7 Coder", "default", "qwen presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverKimi(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".kimi", "config.json"),
        parse: parseKimiConfigJson
      },
      {
        filePath: path18.join(home, ".kimi", "config.toml"),
        parse: (text, source) => parseKimiConfigToml(text, { source })
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "kimi presets",
    [presetCandidate("Kimi \xB7 Default", "default", "kimi presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverDroid(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".factory", "config.json"),
        parse: parseDroidConfigJson
      },
      {
        filePath: path18.join(home, ".factory", "settings.json"),
        parse: parseDroidConfigJson
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "droid presets",
    [
      presetCandidate(
        "Droid \xB7 Default",
        "default",
        "droid presets",
        ["low", "medium", "high"],
        "medium"
      )
    ],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverAmp(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const configFile = readLocalConfigModels(
    [
      {
        filePath: path18.join(home, ".amp", "config.json"),
        parse: parseAmpConfigJson
      },
      {
        filePath: path18.join(home, ".amp", "settings.json"),
        parse: parseAmpConfigJson
      },
      {
        filePath: path18.join(home, ".config", "amp", "settings.json"),
        parse: parseAmpConfigJson
      },
      {
        filePath: path18.join(home, ".config", "amp", "config.json"),
        parse: parseAmpConfigJson
      }
    ],
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "amp presets",
    [presetCandidate("Amp \xB7 Smart", "smart", "amp presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
async function discoverGoose(harness, env, home) {
  const sources = [];
  const errors = [];
  const modelsByKey = /* @__PURE__ */ new Map();
  const specs = [
    {
      filePath: path18.join(home, ".config", "goose", "config.yaml"),
      parse: (text, source) => parseGooseConfigYaml(text, { source })
    },
    {
      filePath: path18.join(home, ".config", "goose", "config.json"),
      parse: parseGooseConfigJson
    }
  ];
  if (env.APPDATA?.trim()) {
    specs.push({
      filePath: path18.join(
        env.APPDATA.trim(),
        "Block",
        "goose",
        "config",
        "config.yaml"
      ),
      parse: (text, source) => parseGooseConfigYaml(text, { source })
    });
  }
  const configFile = readLocalConfigModels(
    specs,
    home,
    sources,
    errors,
    modelsByKey
  );
  const configFound = configFile.found;
  addDefaultPresets(
    harness,
    env,
    configFound,
    "goose presets",
    [presetCandidate("Goose \xB7 Default", "default", "goose presets")],
    sources,
    modelsByKey
  );
  return {
    models: [...modelsByKey.values()],
    sources,
    errors,
    authoritativeCatalog: configFile.hasCatalogList
  };
}
function isAlreadyConfigured(config, harnessId, model) {
  const target = model.trim().toLowerCase();
  const harnessTarget = harnessId.trim().toLowerCase();
  return config.models.some((profile) => {
    if (profile.harness.trim().toLowerCase() !== harnessTarget) return false;
    return profile.model.trim().toLowerCase() === target;
  });
}
function uniqueSources(sources) {
  const result = [];
  const seen = /* @__PURE__ */ new Set();
  for (const source of sources) {
    const trimmed = source.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}
async function discoverHarness(harness, env, home) {
  const errors = [];
  try {
    switch (harness.type) {
      case "pi": {
        const result = await discoverPi(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "codex": {
        const result = await discoverCodex(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "dsh": {
        const result = await discoverDsh(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "claude": {
        const result = await discoverClaude(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "gemini": {
        const result = await discoverGemini(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "opencode": {
        const result = await discoverOpencode(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "copilot": {
        const result = await discoverCopilot(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "cursor": {
        const result = await discoverCursor(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "qwen": {
        const result = await discoverQwen(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "kimi": {
        const result = await discoverKimi(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "droid": {
        const result = await discoverDroid(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "amp": {
        const result = await discoverAmp(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "goose": {
        const result = await discoverGoose(harness, env, home);
        errors.push(...result.errors);
        return {
          rawModels: result.models,
          sources: result.sources,
          error: errors.length > 0 ? errors.join("; ") : null,
          authoritativeCatalog: result.authoritativeCatalog ?? false
        };
      }
      case "acp":
        return { rawModels: [], sources: [], error: null };
      case "custom":
        return { rawModels: [], sources: [], error: null };
      default:
        return {
          rawModels: [],
          sources: [],
          error: `Unsupported harness type '${String(harness.type)}'.`
        };
    }
  } catch (error) {
    return {
      rawModels: [],
      sources: [],
      error: errorMessage(error)
    };
  }
}
function makeSuggestedId(harnessId, model, usedIds) {
  const harnessPart = slugifyModelIdPart(harnessId);
  const modelPart = slugifyModelIdPart(model);
  const avoidDoublePrefix = harnessPart.length > 0 && modelPart.length > 0 && (modelPart === harnessPart || modelPart.startsWith(`${harnessPart}-`));
  const base = (avoidDoublePrefix ? modelPart : slugifyModelIdPart(`${harnessId}-${model}`)) || modelPart || harnessPart || "model";
  let candidate = base;
  let counter = 2;
  while (usedIds.has(candidate.toLowerCase())) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  usedIds.add(candidate.toLowerCase());
  return candidate;
}
async function discoverModels(config, options = {}) {
  const env = options.env ?? process.env;
  const requested = options.harnessIds && options.harnessIds.length > 0 ? options.harnessIds : null;
  const harnessList = [];
  if (requested) {
    for (const id of requested) {
      harnessList.push({ id, harness: config.harnesses[id] ?? null });
    }
  } else {
    for (const harness of Object.values(config.harnesses)) {
      harnessList.push({ id: harness.id, harness });
    }
  }
  const discovered = await Promise.all(
    harnessList.map(async (entry) => {
      if (!entry.harness) {
        return {
          entry,
          internal: {
            rawModels: [],
            sources: [],
            error: `Unknown harness id '${entry.id}'.`
          }
        };
      }
      const harnessEnv = {
        ...env,
        ...entry.harness.env ?? {}
      };
      const harnessHome = getEffectiveHomeDir(harnessEnv);
      const internal = await discoverHarness(entry.harness, harnessEnv, harnessHome);
      return { entry, internal };
    })
  );
  const usedIds = /* @__PURE__ */ new Set();
  for (const profile of config.models) {
    const id = profile.id.trim().toLowerCase();
    if (id) usedIds.add(id);
  }
  const models = [];
  const summaries = [];
  for (const { entry, internal } of discovered) {
    const harness = entry.harness;
    const harnessId = harness?.id ?? entry.id;
    const harnessType = harness?.type ?? "custom";
    const displayName = harness?.displayName ?? entry.id;
    const enabled = harness?.enabled ?? false;
    const cleanedModels = [];
    const seenModelKeys = /* @__PURE__ */ new Set();
    for (const raw of internal.rawModels) {
      const model = raw.model.trim();
      if (!model) continue;
      const modelKey = model.toLowerCase();
      if (seenModelKeys.has(modelKey)) continue;
      seenModelKeys.add(modelKey);
      const supportedEfforts = filterReasoningEfforts(raw.supportedEfforts ?? []);
      const defaultEffort = normalizeDefaultEffort(
        raw.defaultEffort,
        supportedEfforts
      );
      const label = raw.label.trim() || `${harnessType} \xB7 ${model}`;
      const source = raw.source.trim() || "unknown";
      cleanedModels.push({
        model,
        label,
        supportedEfforts,
        defaultEffort,
        source
      });
    }
    for (const candidate of cleanedModels) {
      const suggestedId = makeSuggestedId(harnessId, candidate.model, usedIds);
      models.push({
        harness: harnessId,
        harnessType,
        model: candidate.model,
        label: candidate.label,
        suggestedId,
        supportedEfforts: candidate.supportedEfforts,
        defaultEffort: candidate.defaultEffort,
        source: candidate.source,
        alreadyConfigured: isAlreadyConfigured(
          config,
          harnessId,
          candidate.model
        )
      });
    }
    const sources = uniqueSources([
      ...internal.sources,
      ...cleanedModels.map((candidate) => candidate.source)
    ]);
    summaries.push({
      harness: harnessId,
      harnessType,
      displayName,
      enabled,
      count: cleanedModels.length,
      sources,
      error: internal.error,
      authoritativeCatalog: internal.authoritativeCatalog ?? false
    });
  }
  return { models, harnesses: summaries };
}

// mcp-server/src/session-transcripts.ts
import fs17 from "node:fs";
import os8 from "node:os";
import path19 from "node:path";
import zlib from "node:zlib";
import { StringDecoder as StringDecoder3 } from "node:string_decoder";
import { randomUUID as randomUUID2 } from "node:crypto";
import { createRequire } from "node:module";
var requireBuiltin = createRequire(import.meta.url);
var MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
var MAX_STREAMED_JSONL_BYTES = 64 * 1024 * 1024;
var TRANSCRIPT_CACHE_LIMIT = 32;
var MAX_SCAN_ENTRIES = 2e4;
function zstdApi() {
  return zlib;
}
function isZstdFile(filePath) {
  return filePath.endsWith(".zst") || filePath.endsWith(".zstd");
}
function zstdWriteAvailable() {
  return typeof zstdApi().zstdCompressSync === "function";
}
function hasZstdRead() {
  return typeof zstdApi().zstdDecompressSync === "function";
}
function isValidTranscriptSessionId(value) {
  return typeof value === "string" && value.trim().length > 0 && value.trim() === value && !value.includes("..") && !value.includes("/") && !value.includes("\\") && !value.includes("\0");
}
function assertValidSessionId(value) {
  if (!isValidTranscriptSessionId(value)) {
    throw new Error("Invalid or unsafe session_id for native transcript access.");
  }
}
var cachedSqliteSupport;
function hasSqliteSupport() {
  if (cachedSqliteSupport !== void 0) return cachedSqliteSupport;
  try {
    const mod = requireBuiltin("node:sqlite");
    cachedSqliteSupport = typeof mod.DatabaseSync === "function";
  } catch {
    cachedSqliteSupport = false;
  }
  return cachedSqliteSupport;
}
function getBackendTranscriptCapabilities(backend) {
  switch (backend) {
    case "claude":
    case "pi":
    case "copilot":
    case "gemini":
    case "qwen":
    case "kimi":
    case "droid":
    case "cursor":
      return { read: true, rewind: true, fork: true, delete: true };
    case "codex":
    case "dsh":
      return { read: true, rewind: true, fork: true, delete: true };
    case "opencode":
    case "goose":
      return { read: true, rewind: true, fork: true, delete: true };
    default:
      return { read: false, rewind: false, fork: false, delete: false };
  }
}
function capsForFile(backend, filePath, format) {
  if (format === "sqlite") return { read: true, rewind: false, fork: false, delete: hasSqliteSupport() };
  const base = getBackendTranscriptCapabilities(backend);
  if (isZstdFile(filePath)) {
    const canZstd = hasZstdRead() && zstdWriteAvailable();
    return {
      read: hasZstdRead(),
      rewind: base.rewind && canZstd,
      fork: base.fork && canZstd,
      delete: base.delete
    };
  }
  return base;
}
function normalizeLocateOptions(input) {
  if (!input) return {};
  if (typeof input === "string") return { cwd: input };
  const record = input;
  const optionKeys = ["env", "home", "cwd", "workdir", "maxBytes"];
  if (optionKeys.some((key) => key in record)) {
    return input;
  }
  return { env: input };
}
function resolveHome(options) {
  const env = options.env ?? process.env;
  const candidate = options.home || env.HOME || env.USERPROFILE || os8.homedir();
  return path19.resolve(candidate);
}
function expandHomeDir(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path19.join(home, value.slice(2));
  }
  return value;
}
function cwdValues(options) {
  const raw = options.cwd || options.workdir;
  return raw && raw.trim() ? [path19.resolve(raw), raw] : [];
}
function encodedCwdVariants(cwd) {
  const norm = path19.resolve(cwd);
  const slash = norm.replace(/\\/g, "/");
  const dash = slash.replace(/[^A-Za-z0-9]/g, "-");
  const compact = slash.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return [.../* @__PURE__ */ new Set([
    dash,
    `-${dash}-`,
    `--${dash}--`,
    `--${compact}--`,
    slash.replace(/^\/+/, "").replace(/\//g, "-")
  ])];
}
function safeStat(target) {
  try {
    return fs17.statSync(target);
  } catch {
    return null;
  }
}
function isExistingFile(target) {
  const stat = safeStat(target);
  return Boolean(stat && stat.isFile());
}
function isExistingDir(target) {
  const stat = safeStat(target);
  return Boolean(stat && stat.isDirectory());
}
function safeReaddir(dir) {
  try {
    return fs17.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
function listImmediateSubdirs(dir) {
  return safeReaddir(dir).filter((entry) => entry.isDirectory()).map((entry) => path19.join(dir, entry.name));
}
function orderedCwdDirs(root, options) {
  const all = listImmediateSubdirs(root);
  const preferred = [];
  for (const cwd of cwdValues(options)) {
    for (const encoded of encodedCwdVariants(cwd)) {
      const candidate = path19.join(root, encoded);
      if (isExistingDir(candidate) && !preferred.includes(candidate)) {
        preferred.push(candidate);
      }
    }
  }
  return [...preferred, ...all.filter((dir) => !preferred.includes(dir))];
}
function collectFiles(root, maxDepth, predicate, limit = MAX_SCAN_ENTRIES) {
  const found = [];
  const queue = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < limit && found.length < limit) {
    const current = queue.shift();
    visited += 1;
    for (const entry of safeReaddir(current.dir)) {
      const full = path19.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth) {
          queue.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (isExistingFile(full) && predicate(full, entry.name)) {
          found.push(full);
          if (found.length >= limit) break;
        }
      }
    }
  }
  return found;
}
function sortNewestFirst(files) {
  return files.map((file) => ({ file, mtime: safeStat(file)?.mtimeMs ?? 0 })).sort((a, b) => b.mtime - a.mtime || b.file.localeCompare(a.file)).map((entry) => entry.file);
}
function makeLocation(backend, sessionId, filePath, format, extra = {}) {
  return {
    backend,
    sessionId,
    path: filePath,
    format,
    capabilities: capsForFile(backend, filePath, format),
    ...extra
  };
}
function opencodeDataDirs(env, home) {
  const dirs = [];
  if (env.OPENCODE_DATA_DIR) dirs.push(expandHomeDir(env.OPENCODE_DATA_DIR, home));
  if (env.XDG_DATA_HOME) dirs.push(path19.join(expandHomeDir(env.XDG_DATA_HOME, home), "opencode"));
  dirs.push(path19.join(home, ".local", "share", "opencode"));
  if (env.LOCALAPPDATA) dirs.push(path19.join(env.LOCALAPPDATA, "opencode"));
  return [...new Set(dirs)];
}
function gooseDataDirs(env, home) {
  const dirs = [];
  if (env.GOOSE_DATA_DIR) dirs.push(expandHomeDir(env.GOOSE_DATA_DIR, home));
  if (env.XDG_DATA_HOME) dirs.push(path19.join(expandHomeDir(env.XDG_DATA_HOME, home), "goose"));
  dirs.push(path19.join(home, ".local", "share", "goose"));
  if (env.APPDATA) dirs.push(path19.join(env.APPDATA, "Block", "goose", "data"));
  dirs.push(path19.join(home, "Library", "Application Support", "Block", "goose", "data"));
  return [...new Set(dirs)];
}
function locateCliTranscript(backend, sessionId, inputOptions) {
  if (!isValidTranscriptSessionId(sessionId) || typeof backend !== "string") return null;
  const options = normalizeLocateOptions(inputOptions);
  const env = options.env ?? process.env;
  const home = resolveHome(options);
  const caps = getBackendTranscriptCapabilities(backend);
  if (!caps.read) return null;
  switch (backend) {
    case "claude": {
      const base = env.CLAUDE_CONFIG_DIR ? expandHomeDir(env.CLAUDE_CONFIG_DIR, home) : path19.join(home, ".claude");
      const projectsRoot = path19.join(base, "projects");
      const candidates = [];
      for (const cwd of cwdValues(options)) {
        for (const encoded of encodedCwdVariants(cwd)) {
          candidates.push(path19.join(projectsRoot, encoded, `${sessionId}.jsonl`));
        }
      }
      for (const candidate of candidates) {
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      for (const dir of listImmediateSubdirs(projectsRoot)) {
        const candidate = path19.join(dir, `${sessionId}.jsonl`);
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      return null;
    }
    case "codex": {
      const base = env.CODEX_HOME ? expandHomeDir(env.CODEX_HOME, home) : path19.join(home, ".codex");
      const sessionsRoot = path19.join(base, "sessions");
      const files = collectFiles(
        sessionsRoot,
        4,
        (file, name) => {
          if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.zst")) return false;
          return name === `${sessionId}.jsonl` || name === `${sessionId}.jsonl.zst` || name.endsWith(`-${sessionId}.jsonl`) || name.endsWith(`-${sessionId}.jsonl.zst`);
        }
      );
      const best = sortNewestFirst(files)[0];
      return best ? makeLocation(backend, sessionId, best, "jsonl", { compressed: isZstdFile(best) }) : null;
    }
    case "pi": {
      const base = env.PI_CODING_AGENT_DIR ? expandHomeDir(env.PI_CODING_AGENT_DIR, home) : path19.join(home, ".pi", "agent");
      const sessionsRoot = path19.join(base, "sessions");
      const matchesName = (name) => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);
      for (const dir of orderedCwdDirs(sessionsRoot, options)) {
        const matches = safeReaddir(dir).filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && matchesName(entry.name)).map((entry) => path19.join(dir, entry.name)).filter(isExistingFile);
        const best = sortNewestFirst(matches)[0];
        if (best) return makeLocation(backend, sessionId, best, "jsonl");
      }
      return null;
    }
    case "dsh": {
      const base = env.DSH_HOME ? expandHomeDir(env.DSH_HOME, home) : path19.join(home, ".dsh");
      const bareSid = sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
      if (!isValidTranscriptSessionId(bareSid)) return null;
      const sessionsRoot = path19.join(base, "sessions");
      const groupDirs = [sessionsRoot, ...orderedCwdDirs(sessionsRoot, options)];
      const candidates = [];
      const considerFile = (file) => {
        const name = path19.basename(file);
        if (!/\.jsonl(?:\.zstd|\.zst)?$/.test(name)) return;
        if (!isExistingFile(file)) return;
        const versionMatch = /^session\.v(\d+)\.jsonl/.exec(name);
        candidates.push({
          file,
          version: versionMatch ? Number(versionMatch[1]) : 0,
          mtime: safeStat(file)?.mtimeMs ?? 0
        });
      };
      for (const groupDir of groupDirs) {
        if (!isExistingDir(groupDir)) continue;
        const folders = [
          path19.join(groupDir, `session-${bareSid}`),
          path19.join(groupDir, bareSid),
          path19.join(groupDir, sessionId)
        ];
        for (const folder of [...new Set(folders)]) {
          if (!isExistingDir(folder)) continue;
          for (const entry of safeReaddir(folder)) {
            considerFile(path19.join(folder, entry.name));
          }
        }
        for (const entry of safeReaddir(groupDir)) {
          if (entry.name.includes(bareSid)) considerFile(path19.join(groupDir, entry.name));
        }
      }
      candidates.sort((a, b) => b.version - a.version || b.mtime - a.mtime || b.file.localeCompare(a.file));
      const best = candidates[0]?.file;
      return best ? makeLocation(backend, sessionId, best, "jsonl", { compressed: isZstdFile(best) }) : null;
    }
    case "copilot": {
      const base = env.COPILOT_HOME ? expandHomeDir(env.COPILOT_HOME, home) : path19.join(home, ".copilot");
      const primary = path19.join(base, "session-state", sessionId, "events.jsonl");
      if (isExistingFile(primary)) return makeLocation(backend, sessionId, primary, "jsonl");
      const fallback = path19.join(base, "chats", `${sessionId}.jsonl`);
      if (isExistingFile(fallback)) return makeLocation(backend, sessionId, fallback, "jsonl");
      return null;
    }
    case "gemini":
    case "qwen": {
      const base = backend === "gemini" ? env.GEMINI_CLI_HOME ? expandHomeDir(env.GEMINI_CLI_HOME, home) : path19.join(home, ".gemini") : env.QWEN_HOME ? expandHomeDir(env.QWEN_HOME, home) : path19.join(home, ".qwen");
      const matches = [];
      for (const root of [path19.join(base, "tmp"), path19.join(base, "projects")]) {
        for (const file of collectFiles(
          root,
          4,
          (filePath, name) => {
            if (!name.includes(sessionId)) return false;
            if (!name.endsWith(".jsonl") && !name.endsWith(".json")) return false;
            if (backend === "qwen" && root.endsWith("projects") && !(name.startsWith(`${sessionId}.`) || name.includes(sessionId))) return false;
            return path19.basename(path19.dirname(filePath)) === "chats" || root.endsWith("projects");
          }
        )) {
          matches.push(file);
        }
      }
      const best = sortNewestFirst(matches)[0];
      if (!best) return null;
      return makeLocation(backend, sessionId, best, best.endsWith(".json") ? "json" : "jsonl");
    }
    case "kimi": {
      const bases = [];
      for (const value of [env.KIMI_CODE_HOME, env.KIMI_HOME]) {
        if (value) bases.push(expandHomeDir(value, home));
      }
      bases.push(path19.join(home, ".kimi-code"), path19.join(home, ".kimi"));
      const suffixes = [
        path19.join("agents", "main", "wire.jsonl"),
        "wire.jsonl",
        "context.jsonl"
      ];
      for (const base of [...new Set(bases)]) {
        const sessionsRoot = path19.join(base, "sessions");
        const sessionDirs = [];
        for (const groupDir of listImmediateSubdirs(sessionsRoot)) {
          sessionDirs.push(path19.join(groupDir, sessionId));
        }
        sessionDirs.push(path19.join(sessionsRoot, sessionId));
        for (const sessionDir of sessionDirs) {
          for (const suffix of suffixes) {
            const candidate = path19.join(sessionDir, suffix);
            if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
          }
        }
      }
      return null;
    }
    case "droid": {
      const base = env.FACTORY_HOME ? expandHomeDir(env.FACTORY_HOME, home) : path19.join(home, ".factory");
      const candidates = [path19.join(base, "sessions", `${sessionId}.jsonl`)];
      for (const root of [path19.join(base, "sessions"), path19.join(base, "projects")]) {
        for (const dir of listImmediateSubdirs(root)) {
          candidates.push(path19.join(dir, `${sessionId}.jsonl`));
        }
      }
      for (const candidate of candidates) {
        if (isExistingFile(candidate)) return makeLocation(backend, sessionId, candidate, "jsonl");
      }
      return null;
    }
    case "cursor": {
      const base = env.CURSOR_HOME ? expandHomeDir(env.CURSOR_HOME, home) : path19.join(home, ".cursor");
      for (const projectDir of listImmediateSubdirs(path19.join(base, "projects"))) {
        const transcriptsDir = path19.join(projectDir, "agent-transcripts");
        const flat = path19.join(transcriptsDir, `${sessionId}.jsonl`);
        if (isExistingFile(flat)) return makeLocation(backend, sessionId, flat, "jsonl");
        const nestedDir = path19.join(transcriptsDir, sessionId);
        if (isExistingDir(nestedDir)) {
          const nested = safeReaddir(nestedDir).filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "subagents").map((entry) => path19.join(nestedDir, entry.name)).filter((file) => !file.split(path19.sep).includes("subagents"));
          const best = sortNewestFirst(nested)[0];
          if (best) return makeLocation(backend, sessionId, best, "jsonl");
        }
      }
      return null;
    }
    case "opencode": {
      for (const dataDir of opencodeDataDirs(env, home)) {
        const legacyDir = path19.join(dataDir, "storage", "message", sessionId);
        if (isExistingDir(legacyDir) && safeReaddir(legacyDir).some((entry) => entry.isFile() && entry.name.endsWith(".json"))) {
          return makeLocation(backend, sessionId, legacyDir, "opencode-dir", {
            dataDir,
            capabilities: { read: true, rewind: true, fork: true, delete: true }
          });
        }
        const dbPath = path19.join(dataDir, "opencode.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "opencode")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false, delete: hasSqliteSupport() }
          });
        }
      }
      return null;
    }
    case "goose": {
      for (const dataDir of gooseDataDirs(env, home)) {
        const legacy = path19.join(dataDir, "sessions", `${sessionId}.jsonl`);
        if (isExistingFile(legacy)) {
          return makeLocation(backend, sessionId, legacy, "jsonl", {
            dataDir,
            capabilities: { read: true, rewind: true, fork: true, delete: true }
          });
        }
        const dbPath = path19.join(dataDir, "sessions", "sessions.db");
        if (isExistingFile(dbPath) && sqliteTranscriptDbUsable(dbPath, "goose")) {
          return makeLocation(backend, sessionId, dbPath, "sqlite", {
            dataDir,
            capabilities: { read: true, rewind: false, fork: false, delete: hasSqliteSupport() }
          });
        }
      }
      return null;
    }
    default:
      return null;
  }
}
function atomicWriteData(targetPath, data) {
  if (typeof data === "string") {
    atomicWriteFileSync(targetPath, data);
    return;
  }
  const dir = path19.dirname(targetPath);
  fs17.mkdirSync(dir, { recursive: true, mode: 448 });
  try {
    fs17.chmodSync(dir, 448);
  } catch {
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID2()}.tmp`;
  try {
    fs17.writeFileSync(tmpPath, data, { mode: 384, flag: "wx" });
    try {
      fs17.chmodSync(tmpPath, 384);
    } catch {
    }
    let renamed = false;
    let lastError;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs17.renameSync(tmpPath, targetPath);
        renamed = true;
        break;
      } catch (error) {
        lastError = error;
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (process.platform === "win32" && ["EPERM", "EBUSY", "EACCES"].includes(code)) {
          const until = Date.now() + 15 * (attempt + 1);
          while (Date.now() < until) {
          }
          continue;
        }
        break;
      }
    }
    if (!renamed) throw lastError instanceof Error ? lastError : new Error("Atomic rename failed.");
  } finally {
    try {
      fs17.rmSync(tmpPath, { force: true });
    } catch {
    }
  }
}
function encodeFileContent(filePath, text) {
  if (isZstdFile(filePath)) {
    const compress = zstdApi().zstdCompressSync;
    if (!compress) throw new Error("Node zstd compression is unavailable on this runtime.");
    return compress(Buffer.from(text, "utf8"));
  }
  return text;
}
function decodeFileBuffer(filePath, raw, maxBytes) {
  if (isZstdFile(filePath)) {
    const decompress = zstdApi().zstdDecompressSync;
    if (!decompress) throw new Error("Node zstd decompression is unavailable on this runtime.");
    const decoded = decompress(raw, { maxOutputLength: maxBytes });
    if (decoded.byteLength > maxBytes) throw new Error("Transcript exceeds maximum supported size.");
    return { text: decoded.toString("utf8"), truncated: false };
  }
  const truncated = raw.byteLength > maxBytes;
  let slice = truncated ? raw.subarray(0, maxBytes) : raw;
  if (truncated) {
    const lastNewline = slice.lastIndexOf(10);
    if (lastNewline >= 0) slice = slice.subarray(0, lastNewline);
  }
  return { text: slice.toString("utf8"), truncated };
}
function readBoundedBuffer(filePath, maxBytes) {
  const stat = fs17.statSync(filePath);
  const length = Math.min(stat.size, maxBytes);
  const fd = fs17.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs17.readSync(fd, buffer, offset, length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    fs17.closeSync(fd);
  }
}
var transcriptCache = /* @__PURE__ */ new Map();
function invalidateTranscriptCache(filePath) {
  if (!filePath) {
    transcriptCache.clear();
    return;
  }
  for (const key of transcriptCache.keys()) {
    if (key.startsWith(`${filePath}\0`) || key.startsWith(`${filePath}${path19.sep}`)) {
      transcriptCache.delete(key);
    }
  }
}
function cachePut(key, value) {
  if (transcriptCache.has(key)) transcriptCache.delete(key);
  transcriptCache.set(key, value);
  while (transcriptCache.size > TRANSCRIPT_CACHE_LIMIT) {
    const oldest = transcriptCache.keys().next().value;
    if (!oldest) break;
    transcriptCache.delete(oldest);
  }
}
function asRecord9(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function firstString10(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}
function textFromContent(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map((entry) => {
      if (typeof entry === "string") return entry;
      const rec2 = asRecord9(entry);
      if (!rec2) return "";
      if (typeof rec2.text === "string") return rec2.text;
      if (typeof rec2.content === "string") return rec2.content;
      if (rec2.type === "input_text" || rec2.type === "output_text") return firstString10(rec2.text, rec2.content) ?? "";
      return "";
    }).filter(Boolean).join("\n");
  }
  const rec = asRecord9(value);
  if (rec) return firstString10(rec.text, rec.content, rec.message) ?? "";
  return "";
}
function formatToolValue(value) {
  if (typeof value === "string") return value;
  if (value === void 0) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
function parseTimestamp(record, fallback) {
  const direct = firstString10(record.timestamp, record.ts, record.createdAt, record.created_at, record.time);
  if (direct) {
    const numeric2 = Number(direct);
    if (Number.isFinite(numeric2) && numeric2 > 0) {
      return numeric2 < 1e12 ? numeric2 * 1e3 : numeric2;
    }
    const parsed = Date.parse(direct);
    if (Number.isFinite(parsed)) return parsed;
  }
  const numeric = record.timestamp ?? record.created_at ?? record.ts;
  if (typeof numeric === "number" && Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? numeric * 1e3 : numeric;
  }
  const timeObj = asRecord9(record.time);
  const created = timeObj?.created;
  if (typeof created === "number" && Number.isFinite(created)) return created;
  return fallback;
}
function errorTextFrom(record, message) {
  const err = record.error ?? message?.error;
  const errRec = asRecord9(err);
  return firstString10(
    errRec?.message,
    typeof err === "string" ? err : null,
    record.errorMessage,
    message?.errorMessage,
    typeof record.message === "string" ? record.message : null,
    record.error_text,
    record.text,
    textFromContent(record.content),
    textFromContent(message?.content)
  ) ?? "Error";
}
var EventCollector = class {
  events = [];
  fallbackTs;
  constructor(fallbackTs) {
    this.fallbackTs = fallbackTs;
  }
  push(kind, title, text, rawLine, tsMs) {
    const cleanText = (text || "").trim() ? text : kind === "message" || kind === "thinking" ? "" : title;
    if ((kind === "message" || kind === "thinking") && !cleanText.trim()) return;
    this.events.push({
      seq: this.events.length + 1,
      ts_ms: tsMs && Number.isFinite(tsMs) ? tsMs : this.fallbackTs,
      kind,
      title: title || kind,
      text: cleanText,
      raw_line: rawLine
    });
  }
};
var CLAUDE_NOISE_TYPES = /* @__PURE__ */ new Set([
  "api-request",
  "api-request-blob",
  "api-request-route",
  "api-request-shape",
  "atis-latch",
  "queue-operation",
  "last-prompt",
  "cost-state",
  "attachment",
  "tools-used"
]);
function parseClaudeRecord(obj, rawLine, ts, out) {
  const type = typeof obj.type === "string" ? obj.type : "";
  if (CLAUDE_NOISE_TYPES.has(type)) return;
  const message = asRecord9(obj.message);
  if (type === "assistant" && (obj.isApiErrorMessage === true || message?.isApiErrorMessage === true)) {
    out.push("error", "Claude API error", errorTextFrom(obj, message), rawLine, ts);
    return;
  }
  if (type === "user") {
    const content = message?.content ?? obj.content;
    if (typeof content === "string") {
      if (content.trim()) out.push("status", "User prompt", content, rawLine, ts);
      return;
    }
    const blocks = asArray(content);
    const promptParts = [];
    for (const block of blocks) {
      if (typeof block === "string") {
        promptParts.push(block);
        continue;
      }
      const b = asRecord9(block);
      if (!b) continue;
      const bType = typeof b.type === "string" ? b.type : "";
      if (bType === "tool_result") {
        const isError = b.is_error === true || b.isError === true;
        out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(b.content) || formatToolValue(b.content ?? b.text), rawLine, ts);
      } else if (bType === "text" || !bType) {
        const t = firstString10(b.text, typeof block === "string" ? block : null);
        if (t) promptParts.push(t);
      }
    }
    const promptText = promptParts.join("\n");
    if (promptText.trim()) out.push("status", "User prompt", promptText, rawLine, ts);
    return;
  }
  if (type === "assistant") {
    const content = message?.content ?? obj.content;
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      if (typeof block === "string") {
        out.push("message", "Assistant message", block, rawLine, ts);
        continue;
      }
      const b = asRecord9(block);
      if (!b) continue;
      switch (b.type) {
        case "thinking":
          out.push("thinking", "Thinking", firstString10(b.thinking, b.text) ?? "", rawLine, ts);
          break;
        case "tool_use":
          out.push("tool_call", `Tool call: ${firstString10(b.name) ?? "tool"}`, formatToolValue(b.input ?? b.arguments ?? {}), rawLine, ts);
          break;
        case "text":
          out.push("message", "Assistant message", firstString10(b.text) ?? "", rawLine, ts);
          break;
        default:
          break;
      }
    }
  }
}
function parseCodexRecord(obj, rawLine, ts, out, state) {
  const type = obj.type;
  const payload = asRecord9(obj.payload);
  if (type === "response_item" && payload) {
    const pType = payload.type;
    if (pType === "message") {
      const role = payload.role;
      const text = textFromContent(payload.content);
      if (role === "user") {
        state.turnHasAssistantMessage = false;
        if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
      } else if (role === "assistant") {
        if (text.trim()) {
          state.turnHasAssistantMessage = true;
          out.push("message", "Assistant message", text, rawLine, ts);
        }
      }
    } else if (pType === "reasoning") {
      const summary = asArray(payload.summary).map((s) => textFromContent(s)).filter(Boolean).join("\n");
      const content = summary || textFromContent(payload.content);
      out.push("thinking", "Thinking", content, rawLine, ts);
    } else if (pType === "function_call" || pType === "custom_tool_call") {
      const name = firstString10(payload.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(payload.arguments ?? payload.input ?? ""), rawLine, ts);
    } else if (pType === "function_call_output" || pType === "custom_tool_call_output") {
      out.push("tool_result", "Tool result", textFromContent(payload.output) || formatToolValue(payload.output ?? ""), rawLine, ts);
    }
    return;
  }
  if (type === "event_msg" && payload) {
    if (payload.type === "task_complete") {
      const message = firstString10(payload.last_agent_message);
      if (message && !state.turnHasAssistantMessage) {
        out.push("message", "Assistant message", message, rawLine, ts);
      }
      state.turnHasAssistantMessage = false;
    } else if (payload.type === "error" || payload.type === "turn_aborted") {
      out.push("error", "Codex error", errorTextFrom(payload), rawLine, ts);
    }
  }
}
function parsePiRecord(obj, rawLine, ts, out) {
  if (obj.type !== "message") return;
  const message = asRecord9(obj.message);
  if (!message) return;
  const role = message.role;
  const content = message.content;
  if (role === "user") {
    const text = textFromContent(content);
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return;
  }
  if (role === "assistant") {
    const hasError = message.stopReason === "error" || Boolean(message.errorMessage) || Boolean(message.error);
    if (hasError && (!Array.isArray(content) || content.length === 0)) {
      out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
      return;
    }
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      if (hasError) out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      const b = asRecord9(block);
      if (!b) {
        if (typeof block === "string") out.push("message", "Assistant message", block, rawLine, ts);
        continue;
      }
      if (b.type === "thinking") {
        out.push("thinking", "Thinking", firstString10(b.thinking, b.text) ?? "", rawLine, ts);
      } else if (b.type === "toolCall" || b.type === "tool_call") {
        out.push("tool_call", `Tool call: ${firstString10(b.name, b.toolName) ?? "tool"}`, formatToolValue(b.arguments ?? b.args ?? b.input ?? {}), rawLine, ts);
      } else if (b.type === "text") {
        out.push("message", "Assistant message", firstString10(b.text) ?? "", rawLine, ts);
      }
    }
    if (hasError) out.push("error", "Pi error", errorTextFrom(message, message) || "Pi error", rawLine, ts);
    return;
  }
  if (role === "toolResult" || role === "tool_result") {
    const toolName = firstString10(message.toolName, message.tool_name, message.name) ?? "tool";
    const isError = message.isError === true || message.is_error === true;
    out.push("tool_result", isError ? `Tool error: ${toolName}` : `Tool result: ${toolName}`, textFromContent(content) || formatToolValue(content), rawLine, ts);
  }
}
function dshContentSource(obj) {
  const msg = asRecord9(obj.message);
  const data = asRecord9(obj.data);
  const dataMsg = asRecord9(data?.message);
  return obj.content ?? msg?.content ?? dataMsg?.content ?? data?.content ?? obj.payload;
}
function parseDshRecord(obj, rawLine, ts, out) {
  const type = typeof obj.type === "string" ? obj.type : "";
  if (type === "user/message" || type === "user_message") {
    const text = textFromContent(dshContentSource(obj)) || firstString10(obj.text) || "";
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return;
  }
  if (type === "assistant/message" || type === "assistant_message") {
    const content = dshContentSource(obj);
    if (typeof content === "string") {
      out.push("message", "Assistant message", content, rawLine, ts);
      return;
    }
    for (const block of asArray(content)) {
      const b = asRecord9(block);
      if (!b) continue;
      if (b.type === "reasoning" || b.type === "thinking") {
        out.push("thinking", "Thinking", firstString10(b.text, b.reasoning, b.thinking) ?? "", rawLine, ts);
      } else if (b.type === "tool_use" || b.type === "tool_call") {
        out.push("tool_call", `Tool call: ${firstString10(b.name, b.toolName) ?? "tool"}`, formatToolValue(b.input ?? b.args ?? b.arguments ?? {}), rawLine, ts);
      } else if (b.type === "text") {
        out.push("message", "Assistant message", firstString10(b.text) ?? "", rawLine, ts);
      }
    }
    return;
  }
  if (type === "tool/result" || type === "tool_result") {
    out.push("tool_result", "Tool result", textFromContent(dshContentSource(obj)) || firstString10(obj.text) || formatToolValue(obj.result ?? obj.data ?? ""), rawLine, ts);
    return;
  }
  if (type === "error" || type === "turn/error" || type === "step/error") {
    out.push("error", "DSH error", errorTextFrom(obj), rawLine, ts);
  }
}
function parseCopilotRecord(obj, rawLine, ts, out) {
  const type = typeof obj.type === "string" ? obj.type : "";
  const data = asRecord9(obj.data) ?? obj;
  if (type === "user.message") {
    const text = textFromContent(data.content) || firstString10(data.text, data.message) || "";
    if (text.trim()) out.push("status", "User prompt", text, rawLine, ts);
    return true;
  }
  if (type === "assistant.message") {
    const text = textFromContent(data.content) || firstString10(data.text, data.message) || "";
    if (text.trim()) out.push("message", "Assistant message", text, rawLine, ts);
    for (const req of asArray(data.toolRequests)) {
      const r = asRecord9(req);
      if (!r) continue;
      out.push("tool_call", `Tool call: ${firstString10(r.name, r.toolName) ?? "tool"}`, formatToolValue(r.arguments ?? r.args ?? r.input ?? {}), rawLine, ts);
    }
    return true;
  }
  if (type === "assistant.reasoning") {
    out.push("thinking", "Thinking", textFromContent(data.content) || firstString10(data.text, data.reasoning) || "", rawLine, ts);
    return true;
  }
  if (type === "tool.execution_start") {
    const name = firstString10(data.toolName, data.tool, data.name) ?? "tool";
    out.push("tool_call", `Tool call: ${name}`, formatToolValue(data.arguments ?? data.args ?? data.input ?? data.parameters ?? {}), rawLine, ts);
    return true;
  }
  if (type === "tool.execution_complete") {
    const isError = data.success === false || data.isError === true || Boolean(data.error);
    out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(data.result ?? data.output) || firstString10(data.message, data.text) || formatToolValue(data.result ?? data.output ?? ""), rawLine, ts);
    return true;
  }
  if (type === "session.error" || type === "assistant.error") {
    out.push("error", "Copilot error", errorTextFrom(data), rawLine, ts);
    return true;
  }
  return false;
}
function pushGenericContentBlocks(blocks, rawLine, ts, out) {
  for (const block of blocks) {
    if (typeof block === "string") {
      out.push("message", "Assistant message", block, rawLine, ts);
      continue;
    }
    const b = asRecord9(block);
    if (!b) continue;
    const type = typeof b.type === "string" ? b.type : "";
    const fnCall = asRecord9(b.functionCall);
    const fnResp = asRecord9(b.functionResponse);
    if (fnCall) {
      const name = firstString10(fnCall.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(fnCall.args ?? fnCall.arguments ?? {}), rawLine, ts);
    } else if (fnResp) {
      out.push("tool_result", "Tool result", textFromContent(fnResp.response ?? fnResp.content) || formatToolValue(fnResp.response ?? fnResp), rawLine, ts);
    } else if (b.thought === true) {
      out.push("thinking", "Thinking", firstString10(b.text, b.thoughtText) ?? "", rawLine, ts);
    } else if (type === "text" || type === "input_text" || type === "output_text" || !type && typeof b.text === "string") {
      out.push("message", "Assistant message", firstString10(b.text, b.content) ?? "", rawLine, ts);
    } else if (type === "thinking" || type === "thought" || type === "reasoning") {
      out.push("thinking", "Thinking", firstString10(b.thinking, b.thought, b.text, b.summary) ?? "", rawLine, ts);
    } else if (type === "tool_use" || type === "tool_call" || type === "functionCall" || type === "toolRequest") {
      const fn = asRecord9(b.function);
      const name = firstString10(b.name, b.toolName, fn?.name) ?? "tool";
      out.push("tool_call", `Tool call: ${name}`, formatToolValue(b.input ?? b.args ?? b.arguments ?? fn?.arguments ?? {}), rawLine, ts);
    } else if (type === "tool_result" || type === "functionResponse" || type === "toolResponse") {
      const isError = b.is_error === true || b.isError === true || Boolean(b.error);
      out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(b.content ?? b.result ?? b.response) || formatToolValue(b.content ?? b.result ?? b.response ?? ""), rawLine, ts);
    }
  }
}
function parseGenericRecord(obj, rawLine, ts, out) {
  const recordError = obj.isApiErrorMessage === true || obj.type === "error" || obj.error !== void 0 && obj.error !== null && obj.error !== false;
  if (recordError) {
    out.push("error", "CLI error", errorTextFrom(obj), rawLine, ts);
    return;
  }
  let body = obj;
  const nestedMessage = asRecord9(obj.message);
  const data = asRecord9(obj.data);
  const dataMessage = asRecord9(data?.message);
  if (nestedMessage && (nestedMessage.role || nestedMessage.content !== void 0 || nestedMessage.parts)) {
    body = { ...obj, ...nestedMessage };
  } else if (dataMessage && (dataMessage.role || dataMessage.content !== void 0)) {
    body = { ...obj, ...dataMessage };
  } else if (data && (data.role || data.content !== void 0) && typeof obj.type === "string" && obj.type.startsWith("context.")) {
    body = { ...obj, ...data };
  }
  let role = firstString10(body.role, body.author && asRecord9(body.author)?.name) ?? "";
  const typeStr = typeof obj.type === "string" ? obj.type : "";
  if (!role) {
    if (typeStr === "gemini" || typeStr === "model" || typeStr === "assistant" || typeStr === "assistant/message") role = "assistant";
    else if (typeStr === "user" || typeStr === "user/message") role = "user";
    else if (typeStr === "tool" || typeStr === "tool_result") role = "tool";
  }
  if (role === "model" || role === "gemini") role = "assistant";
  if (role === "system" || role === "developer") return;
  const stopReason = firstString10(body.stopReason, body.stop_reason, body.finishReason);
  if (stopReason === "error" || body.isApiErrorMessage === true || body.errorMessage) {
    out.push("error", "CLI error", errorTextFrom(body), rawLine, ts);
  }
  const contentRecord = asRecord9(body.content);
  const content = contentRecord && Array.isArray(contentRecord.parts) ? contentRecord.parts : body.content ?? body.parts ?? body.text;
  const blocks = Array.isArray(content) ? content : null;
  const toolCalls = [...asArray(body.tool_calls), ...asArray(body.toolCalls)];
  const thoughts = [...asArray(body.thoughts)];
  if (role === "user") {
    const userTexts = [];
    const toolResults = [];
    if (typeof content === "string") userTexts.push(content);
    for (const block of blocks ?? []) {
      if (typeof block === "string") {
        userTexts.push(block);
        continue;
      }
      const b = asRecord9(block);
      if (!b) continue;
      if (b.type === "tool_result" || b.type === "functionResponse" || b.type === "toolResponse" || b.functionResponse) {
        toolResults.push(b.functionResponse ? { ...asRecord9(b.functionResponse), content: asRecord9(b.functionResponse)?.response } : b);
      } else if (b.functionCall) {
        const fc = asRecord9(b.functionCall);
        out.push("tool_call", `Tool call: ${firstString10(fc.name) ?? "tool"}`, formatToolValue(fc.args ?? {}), rawLine, ts);
      } else if (b.type !== "thinking" && b.type !== "tool_use") {
        const t = firstString10(b.text, b.content);
        if (t) userTexts.push(t);
      }
    }
    if (!userTexts.length && blocks === null) {
      const fallback = firstString10(body.prompt, body.input);
      if (fallback) userTexts.push(fallback);
    }
    const promptText = userTexts.join("\n");
    if (promptText.trim()) out.push("status", "User prompt", promptText, rawLine, ts);
    for (const tr of toolResults) {
      const isError = tr.is_error === true || tr.isError === true;
      out.push("tool_result", isError ? "Tool error" : "Tool result", textFromContent(tr.content ?? tr.response) || formatToolValue(tr.content ?? tr.response ?? ""), rawLine, ts);
    }
    return;
  }
  if (role === "tool") {
    out.push("tool_result", "Tool result", textFromContent(content) || formatToolValue(content), rawLine, ts);
    return;
  }
  if (role === "assistant") {
    for (const thought of thoughts) {
      const t = asRecord9(thought);
      const text = t ? firstString10(t.description, t.text, t.thought, t.subject) : typeof thought === "string" ? thought : null;
      if (text) out.push("thinking", "Thinking", text, rawLine, ts);
    }
    if (blocks) {
      for (const block of blocks) {
        if (typeof block === "string") out.push("message", "Assistant message", block, rawLine, ts);
        else if (asRecord9(block)?.type === "tool_result" || asRecord9(block)?.type === "toolResponse") pushGenericContentBlocks([block], rawLine, ts, out);
        else {
          const single = asRecord9(block);
          if (single && (single.type === "thinking" || single.type === "thought")) {
            out.push("thinking", "Thinking", firstString10(single.thinking, single.text, single.thought) ?? "", rawLine, ts);
          } else if (single && (single.type === "tool_use" || single.type === "tool_call" || single.type === "functionCall" || single.type === "toolRequest" || single.functionCall)) {
            pushGenericContentBlocks([single], rawLine, ts, out);
          } else if (single && single.thought === true) {
            out.push("thinking", "Thinking", firstString10(single.text) ?? "", rawLine, ts);
          } else {
            const t = typeof block === "string" ? block : firstString10(single?.text, single?.content);
            if (t) out.push("message", "Assistant message", t, rawLine, ts);
          }
        }
      }
    } else {
      const text = textFromContent(content) || firstString10(body.message, body.output) || "";
      if (text.trim()) out.push("message", "Assistant message", text, rawLine, ts);
    }
    for (const tc of toolCalls) {
      const t = asRecord9(tc);
      if (!t) continue;
      pushGenericContentBlocks([{ type: "tool_call", ...t }], rawLine, ts, out);
    }
    if (!blocks && toolCalls.length === 0 && content === void 0 && textFromContent(obj).trim()) {
      out.push("message", "Assistant message", textFromContent(obj), rawLine, ts);
    }
  }
}
function sqliteTranscriptDbUsable(dbPath, backend) {
  const handle = openSqliteReadOnly(dbPath);
  if (!handle) return false;
  try {
    const names = tableNames(handle.db).map((name) => name.toLowerCase());
    return backend === "opencode" ? names.includes("message") || names.includes("messages") : names.includes("messages") || names.includes("message");
  } catch {
    return false;
  } finally {
    handle.close();
  }
}
function openSqliteReadOnly(dbPath) {
  try {
    const mod = requireBuiltin("node:sqlite");
    if (!mod.DatabaseSync) return null;
    const instance = new mod.DatabaseSync(dbPath, { readOnly: true });
    return { db: instance, close: () => {
      try {
        instance.close();
      } catch {
      }
    } };
  } catch {
    return null;
  }
}
function quoteIdent(identifier) {
  return `"${identifier.replace(/"/g, '""')}"`;
}
function tableNames(db) {
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    return rows.map((row) => String(row.name)).filter(Boolean);
  } catch {
    return [];
  }
}
function tableColumns(db, table) {
  try {
    const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all();
    return rows.map((row) => String(row.name)).filter(Boolean);
  } catch {
    return [];
  }
}
function findColumn(columns, candidates) {
  for (const candidate of candidates) {
    const found = columns.find((col) => col.toLowerCase() === candidate.toLowerCase());
    if (found) return found;
  }
  return null;
}
function querySafe(db, sql, params) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}
function rowPayload(row) {
  for (const key of ["data", "json", "content_json", "contentJson", "payload"]) {
    if (typeof row[key] === "string") {
      try {
        const parsed = JSON.parse(row[key]);
        const rec = asRecord9(parsed);
        if (rec) return { ...row, ...rec };
      } catch {
      }
    }
  }
  return row;
}
function readSqliteEvents(location, out) {
  const handle = openSqliteReadOnly(location.path);
  if (!handle) return 0;
  try {
    const names = tableNames(handle.db);
    const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
    if (location.backend === "opencode") {
      const messageTable = lower.get("message") ?? lower.get("messages");
      if (!messageTable) return 0;
      const cols = tableColumns(handle.db, messageTable);
      const sidCol = findColumn(cols, ["session_id", "sessionID", "sessionId"]);
      const idCol = findColumn(cols, ["id", "message_id", "messageID"]);
      const orderCol = findColumn(cols, ["time_created", "created_at", "timestamp", "time"]);
      const where = sidCol ? ` WHERE ${quoteIdent(sidCol)} = ?` : "";
      const order = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ASC` : " ORDER BY rowid ASC";
      const rows = querySafe(handle.db, `SELECT * FROM ${quoteIdent(messageTable)}${where}${order}`, sidCol ? [location.sessionId] : []);
      const partTable = lower.get("part") ?? lower.get("parts");
      const partCols = partTable ? tableColumns(handle.db, partTable) : [];
      const partMessageCol = findColumn(partCols, ["message_id", "messageID"]);
      const partOrderCol = findColumn(partCols, ["time_created", "created_at", "rowid"]);
      let count = 0;
      for (const rawRow of rows) {
        count += 1;
        const row = rowPayload(rawRow);
        const id = idCol ? rawRow[idCol] : void 0;
        let parts = [];
        if (partTable && partMessageCol && id !== void 0 && id !== null) {
          const pOrder = partOrderCol ? ` ORDER BY ${quoteIdent(partOrderCol)} ASC` : " ORDER BY rowid ASC";
          parts = querySafe(handle.db, `SELECT * FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partMessageCol)} = ?${pOrder}`, [id]).map(rowPayload);
        }
        const mapped = { ...row };
        if (parts.length > 0) {
          mapped.content = parts.map((part) => {
            const pType = typeof part.type === "string" ? part.type : "text";
            if (pType === "reasoning") return { type: "thinking", thinking: firstString10(part.text) ?? "" };
            if (pType === "tool") {
              const state = asRecord9(part.state);
              return { type: "tool_call", name: part.tool ?? part.name, input: state?.input ?? part.input ?? part.args };
            }
            return { type: "text", text: firstString10(part.text) ?? "" };
          });
        }
        parseGenericRecord(mapped, count, parseTimestamp(mapped, 0), out);
      }
      return count;
    }
    if (location.backend === "goose") {
      const messageTable = lower.get("messages") ?? lower.get("message");
      if (!messageTable) return 0;
      const cols = tableColumns(handle.db, messageTable);
      const sidCol = findColumn(cols, ["session_id", "sessionId"]);
      const orderCol = findColumn(cols, ["timestamp", "created_at", "time_created", "rowid"]);
      const where = sidCol ? ` WHERE ${quoteIdent(sidCol)} = ?` : "";
      const order = orderCol ? ` ORDER BY ${quoteIdent(orderCol)} ASC` : " ORDER BY rowid ASC";
      const rows = querySafe(handle.db, `SELECT * FROM ${quoteIdent(messageTable)}${where}${order}`, sidCol ? [location.sessionId] : []);
      let count = 0;
      for (const rawRow of rows) {
        count += 1;
        const row = rowPayload(rawRow);
        if (typeof row.content === "string") {
          try {
            const parsed = JSON.parse(row.content);
            row.content = parsed;
          } catch {
          }
        }
        parseGenericRecord(row, count, parseTimestamp(row, 0), out);
      }
      return count;
    }
    return 0;
  } catch {
    return 0;
  } finally {
    handle.close();
  }
}
function parseMonolithicJson(backend, rootValue, fallbackTs) {
  const rootRecord = asRecord9(rootValue);
  const list = Array.isArray(rootValue) ? rootValue : rootRecord ? asArray(rootRecord.messages ?? rootRecord.history ?? rootRecord.conversation) : [];
  const out = new EventCollector(fallbackTs);
  let index = 0;
  for (const entry of list) {
    const obj = asRecord9(entry);
    if (!obj) continue;
    index += 1;
    const ts = parseTimestamp(obj, fallbackTs);
    dispatchRecord(backend, obj, index, ts, out, { turnHasAssistantMessage: false });
  }
  return { events: out.events, rawLineCount: index, legacyRoot: rootRecord ?? { messages: [] }, legacyMessages: list.map((m) => asRecord9(m) ?? {}) };
}
function dispatchRecord(backend, obj, rawLine, ts, out, codexState) {
  switch (backend) {
    case "claude":
      parseClaudeRecord(obj, rawLine, ts, out);
      return;
    case "codex":
      parseCodexRecord(obj, rawLine, ts, out, codexState);
      return;
    case "pi":
      parsePiRecord(obj, rawLine, ts, out);
      return;
    case "dsh":
      parseDshRecord(obj, rawLine, ts, out);
      return;
    case "copilot":
      if (parseCopilotRecord(obj, rawLine, ts, out)) return;
      parseGenericRecord(obj, rawLine, ts, out);
      return;
    default:
      parseGenericRecord(obj, rawLine, ts, out);
      return;
  }
}
function readOpenCodeDir(location, out) {
  const entries = safeReaddir(location.path).filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map((entry) => path19.join(location.path, entry.name)).filter(isExistingFile);
  const loaded = entries.map((file) => {
    try {
      const parsed = asRecord9(JSON.parse(fs17.readFileSync(file, "utf8")));
      return parsed ? { file, obj: rowPayload(parsed), mtime: safeStat(file)?.mtimeMs ?? 0 } : null;
    } catch {
      return null;
    }
  }).filter((item) => item !== null);
  loaded.sort((a, b) => {
    const at = asRecord9(a.obj.time)?.created;
    const bt = asRecord9(b.obj.time)?.created;
    if (typeof at === "number" && typeof bt === "number" && at !== bt) return at - bt;
    return a.mtime - b.mtime || a.file.localeCompare(b.file);
  });
  const dataDir = location.dataDir;
  loaded.forEach(({ obj }, index) => {
    const id = firstString10(obj.id, obj.messageID);
    if (dataDir && id) {
      const partDir = path19.join(dataDir, "storage", "part", id);
      const parts = safeReaddir(partDir).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => path19.join(partDir, e.name)).sort();
      const partObjs = [];
      for (const partFile of parts) {
        try {
          const parsed = asRecord9(JSON.parse(fs17.readFileSync(partFile, "utf8")));
          if (parsed) partObjs.push(rowPayload(parsed));
        } catch {
        }
      }
      if (partObjs.length > 0) {
        obj.content = partObjs.map((part) => {
          const pType = part.type;
          if (pType === "reasoning") return { type: "thinking", thinking: part.text };
          if (pType === "tool") return { type: "tool_call", name: part.tool, input: asRecord9(part.state)?.input ?? part.input };
          return { type: "text", text: firstString10(part.text) ?? "" };
        });
      }
    }
    parseGenericRecord(obj, index + 1, parseTimestamp(obj, safeStat(location.path)?.mtimeMs ?? Date.now()), out);
  });
  return { count: loaded.length, messages: loaded.map((item) => item.obj), files: loaded.map((item) => item.file) };
}
function parseLocationPayload(location, maxBytes) {
  if (location.format === "sqlite") {
    const stat2 = fs17.statSync(location.path);
    const out2 = new EventCollector(stat2.mtimeMs);
    const count = readSqliteEvents(location, out2);
    return {
      parsed: { events: out2.events, rawLineCount: count },
      version: `${stat2.mtimeMs}:${stat2.size}`,
      truncated: false,
      signature: `${location.path}\0${stat2.mtimeMs}\0${stat2.size}\0${location.sessionId}`
    };
  }
  if (location.format === "opencode-dir") {
    const out2 = new EventCollector(safeStat(location.path)?.mtimeMs ?? Date.now());
    const { count, messages } = readOpenCodeDir(location, out2);
    const files = safeReaddir(location.path).filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => {
      const s = safeStat(path19.join(location.path, e.name));
      return `${e.name}:${s?.mtimeMs ?? 0}:${s?.size ?? 0}`;
    }).sort().join("|");
    const stat2 = safeStat(location.path);
    return {
      parsed: { events: out2.events, rawLineCount: count, legacyMessages: messages },
      version: `${stat2?.mtimeMs ?? 0}:${count}:${files.length}`,
      truncated: false,
      signature: `${location.path}\0${stat2?.mtimeMs ?? 0}\0${files}`
    };
  }
  if (isPlainJsonlLocation(location)) {
    return parsePlainJsonlStream(location, maxBytes);
  }
  const stat = fs17.statSync(location.path);
  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text, truncated } = decodeFileBuffer(location.path, raw, maxBytes);
  const version = `${stat.mtimeMs}:${stat.size}`;
  const signature = `${location.path}\0${stat.mtimeMs}\0${stat.size}`;
  if (location.format === "json") {
    const root = JSON.parse(text);
    const parsed = parseMonolithicJson(location.backend, root, stat.mtimeMs);
    return { parsed, version, truncated, signature };
  }
  const lines = splitPhysicalLines(text);
  const out = new EventCollector(stat.mtimeMs);
  const codexState = { turnHasAssistantMessage: false };
  const objects = [];
  let parsedCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLineText = lines[i].replace(/\r$/, "");
    if (!rawLineText.trim()) continue;
    let obj = null;
    try {
      obj = asRecord9(JSON.parse(rawLineText));
    } catch {
      obj = null;
    }
    if (!obj) continue;
    if (i === 0 && Array.isArray(obj.messages) && lines.filter((l) => l.trim()).length === 1) {
      const parsed = parseMonolithicJson(location.backend, obj, stat.mtimeMs);
      return { parsed, version, truncated, signature };
    }
    objects.push(obj);
    parsedCount += 1;
    dispatchRecord(location.backend, obj, i + 1, parseTimestamp(obj, stat.mtimeMs), out, codexState);
  }
  void parsedCount;
  return {
    parsed: { events: out.events, rawLineCount: lines.length },
    version,
    truncated,
    signature
  };
}
function splitPhysicalLines(text) {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
var JSONL_STREAM_CHUNK_BYTES = 64 * 1024;
function forEachJsonlLineSync(filePath, onLine, maxBytes = Number.POSITIVE_INFINITY) {
  const fd = fs17.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(JSONL_STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder3("utf8");
    const byteLimit = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : Number.POSITIVE_INFINITY;
    let lineNumber = 0;
    let pending = "";
    let fileOffset = 0;
    let reachedEof = false;
    while (fileOffset < byteLimit) {
      const readLength = Math.min(buffer.length, byteLimit - fileOffset);
      const bytesRead = fs17.readSync(fd, buffer, 0, readLength, fileOffset);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      fileOffset += bytesRead;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      let newlineIndex = pending.indexOf("\n", start);
      while (newlineIndex !== -1) {
        lineNumber += 1;
        const rawLine = pending.slice(start, newlineIndex);
        onLine(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine, lineNumber);
        start = newlineIndex + 1;
        newlineIndex = pending.indexOf("\n", start);
      }
      pending = pending.slice(start);
    }
    if (reachedEof) {
      const tail = pending + decoder.end();
      if (tail.length > 0) {
        lineNumber += 1;
        onLine(tail.endsWith("\r") ? tail.slice(0, -1) : tail, lineNumber);
      }
    }
    return lineNumber;
  } finally {
    fs17.closeSync(fd);
  }
}
function isPlainJsonlLocation(location) {
  return location.format === "jsonl" && !location.compressed && !isZstdFile(location.path);
}
function parsePlainJsonlStream(location, maxBytes) {
  const stat = fs17.statSync(location.path);
  const version = `${stat.mtimeMs}:${stat.size}`;
  const signature = `${location.path}\0${stat.mtimeMs}\0${stat.size}`;
  const out = new EventCollector(stat.mtimeMs);
  const codexState = { turnHasAssistantMessage: false };
  let nonBlankCount = 0;
  let firstLineObj = null;
  const rawLineCount = forEachJsonlLineSync(location.path, (rawLineText, lineNumber) => {
    if (!rawLineText.trim()) return;
    nonBlankCount += 1;
    let obj = null;
    try {
      obj = asRecord9(JSON.parse(rawLineText));
    } catch {
      obj = null;
    }
    if (!obj) return;
    if (lineNumber === 1) firstLineObj = obj;
    dispatchRecord(location.backend, obj, lineNumber, parseTimestamp(obj, stat.mtimeMs), out, codexState);
  }, maxBytes);
  if (firstLineObj && Array.isArray(firstLineObj.messages) && nonBlankCount === 1) {
    return {
      parsed: parseMonolithicJson(location.backend, firstLineObj, stat.mtimeMs),
      version,
      truncated: stat.size > maxBytes,
      signature
    };
  }
  return {
    parsed: { events: out.events, rawLineCount },
    version,
    truncated: stat.size > maxBytes,
    signature
  };
}
function computeReadSummary(events, rawLineCount) {
  let finalOutput = null;
  for (const event of events) {
    if (event.kind === "message" && event.text.trim()) finalOutput = event.text;
  }
  let firstErrorIndex = events.length;
  while (firstErrorIndex > 0 && events[firstErrorIndex - 1].kind === "error") {
    firstErrorIndex -= 1;
  }
  const hasTrailingError = firstErrorIndex < events.length && events.length > 0;
  const firstTrailingErrorLine = hasTrailingError ? events[firstErrorIndex].raw_line ?? events[firstErrorIndex].seq : null;
  const lastError = hasTrailingError ? events[events.length - 1].text || events[events.length - 1].title : null;
  const rewindPoints = [];
  for (const event of events) {
    if (event.kind === "status" && event.title === "User prompt") {
      rewindPoints.push({
        seq: event.seq,
        raw_line: event.raw_line ?? event.seq,
        ts_ms: event.ts_ms,
        kind: "user",
        label: event.text.replace(/\s+/g, " ").trim().slice(0, 100) || "User prompt"
      });
    }
  }
  if (hasTrailingError && firstErrorIndex > 0) {
    const clean = events[firstErrorIndex - 1];
    const rawLine = clean.raw_line ?? clean.seq;
    if (!rewindPoints.some((point) => point.raw_line === rawLine)) {
      rewindPoints.push({
        seq: clean.seq,
        raw_line: rawLine,
        ts_ms: clean.ts_ms,
        kind: "clean",
        label: `Before error: ${clean.title}`.slice(0, 120)
      });
    }
  }
  const lastEvent = events[events.length - 1];
  const lastActivity = lastEvent ? `${lastEvent.title}${lastEvent.text.trim() ? `: ${lastEvent.text.replace(/\s+/g, " ").trim().slice(0, 140)}` : ""}` : "";
  void rawLineCount;
  return {
    events,
    final_output: finalOutput,
    last_error: lastError,
    has_trailing_error: hasTrailingError,
    first_trailing_error_line: firstTrailingErrorLine,
    last_activity: lastActivity,
    rewind_points: rewindPoints
  };
}
function transcriptInfoFromRead(read) {
  return {
    source: "cli",
    path: read.path,
    version: read.version,
    capabilities: { ...read.capabilities },
    raw_line_count: read.raw_line_count,
    has_trailing_error: read.has_trailing_error,
    first_trailing_error_line: read.first_trailing_error_line,
    rewind_points: read.rewind_points.map((point) => ({ ...point }))
  };
}
function looksLikeFilePath(value) {
  return value.includes("/") || value.includes("\\") || /\.(jsonl|json|zst|zstd)$/i.test(value);
}
function isLocationObject(value) {
  return Boolean(
    value && typeof value === "object" && "format" in value && "path" in value && "sessionId" in value
  );
}
function resolveLocationInput(backendOrLocationOrOptions, sessionIdOrOptions, maybeOptions) {
  let backend;
  let sessionId;
  let options;
  if (typeof backendOrLocationOrOptions === "object" && "format" in backendOrLocationOrOptions && "path" in backendOrLocationOrOptions && "sessionId" in backendOrLocationOrOptions) {
    const loc = backendOrLocationOrOptions;
    const extra = (sessionIdOrOptions && typeof sessionIdOrOptions === "object" ? sessionIdOrOptions : maybeOptions) ?? {};
    const locCaps = capsForFile(loc.backend, loc.path, loc.format);
    return { ...loc, capabilities: locCaps };
  }
  if (typeof backendOrLocationOrOptions === "object") {
    options = backendOrLocationOrOptions;
    backend = options.backend ?? "";
    sessionId = options.sessionId ?? options.session_id ?? "";
  } else if (typeof sessionIdOrOptions === "string") {
    backend = backendOrLocationOrOptions;
    sessionId = sessionIdOrOptions;
    options = maybeOptions ?? {};
  } else {
    backend = backendOrLocationOrOptions;
    options = sessionIdOrOptions ?? {};
    sessionId = options.sessionId ?? options.session_id ?? "";
  }
  if (typeof backendOrLocationOrOptions === "string" && looksLikeFilePath(backendOrLocationOrOptions) && typeof sessionIdOrOptions !== "string") {
    options = { ...options, filePath: backendOrLocationOrOptions };
    if (options.backend) backend = options.backend;
  }
  const directPath = options.filePath ?? options.path;
  if (directPath) {
    const format = options.format ?? (directPath.endsWith(".json") && !directPath.endsWith(".jsonl") ? "json" : "jsonl");
    return makeLocation(backend, sessionId || "session", directPath, format);
  }
  assertValidSessionId(sessionId);
  const located = locateCliTranscript(backend, sessionId, options);
  if (!located) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  return located;
}
function readCliTranscript(backendOrLocation, sessionIdOrOptions, maybeOptions) {
  const location = resolveLocationInput(backendOrLocation, sessionIdOrOptions, maybeOptions);
  const opts = (sessionIdOrOptions && typeof sessionIdOrOptions === "object" ? sessionIdOrOptions : maybeOptions) ?? {};
  const defaultMaxBytes = isPlainJsonlLocation(location) ? MAX_STREAMED_JSONL_BYTES : MAX_TRANSCRIPT_BYTES;
  const maxBytes = Math.max(1024, opts.maxBytes ?? defaultMaxBytes);
  const stat = safeStat(location.path);
  const statVersion = stat ? `${stat.mtimeMs}:${stat.size}` : null;
  const fastKey = location.format === "sqlite" ? `${location.path}\0${stat?.mtimeMs ?? 0}\0${stat?.size ?? 0}\0${location.sessionId}` : location.format === "opencode-dir" ? null : `${location.path}\0${stat?.mtimeMs ?? 0}\0${stat?.size ?? 0}`;
  if (fastKey) {
    const cached2 = transcriptCache.get(fastKey);
    if (cached2) {
      transcriptCache.delete(fastKey);
      transcriptCache.set(fastKey, cached2);
      return { ...cached2, events: cached2.events.map((e) => ({ ...e })), rewind_points: cached2.rewind_points.map((p) => ({ ...p })) };
    }
  }
  const probed = parseLocationPayload(location, maxBytes);
  const signature = fastKey ?? probed.signature;
  const cached = transcriptCache.get(signature);
  if (cached) {
    return { ...cached, events: cached.events.map((e) => ({ ...e })), rewind_points: cached.rewind_points.map((p) => ({ ...p })) };
  }
  const summary = computeReadSummary(probed.parsed.events, probed.parsed.rawLineCount);
  const result = {
    backend: location.backend,
    path: location.path,
    version: location.format === "jsonl" || location.format === "json" || location.format === "sqlite" ? statVersion : probed.version,
    capabilities: { ...location.capabilities },
    raw_line_count: probed.parsed.rawLineCount,
    truncated: probed.truncated,
    ...summary
  };
  cachePut(signature, result);
  return { ...result, events: result.events.map((e) => ({ ...e })), rewind_points: result.rewind_points.map((p) => ({ ...p })) };
}
function minHeaderLinesFor(backend, format) {
  void backend;
  void format;
  return 1;
}
function resolveKeepCount(read, rawLinesLength, modeInput, toLine, toSeq, dropTurnsInput) {
  const mode = modeInput ?? (read.has_trailing_error ? "before_error" : "drop_last_turns");
  const minHeader = minHeaderLinesFor(read.backend, "jsonl");
  const count = read.raw_line_count;
  let keep;
  if (mode === "before_error") {
    if (!read.has_trailing_error || read.first_trailing_error_line === null) {
      throw new Error("Transcript has no trailing error to rewind before.");
    }
    keep = read.first_trailing_error_line - 1;
  } else if (mode === "to_line") {
    if (typeof toLine !== "number" || !Number.isInteger(toLine)) throw new Error("'to_line' must be an integer.");
    if (toLine < minHeader || toLine >= count) {
      throw new Error(`'to_line' must be >= ${minHeader} and < ${count}.`);
    }
    keep = toLine;
  } else if (mode === "to_seq") {
    if (typeof toSeq !== "number" || !Number.isInteger(toSeq) || toSeq < 1) throw new Error("'to_seq' must be a positive integer.");
    const target = read.events.find((event) => event.seq === toSeq);
    if (!target || target.raw_line === void 0) throw new Error(`Event seq ${toSeq} was not found in the native transcript.`);
    keep = target.raw_line;
  } else if (mode === "drop_last_turns") {
    const dropTurns = dropTurnsInput ?? 1;
    if (!Number.isInteger(dropTurns) || dropTurns < 1) throw new Error("'drop_turns' must be >= 1.");
    const prompts = read.events.filter((event) => event.kind === "status" && event.title === "User prompt");
    if (prompts.length < dropTurns) throw new Error(`Transcript only has ${prompts.length} user turn(s).`);
    const targetPrompt = prompts[prompts.length - dropTurns];
    keep = (targetPrompt.raw_line ?? targetPrompt.seq) - 1;
  } else {
    throw new Error(`Unsupported rewind mode: ${String(mode)}`);
  }
  if (keep < minHeader) {
    throw new Error(`Refusing rewind that would remove the session header (would keep ${keep} lines).`);
  }
  if (keep > count) keep = count;
  void rawLinesLength;
  return { keep, mode };
}
function createBackup(fileOrDir, backend, sessionId, backupDir) {
  const safeDir = backupDir || path19.join(path19.dirname(fileOrDir), ".transcript-backups");
  fs17.mkdirSync(safeDir, { recursive: true, mode: 448 });
  try {
    fs17.chmodSync(safeDir, 448);
  } catch {
  }
  let stamp = Date.now();
  let backupPath = path19.join(safeDir, `${backend}-${sessionId}-${stamp}.bak`);
  while (fs17.existsSync(backupPath)) {
    stamp += 1;
    backupPath = path19.join(safeDir, `${backend}-${sessionId}-${stamp}.bak`);
  }
  const stat = safeStat(fileOrDir);
  if (stat?.isDirectory()) {
    fs17.cpSync(fileOrDir, backupPath, { recursive: true });
  } else {
    fs17.copyFileSync(fileOrDir, backupPath);
    try {
      fs17.chmodSync(backupPath, 384);
    } catch {
    }
  }
  return backupPath;
}
function rewriteLegacyJsonText(text, keep, sessionId) {
  const rootValue = JSON.parse(text);
  const root = asRecord9(rootValue) ?? { messages: rootValue };
  const messages = asArray(root.messages);
  const sliced = messages.slice(0, keep).map((entry) => {
    const rec = asRecord9(entry);
    if (!rec) return entry;
    const next = { ...rec };
    if (next.sessionId !== void 0) next.sessionId = sessionId;
    return next;
  });
  return `${JSON.stringify({ ...root, sessionId: root.sessionId !== void 0 ? sessionId : root.sessionId, messages: sliced }, null, 2)}
`;
}
function rewindCliSession(backendOrOptions, sessionIdInput, optionsInput = {}) {
  let backend;
  let sessionId;
  let options;
  let location = null;
  if (isLocationObject(backendOrOptions)) {
    location = backendOrOptions;
    options = (sessionIdInput && typeof sessionIdInput === "object" ? sessionIdInput : optionsInput) ?? {};
    backend = options.backend ?? location.backend;
    sessionId = options.session_id ?? options.sessionId ?? location.sessionId;
  } else if (typeof backendOrOptions === "object") {
    options = backendOrOptions;
    backend = options.backend;
    sessionId = options.sessionId ?? options.session_id ?? (typeof sessionIdInput === "string" ? sessionIdInput : "") ?? "";
  } else {
    backend = backendOrOptions;
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = typeof sessionIdInput === "object" && sessionIdInput ? sessionIdInput : optionsInput;
  }
  assertValidSessionId(sessionId);
  const directPath = options.filePath;
  location = location ?? (directPath ? makeLocation(backend, sessionId, directPath, directPath.endsWith(".json") ? "json" : "jsonl") : locateCliTranscript(backend, sessionId, options));
  if (!location) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  if (!location.capabilities.rewind) {
    throw new Error(`Rewind is not supported for ${backend} transcript at '${location.path}'.`);
  }
  if (location.format === "sqlite") {
    throw new Error("SQLite-backed transcripts are read-only and cannot be rewound.");
  }
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_TRANSCRIPT_BYTES);
  const read = readCliTranscript(location, options);
  const toLine = options.to_line ?? options.toLine;
  const toSeq = options.to_seq ?? options.toSeq;
  const dropTurns = options.drop_turns ?? options.dropTurns;
  const backupDir = options.backupDir ?? options.backup_dir;
  if (location.format === "json") {
    const { keep: keep2 } = resolveKeepCount(read, read.raw_line_count, options.mode, toLine, toSeq, dropTurns);
    const originalText = readBoundedBuffer(location.path, maxBytes).toString("utf8");
    const rootValue = JSON.parse(originalText);
    const total = Array.isArray(rootValue) ? rootValue.length : asArray(asRecord9(rootValue)?.messages).length;
    const linesAfter = Math.min(keep2, total);
    if (linesAfter < minHeaderLinesFor(backend, "json")) {
      throw new Error("Refusing rewind that would remove the session header.");
    }
    const backupPath2 = createBackup(location.path, backend, sessionId, backupDir);
    const rewritten = rewriteLegacyJsonText(originalText, linesAfter, sessionId);
    atomicWriteData(location.path, rewritten);
    invalidateTranscriptCache(location.path);
    const afterRead2 = readCliTranscript(location, options);
    return {
      ok: true,
      backend,
      session_id: sessionId,
      path: location.path,
      backup_path: backupPath2,
      lines_before: total,
      lines_after: afterRead2.raw_line_count,
      removed_lines: total - afterRead2.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead2),
      final_output: afterRead2.final_output,
      last_error: afterRead2.last_error,
      has_trailing_error: afterRead2.has_trailing_error,
      last_activity: afterRead2.last_activity
    };
  }
  if (location.format === "opencode-dir") {
    const { keep: keep2 } = resolveKeepCount(read, read.raw_line_count, options.mode, toLine, toSeq, dropTurns);
    const { files } = readOpenCodeDir(location, new EventCollector(Date.now()));
    const linesAfter = Math.min(keep2, files.length);
    if (linesAfter < 1) throw new Error("Refusing rewind that would remove the session header.");
    const backupPath2 = createBackup(location.path, backend, sessionId, backupDir);
    for (const file of files.slice(linesAfter)) {
      fs17.rmSync(file, { force: true });
    }
    invalidateTranscriptCache(location.path);
    const afterRead2 = readCliTranscript(location, options);
    return {
      ok: true,
      backend,
      session_id: sessionId,
      path: location.path,
      backup_path: backupPath2,
      lines_before: files.length,
      lines_after: afterRead2.raw_line_count,
      removed_lines: files.length - afterRead2.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead2),
      final_output: afterRead2.final_output,
      last_error: afterRead2.last_error,
      has_trailing_error: afterRead2.has_trailing_error,
      last_activity: afterRead2.last_activity
    };
  }
  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text } = decodeFileBuffer(location.path, raw, maxBytes);
  const physicalLines = splitPhysicalLines(text);
  const { keep } = resolveKeepCount(read, physicalLines.length, options.mode, toLine, toSeq, dropTurns);
  const keepCount = Math.min(keep, physicalLines.length);
  if (keepCount < minHeaderLinesFor(backend, "jsonl")) {
    throw new Error("Refusing rewind that would remove the session header.");
  }
  const backupPath = createBackup(location.path, backend, sessionId, backupDir);
  const keptText = keepCount > 0 ? `${physicalLines.slice(0, keepCount).join("\n")}
` : "";
  atomicWriteData(location.path, encodeFileContent(location.path, keptText));
  invalidateTranscriptCache(location.path);
  const afterRead = readCliTranscript(location, options);
  return {
    ok: true,
    backend,
    session_id: sessionId,
    path: location.path,
    backup_path: backupPath,
    lines_before: physicalLines.length,
    lines_after: afterRead.raw_line_count,
    removed_lines: physicalLines.length - afterRead.raw_line_count,
    transcript: transcriptInfoFromRead(afterRead),
    final_output: afterRead.final_output,
    last_error: afterRead.last_error,
    has_trailing_error: afterRead.has_trailing_error,
    last_activity: afterRead.last_activity
  };
}
function isoStampForFilename() {
  return (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-");
}
function replaceTopLevelIds(obj, oldSid, newSid, fields) {
  const next = { ...obj };
  for (const field of fields) {
    if (next[field] !== void 0) next[field] = newSid;
  }
  void oldSid;
  return next;
}
function transformJsonlForFork(text, backend, oldSid, newSid, keepLines, sourcePath) {
  const lines = splitPhysicalLines(text);
  const selected = keepLines === null ? lines : lines.slice(0, keepLines);
  const out = [];
  for (let index = 0; index < selected.length; index += 1) {
    const line = selected[index].replace(/\r$/, "");
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    let obj = null;
    try {
      obj = asRecord9(JSON.parse(line));
    } catch {
      obj = null;
    }
    if (!obj) {
      out.push(line);
      continue;
    }
    let next = obj;
    if (backend === "claude") {
      if (next.sessionId !== void 0 || obj.session_id !== void 0) next = replaceTopLevelIds(next, oldSid, newSid, ["sessionId", "session_id"]);
    } else if (backend === "codex") {
      if (next.type === "session_meta") {
        const payload = asRecord9(next.payload);
        if (payload) next = { ...next, payload: { ...payload, ...payload.id !== void 0 ? { id: newSid } : {}, ...payload.session_id !== void 0 ? { session_id: newSid } : {} } };
      }
    } else if (backend === "pi") {
      if (index === 0 && next.type === "session") {
        next = { ...next, id: newSid, parentSession: sourcePath };
      }
    } else if (backend === "dsh") {
      if (index === 0 && (next.type === "session" || next.id !== void 0 || next.sessionId !== void 0)) {
        const nativeId = newSid.startsWith("session-") ? newSid : `session-${newSid}`;
        next = {
          ...next,
          type: "session",
          id: nativeId,
          ...next.sessionId !== void 0 ? { sessionId: nativeId } : {},
          ...next.session_id !== void 0 ? { session_id: nativeId } : {}
        };
      }
    } else if (backend === "copilot") {
      if (next.type === "session.start") {
        const data = asRecord9(next.data);
        if (data && data.sessionId !== void 0) next = { ...next, data: { ...data, sessionId: newSid } };
      }
      if (next.sessionId !== void 0) next = { ...next, sessionId: newSid };
    } else if (backend === "gemini" || backend === "qwen" || backend === "kimi" || backend === "droid" || backend === "cursor" || backend === "goose") {
      next = replaceTopLevelIds(next, oldSid, newSid, ["sessionId", "session_id"]);
    }
    out.push(JSON.stringify(next));
  }
  return out.length > 0 ? `${out.join("\n")}
` : "";
}
function dshBareSid(sessionId) {
  return sessionId.startsWith("session-") ? sessionId.slice("session-".length) : sessionId;
}
function computeForkTargetPath(location, bareUuid, nativeNewId) {
  const { backend, path: sourcePath, format } = location;
  const ext = isZstdFile(sourcePath) ? sourcePath.endsWith(".zstd") ? ".jsonl.zstd" : ".jsonl.zst" : ".jsonl";
  const dir = path19.dirname(sourcePath);
  const stamp = isoStampForFilename();
  switch (backend) {
    case "claude":
      return path19.join(dir, `${nativeNewId}.jsonl`);
    case "codex":
      return path19.join(dir, `rollout-${stamp}-${bareUuid}.jsonl${ext.endsWith(".zst") ? ".zst" : ""}`);
    case "pi":
      return path19.join(dir, `${stamp}_${bareUuid}.jsonl`);
    case "dsh": {
      const parentName = path19.basename(dir);
      const containerParent = parentName === `session-${dshBareSid(location.sessionId)}` || parentName.startsWith("session-") ? path19.dirname(dir) : dir;
      return path19.join(containerParent, `session-${bareUuid}`, `session.v4${ext}`);
    }
    case "copilot": {
      if (path19.basename(sourcePath) === "events.jsonl" && path19.basename(path19.dirname(dir)) === "session-state") {
        return path19.join(path19.dirname(dir), nativeNewId, "events.jsonl");
      }
      return path19.join(dir, "session-state", nativeNewId, "events.jsonl");
    }
    case "gemini":
    case "qwen": {
      const suffix = format === "json" || sourcePath.endsWith(".json") && !sourcePath.endsWith(".jsonl") ? ".json" : ".jsonl";
      return path19.join(dir, `session-${stamp}-${bareUuid}${suffix}`);
    }
    case "opencode":
      return path19.join(path19.dirname(sourcePath), nativeNewId);
    case "kimi": {
      const norm = sourcePath.replace(/\\/g, "/");
      const marker = "/agents/main/wire.jsonl";
      let sessionDir;
      if (norm.endsWith(marker)) {
        sessionDir = path19.dirname(path19.dirname(path19.dirname(sourcePath)));
      } else {
        sessionDir = dir;
      }
      const groupDir = path19.dirname(sessionDir);
      const relFile = path19.relative(sessionDir, sourcePath);
      return path19.join(groupDir, bareUuid, relFile);
    }
    default:
      return path19.join(dir, `${bareUuid}.jsonl`);
  }
}
function forkCliSession(backendOrOptions, sessionIdInput, optionsInput = {}) {
  let backend;
  let sessionId;
  let options;
  let location = null;
  if (isLocationObject(backendOrOptions)) {
    location = backendOrOptions;
    options = (sessionIdInput && typeof sessionIdInput === "object" ? sessionIdInput : optionsInput) ?? {};
    backend = options.backend ?? location.backend;
    sessionId = options.session_id ?? options.sessionId ?? location.sessionId;
  } else if (typeof backendOrOptions === "object") {
    options = backendOrOptions;
    backend = options.backend;
    sessionId = options.sessionId ?? options.session_id ?? (typeof sessionIdInput === "string" ? sessionIdInput : "") ?? "";
  } else {
    backend = backendOrOptions;
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = typeof sessionIdInput === "object" && sessionIdInput ? sessionIdInput : optionsInput;
  }
  assertValidSessionId(sessionId);
  const directPath = options.filePath;
  location = location ?? (directPath ? makeLocation(backend, sessionId, directPath, directPath.endsWith(".json") && !directPath.endsWith(".jsonl") ? "json" : "jsonl") : locateCliTranscript(backend, sessionId, options));
  if (!location) throw new Error(`Native transcript not found for ${backend} session '${sessionId}'.`);
  const currentCaps = capsForFile(backend, location.path, location.format);
  if (!currentCaps.fork) {
    throw new Error(`Fork is not supported for ${backend} transcript at '${location.path}'.`);
  }
  const maxBytes = Math.max(1024, options.maxBytes ?? MAX_TRANSCRIPT_BYTES);
  const read = readCliTranscript(location, options);
  let keepLines = null;
  if (options.before_error === true) {
    if (!read.has_trailing_error || read.first_trailing_error_line === null) {
      throw new Error("Cannot slice before_error: transcript has no trailing error.");
    }
    keepLines = read.first_trailing_error_line - 1;
  } else if (options.to_line !== void 0 || options.toLine !== void 0) {
    keepLines = options.to_line ?? options.toLine ?? null;
  } else if (options.to_seq !== void 0 || options.toSeq !== void 0) {
    const toSeq = options.to_seq ?? options.toSeq;
    const event = read.events.find((item) => item.seq === toSeq);
    if (!event || event.raw_line === void 0) throw new Error(`Event seq ${toSeq} was not found in the native transcript.`);
    keepLines = event.raw_line;
  }
  if (keepLines !== null) {
    if (!Number.isInteger(keepLines) || keepLines < 1) throw new Error("Fork slice must preserve at least 1 line.");
    keepLines = Math.min(keepLines, read.raw_line_count);
  }
  const uuid = randomUUID2();
  const bareUuid = dshBareSid(uuid);
  const nativeNewId = backend === "dsh" ? `session-${bareUuid}` : uuid;
  const targetPath = computeForkTargetPath(location, bareUuid, nativeNewId);
  if (isExistingFile(targetPath)) throw new Error(`Fork target unexpectedly already exists: ${targetPath}`);
  if (location.format === "opencode-dir") {
    fs17.mkdirSync(targetPath, { recursive: false, mode: 448 });
    const { files } = readOpenCodeDir(location, new EventCollector(Date.now()));
    const selected = keepLines === null ? files : files.slice(0, keepLines);
    selected.forEach((file, idx) => {
      const rawObj = asRecord9(JSON.parse(fs17.readFileSync(file, "utf8"))) ?? {};
      const next = replaceTopLevelIds(rawObj, sessionId, nativeNewId, ["sessionID", "session_id", "sessionId"]);
      if (next.id !== void 0) next.id = `fork_${randomUUID2().replace(/-/g, "").slice(0, 20)}_${idx}`;
      atomicWriteData(path19.join(targetPath, path19.basename(file)), `${JSON.stringify(next, null, 2)}
`);
    });
    invalidateTranscriptCache(targetPath);
    const newLocation2 = makeLocation(backend, nativeNewId, targetPath, "opencode-dir", { dataDir: location.dataDir });
    const afterRead2 = readCliTranscript(newLocation2, options);
    return {
      ok: true,
      backend,
      source_session_id: sessionId,
      new_session_id: nativeNewId,
      path: targetPath,
      source_path: location.path,
      lines_copied: afterRead2.raw_line_count,
      transcript: transcriptInfoFromRead(afterRead2)
    };
  }
  const raw = readBoundedBuffer(location.path, maxBytes);
  const { text } = decodeFileBuffer(location.path, raw, maxBytes);
  if (location.format === "json") {
    const rootValue = JSON.parse(text);
    const root = asRecord9(rootValue) ?? { messages: [] };
    const messages = asArray(root.messages);
    const sliced = keepLines === null ? messages : messages.slice(0, keepLines);
    const nextRoot = {
      ...root,
      ...root.sessionId !== void 0 ? { sessionId: nativeNewId } : {},
      messages: sliced.map((entry) => {
        const rec = asRecord9(entry);
        return rec ? replaceTopLevelIds(rec, sessionId, nativeNewId, ["sessionId", "session_id"]) : entry;
      })
    };
    atomicWriteData(targetPath, `${JSON.stringify(nextRoot, null, 2)}
`);
  } else {
    const rewritten = transformJsonlForFork(text, backend, sessionId, nativeNewId, keepLines, location.path);
    atomicWriteData(targetPath, encodeFileContent(targetPath, rewritten));
  }
  if (backend === "copilot") {
    const sourceWorkspace = path19.join(path19.dirname(location.path), "workspace.yaml");
    if (isExistingFile(sourceWorkspace)) {
      let yaml = fs17.readFileSync(sourceWorkspace, "utf8");
      yaml = yaml.replace(/^(\s*id\s*:\s*).*$/m, `$1${nativeNewId}`);
      atomicWriteData(path19.join(path19.dirname(targetPath), "workspace.yaml"), yaml);
    }
  }
  const newFormat = targetPath.endsWith(".json") && !targetPath.endsWith(".jsonl") ? "json" : "jsonl";
  const newLocation = makeLocation(backend, nativeNewId, targetPath, newFormat);
  invalidateTranscriptCache(targetPath);
  const afterRead = readCliTranscript(newLocation, options);
  const linesBefore = read.raw_line_count;
  const expectedCopied = keepLines === null ? linesBefore : keepLines;
  return {
    ok: true,
    backend,
    source_session_id: sessionId,
    new_session_id: nativeNewId,
    path: targetPath,
    source_path: location.path,
    lines_copied: location.format === "json" ? afterRead.raw_line_count : expectedCopied,
    transcript: transcriptInfoFromRead(afterRead)
  };
}
function removeFileIfPresent(targetPath, out) {
  try {
    const lst = fs17.lstatSync(targetPath);
    if (lst.isDirectory() && !lst.isSymbolicLink()) return;
  } catch {
    return;
  }
  fs17.rmSync(targetPath, { force: true });
  if (!out.includes(targetPath)) out.push(targetPath);
}
function removeSessionDirGuarded(dirPath, allowedBasenames, out) {
  const resolved = path19.resolve(dirPath);
  const base = path19.basename(resolved);
  if (!allowedBasenames.includes(base)) return false;
  const parent = path19.dirname(resolved);
  if (!parent || parent === resolved) return false;
  try {
    const lst = fs17.lstatSync(resolved);
    if (lst.isSymbolicLink()) {
      fs17.unlinkSync(resolved);
      if (!out.includes(resolved)) out.push(resolved);
      return true;
    }
    if (!lst.isDirectory()) return false;
  } catch {
    return false;
  }
  fs17.rmSync(resolved, { recursive: true, force: true });
  if (!out.includes(resolved)) out.push(resolved);
  return true;
}
function openSqliteReadWrite(dbPath) {
  try {
    const mod = requireBuiltin("node:sqlite");
    if (!mod.DatabaseSync) return null;
    return new mod.DatabaseSync(dbPath, { readOnly: false });
  } catch {
    return null;
  }
}
function deleteSqliteSessionRows(backend, dbPath, sessionId) {
  const db = openSqliteReadWrite(dbPath);
  if (!db) {
    throw new Error(`Cannot open SQLite database for ${backend} session deletion (node:sqlite unavailable): ${dbPath}`);
  }
  let totalChanges = 0;
  try {
    db.exec("BEGIN");
    try {
      const names = tableNames(db);
      const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
      const runDelete = (sql, params) => {
        const res = db.prepare(sql).run(...params);
        return Number(res?.changes ?? 0);
      };
      if (backend === "opencode") {
        const messageTable = lower.get("message") ?? lower.get("messages");
        const partTable = lower.get("part") ?? lower.get("parts");
        const sessionTable = lower.get("session") ?? lower.get("sessions");
        const messageCols = messageTable ? tableColumns(db, messageTable) : [];
        const messageSidCol = findColumn(messageCols, ["session_id", "sessionID", "sessionId"]);
        const messageIdCol = findColumn(messageCols, ["id", "message_id", "messageID"]);
        if (partTable) {
          const partCols = tableColumns(db, partTable);
          const partSidCol = findColumn(partCols, ["session_id", "sessionID", "sessionId"]);
          const partMessageCol = findColumn(partCols, ["message_id", "messageID"]);
          if (partMessageCol && messageTable && messageIdCol && messageSidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partMessageCol)} IN (SELECT ${quoteIdent(messageIdCol)} FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(messageSidCol)} = ?)`,
              [sessionId]
            );
          }
          if (partSidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(partTable)} WHERE ${quoteIdent(partSidCol)} = ?`,
              [sessionId]
            );
          }
        }
        if (messageTable && messageSidCol) {
          totalChanges += runDelete(
            `DELETE FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(messageSidCol)} = ?`,
            [sessionId]
          );
        }
        if (sessionTable) {
          const sessionCols = tableColumns(db, sessionTable);
          const sessionIdCol = findColumn(sessionCols, ["id", "session_id", "sessionId"]);
          if (sessionIdCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(sessionTable)} WHERE ${quoteIdent(sessionIdCol)} = ?`,
              [sessionId]
            );
          }
        }
      } else {
        const messageTable = lower.get("messages") ?? lower.get("message");
        const sessionTable = lower.get("sessions") ?? lower.get("session");
        if (messageTable) {
          const messageCols = tableColumns(db, messageTable);
          const sidCol = findColumn(messageCols, ["session_id", "sessionId"]);
          if (sidCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(sidCol)} = ?`,
              [sessionId]
            );
          }
        }
        if (sessionTable) {
          const sessionCols = tableColumns(db, sessionTable);
          const idCol = findColumn(sessionCols, ["id", "session_id", "sessionId"]);
          if (idCol) {
            totalChanges += runDelete(
              `DELETE FROM ${quoteIdent(sessionTable)} WHERE ${quoteIdent(idCol)} = ?`,
              [sessionId]
            );
          }
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
      }
      throw error;
    }
  } finally {
    try {
      db.close();
    } catch {
    }
  }
  return totalChanges;
}
function deleteCliSession(backendOrOptions, sessionIdInput, optionsInput = {}) {
  let backend;
  let sessionId;
  let options;
  if (typeof backendOrOptions === "object" && backendOrOptions !== null) {
    options = backendOrOptions;
    backend = options.backend ?? "";
    sessionId = options.session_id ?? options.sessionId ?? "";
  } else {
    backend = typeof backendOrOptions === "string" ? backendOrOptions : "";
    sessionId = typeof sessionIdInput === "string" ? sessionIdInput : "";
    options = (typeof sessionIdInput === "object" && sessionIdInput !== null ? sessionIdInput : optionsInput) ?? {};
  }
  assertValidSessionId(sessionId);
  const location = locateCliTranscript(backend, sessionId, options);
  if (!location) {
    return {
      ok: true,
      backend,
      session_id: sessionId,
      cli_deleted: false,
      deleted_paths: []
    };
  }
  const deletedPaths = [];
  const effectiveBackend = location.backend || backend;
  const locPath = path19.resolve(location.path);
  const bareSid = dshBareSid(sessionId);
  if (location.format === "sqlite") {
    const changes = deleteSqliteSessionRows(effectiveBackend, locPath, sessionId);
    if (changes > 0) deletedPaths.push(locPath);
    invalidateTranscriptCache(locPath);
    return {
      ok: true,
      backend: effectiveBackend,
      session_id: sessionId,
      cli_deleted: deletedPaths.length > 0,
      deleted_paths: deletedPaths
    };
  }
  switch (effectiveBackend) {
    case "claude": {
      removeFileIfPresent(locPath, deletedPaths);
      removeSessionDirGuarded(path19.join(path19.dirname(locPath), sessionId), [sessionId], deletedPaths);
      break;
    }
    case "codex": {
      let stem = locPath;
      if (stem.endsWith(".jsonl.zst")) stem = stem.slice(0, -".jsonl.zst".length);
      else if (stem.endsWith(".jsonl")) stem = stem.slice(0, -".jsonl".length);
      removeFileIfPresent(`${stem}.jsonl`, deletedPaths);
      removeFileIfPresent(`${stem}.jsonl.zst`, deletedPaths);
      removeFileIfPresent(locPath, deletedPaths);
      break;
    }
    case "pi": {
      removeFileIfPresent(locPath, deletedPaths);
      break;
    }
    case "dsh": {
      const dir = path19.dirname(locPath);
      const parentName = path19.basename(dir);
      if (parentName === sessionId || parentName === `session-${bareSid}`) {
        removeSessionDirGuarded(dir, [sessionId, `session-${bareSid}`], deletedPaths);
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "copilot": {
      const dir = path19.dirname(locPath);
      if (path19.basename(locPath) === "events.jsonl" && path19.basename(dir) === sessionId) {
        removeSessionDirGuarded(dir, [sessionId], deletedPaths);
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "gemini":
    case "qwen": {
      removeFileIfPresent(locPath, deletedPaths);
      break;
    }
    case "kimi": {
      let cursor = path19.dirname(locPath);
      for (let depth = 0; depth < 5 && path19.basename(cursor) !== sessionId; depth += 1) {
        const parent = path19.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      if (path19.basename(cursor) === sessionId && removeSessionDirGuarded(cursor, [sessionId], deletedPaths)) {
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "droid": {
      removeFileIfPresent(locPath, deletedPaths);
      removeFileIfPresent(path19.join(path19.dirname(locPath), `${sessionId}.settings.json`), deletedPaths);
      break;
    }
    case "cursor": {
      const dir = path19.dirname(locPath);
      if (path19.basename(dir) === sessionId && path19.basename(path19.dirname(dir)) === "agent-transcripts") {
        removeSessionDirGuarded(dir, [sessionId], deletedPaths);
      } else if (path19.basename(locPath) === `${sessionId}.jsonl` && path19.basename(dir) === "agent-transcripts") {
        removeFileIfPresent(locPath, deletedPaths);
        removeSessionDirGuarded(path19.join(dir, sessionId), [sessionId], deletedPaths);
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "opencode": {
      if (location.format === "opencode-dir") {
        const dir = locPath;
        removeSessionDirGuarded(dir, [sessionId], deletedPaths);
        const storageDir = path19.dirname(path19.dirname(dir));
        const sessionStorageRoot = path19.join(storageDir, "session");
        const sessionContainers = [sessionStorageRoot, ...listImmediateSubdirs(sessionStorageRoot)];
        for (const container of sessionContainers) {
          removeFileIfPresent(path19.join(container, `${sessionId}.json`), deletedPaths);
        }
      } else {
        removeFileIfPresent(locPath, deletedPaths);
      }
      break;
    }
    case "goose": {
      removeFileIfPresent(locPath, deletedPaths);
      break;
    }
    default: {
      if (location.capabilities.delete) removeFileIfPresent(locPath, deletedPaths);
      break;
    }
  }
  invalidateTranscriptCache(location.path);
  for (const p of deletedPaths) invalidateTranscriptCache(p);
  return {
    ok: true,
    backend: effectiveBackend,
    session_id: sessionId,
    cli_deleted: deletedPaths.length > 0,
    deleted_paths: deletedPaths
  };
}

// mcp-server/src/server.ts
var RpcError = class extends Error {
  code;
  data;
  constructor(code, message, data) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
};
function textResult(text, structuredContent) {
  const result = {
    content: [{ type: "text", text }]
  };
  if (structuredContent !== void 0) {
    result.structuredContent = structuredContent;
  }
  return result;
}
function errorResult(text) {
  return {
    content: [{ type: "text", text }],
    isError: true
  };
}
function isPlainObject5(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
var UI_EXTENSION_IDS = [
  "io.modelcontextprotocol/ui",
  "com.google.antigravity/ui"
];
function capabilitiesSupportUi(capabilities) {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return false;
  }
  const extensions = capabilities.extensions;
  if (!extensions) return false;
  if (Array.isArray(extensions)) {
    return extensions.some((entry) => {
      if (typeof entry === "string") {
        return UI_EXTENSION_IDS.includes(entry);
      }
      if (entry && typeof entry === "object") {
        const rec = entry;
        const id = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
        return UI_EXTENSION_IDS.includes(id);
      }
      return false;
    });
  }
  if (typeof extensions === "object") {
    return Object.entries(extensions).some(
      ([key, value]) => UI_EXTENSION_IDS.includes(key) && Boolean(value)
    );
  }
  return false;
}
function isAppOnlyTool(definition) {
  const meta = definition._meta;
  if (!meta || typeof meta !== "object") return false;
  const ui = meta.ui;
  if (!ui || typeof ui !== "object") return false;
  const visibility = ui.visibility;
  if (!Array.isArray(visibility)) return false;
  return visibility.includes("app") && !visibility.includes("model");
}
function displayJobTitle(job) {
  return job.agent_name || job.label || job.job_id;
}
function summarizeTargetJob(job) {
  return {
    job_id: job.job_id,
    agent_name: job.agent_name ?? job.label ?? job.job_id,
    label: job.label,
    status: job.status,
    backend: job.backend,
    model: job.model,
    elapsed_seconds: job.summary().elapsed_seconds
  };
}
function formatJobBlock(job) {
  const name = displayJobTitle(job);
  const title = name !== job.job_id ? `${name} (${job.job_id})` : job.job_id;
  const effort = job.reasoning_effort ? ` \xB7 effort: ${job.reasoning_effort}` : "";
  const lines = [
    `Job ${title} [${job.status}]`,
    `Backend: ${job.backend} \xB7 model: ${job.model}${effort}`
  ];
  if (job.final_output !== null && job.final_output !== void 0) {
    lines.push(job.final_output);
  } else if (job.status === "running" || job.status === "queued") {
    lines.push("Worker is still running.");
  }
  if (job.status === "error" || job.status === "cancelled") {
    if (job.error) lines.push(`Error: ${job.error}`);
  }
  if (job.status === "error" && !job.fallback_used && job.fallbackCandidate) {
    lines.push(
      `[fallback_candidate: ${job.fallbackCandidate.profile_id} (${job.fallbackCandidate.harness_id} \xB7 ${job.fallbackCandidate.model})]`
    );
  }
  if (job.session_id) lines.push(`[session_id: ${job.session_id}]`);
  if (job.worktree) lines.push(`[worktree: ${job.worktree}]`);
  return lines.join("\n");
}
function clipWithEllipsis(text, maxChars) {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}\u2026`;
}
var MAX_APP_MESSAGE_TEXT = 8e3;
var MAX_APP_EVENT_TEXT = 1500;
function clipMonitorEvent(event) {
  return {
    ...event,
    text: clipText(
      event.text ?? "",
      event.kind === "message" || event.kind === "error" ? MAX_APP_MESSAGE_TEXT : MAX_APP_EVENT_TEXT
    )
  };
}
function paginateEventsForMonitor(allEvents, opts) {
  const { beforeSeq, limit, resetEvents, isCli } = opts;
  const effectiveSince = resetEvents ? 0 : opts.sinceSeq;
  let page;
  let has_more_before;
  if (beforeSeq !== null && !resetEvents) {
    const pageLimit = limit ?? 120;
    const older = allEvents.filter((e) => e.seq < beforeSeq);
    page = older.slice(-pageLimit);
    has_more_before = older.length > page.length;
  } else if (effectiveSince === 0 || resetEvents) {
    const pageLimit = limit ?? (isCli ? 120 : 300);
    page = allEvents.slice(-pageLimit);
    has_more_before = allEvents.length > page.length;
  } else {
    const pageLimit = limit ?? 300;
    const newer = allEvents.filter((e) => e.seq > effectiveSince);
    page = newer.slice(-pageLimit);
    const firstReturned = page[0]?.seq ?? null;
    has_more_before = firstReturned !== null && allEvents.length > 0 && allEvents[0].seq < firstReturned;
  }
  const events = page.map(clipMonitorEvent);
  return {
    events,
    total_events: allEvents.length,
    earliest_seq: events[0]?.seq ?? null,
    latest_seq: events[events.length - 1]?.seq ?? null,
    has_more_before
  };
}
function waitForJobsDone(jobs, timeoutMs, signal, mode = "all") {
  const active = jobs.filter((job) => !isTerminalStatus(job.status));
  if (active.length === 0) return Promise.resolve("done");
  if (mode === "any" && jobs.some((job) => isTerminalStatus(job.status))) {
    return Promise.resolve("done");
  }
  if (signal?.aborted) return Promise.resolve("cancelled");
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let onAbort;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer !== void 0) {
        clearTimeout(timer);
        timer = void 0;
      }
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const checkDone = () => {
      if (mode === "any") {
        if (jobs.some((job) => isTerminalStatus(job.status))) {
          finish("done");
        }
        return;
      }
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
function negotiateProtocolVersion(requested) {
  if (typeof requested === "string") {
    const version = requested.trim();
    if (SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      return version;
    }
  }
  return PROTOCOL_VERSION;
}
function extractProgressToken(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return void 0;
  const raw = meta.progressToken;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return void 0;
}
function extractMetaConversation(meta) {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const rec = meta;
  const pickStr = (obj, keys) => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return void 0;
  };
  let conversationId = pickStr(rec, ["conversationId", "conversation_id", "cascadeId"]);
  let conversationTitle = pickStr(rec, ["conversationTitle", "conversation_title"]);
  const agy = rec["com.google.antigravity/conversation"] ?? rec["com.google.antigravity/context"];
  if (agy && typeof agy === "object" && !Array.isArray(agy)) {
    const agyRec = agy;
    conversationId ??= pickStr(agyRec, ["conversationId", "conversation_id", "cascadeId", "id"]);
    conversationTitle ??= pickStr(agyRec, ["title", "conversationTitle", "summary"]);
  }
  return { conversationId, conversationTitle };
}
var WORKTREE_DIFF_LIMIT = 16 * 1024;
function shouldSuppressDefaultTestHistory(env, dataDir) {
  if (!process.env.NODE_TEST_CONTEXT) return false;
  if (env.HARNESSES_DATA_DIR?.trim() || env.HARNESSES_CONFIG_PATH?.trim()) {
    return false;
  }
  const realHome = process.env.USERPROFILE?.trim() || process.env.HOME?.trim() || os9.homedir();
  const defaultDir = path20.resolve(
    path20.join(realHome, ".gemini", "harnesses-orchestrator")
  );
  return path20.resolve(dataDir) === defaultDir;
}
function getWorktreeRoot() {
  return path20.resolve(os9.tmpdir(), "harnesses-worktrees");
}
function resolveContainedWorktreePath(worktreePath, root = getWorktreeRoot()) {
  const normalize = (value) => process.platform === "win32" ? value.toLowerCase() : value;
  let realRoot;
  let realTarget;
  try {
    realRoot = fs18.realpathSync(path20.resolve(root));
    realTarget = fs18.realpathSync(path20.resolve(worktreePath));
  } catch {
    return null;
  }
  const rel = path20.relative(normalize(realRoot), normalize(realTarget));
  if (!rel || rel === "." || rel === "..") return null;
  if (rel.startsWith(`..${path20.sep}`) || path20.isAbsolute(rel)) return null;
  return realTarget;
}
function runGit(args, options = {}) {
  const result = spawnSync5("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 15e3,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024
  });
  if (result.error) {
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      error: result.error.message
    };
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}
function runGitBuffer(args, options = {}) {
  const result = spawnSync5("git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd: options.cwd,
    timeout: options.timeoutMs ?? 15e3,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024
  });
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? "");
  const stderr = result.stderr ? Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : String(result.stderr) : "";
  if (result.error) {
    return {
      status: result.status,
      stdout,
      stderr,
      error: result.error.message
    };
  }
  return { status: result.status, stdout, stderr };
}
function normalizeContainmentPath(value) {
  const resolved = path20.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function isContainedPath(root, candidate, allowEqual) {
  const rel = path20.relative(
    normalizeContainmentPath(root),
    normalizeContainmentPath(candidate)
  );
  if (!rel || rel === ".") return allowEqual;
  if (rel === ".." || rel.startsWith(`..${path20.sep}`) || path20.isAbsolute(rel)) {
    return false;
  }
  return true;
}
function findMainWorktree(worktreePath) {
  const listed = runGit(["-C", worktreePath, "worktree", "list", "--porcelain"]);
  if (listed.status !== 0 || listed.error) return null;
  for (const line of listed.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const candidate = line.slice("worktree ".length).trim();
      if (candidate) return candidate;
    }
  }
  return null;
}
function resolveWorktreeDiffBase(worktreePath, mainWorktree) {
  let diffBase = "HEAD";
  const mainHeadRes = runGit(["-C", mainWorktree, "rev-parse", "HEAD"]);
  const worktreeHeadRes = runGit(["-C", worktreePath, "rev-parse", "HEAD"]);
  const mainHead = !mainHeadRes.error && mainHeadRes.status === 0 ? mainHeadRes.stdout.trim() : "";
  const worktreeHead = !worktreeHeadRes.error && worktreeHeadRes.status === 0 ? worktreeHeadRes.stdout.trim() : "";
  if (mainHead && worktreeHead && worktreeHead !== mainHead) {
    const ancestor = runGit([
      "-C",
      worktreePath,
      "merge-base",
      "--is-ancestor",
      mainHead,
      "HEAD"
    ]);
    if (!ancestor.error && ancestor.status === 0) {
      diffBase = mainHead;
    } else {
      const mergeBase = runGit([
        "-C",
        worktreePath,
        "merge-base",
        mainHead,
        "HEAD"
      ]);
      if (!mergeBase.error && mergeBase.status === 0) {
        const base = mergeBase.stdout.trim();
        if (base) diffBase = base;
      }
    }
  }
  return diffBase;
}
function verifyWorktreeGitPointer(worktreePath, mainWorktree) {
  try {
    const pointerPath = path20.join(worktreePath, ".git");
    let stat;
    try {
      stat = fs18.lstatSync(pointerPath);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    const content = fs18.readFileSync(pointerPath, "utf8");
    let target = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.toLowerCase().startsWith("gitdir:")) {
        const value = line.slice("gitdir:".length).trim();
        if (value) target = value;
        break;
      }
    }
    if (!target) return false;
    let realTarget;
    try {
      realTarget = fs18.realpathSync(path20.resolve(worktreePath, target));
    } catch {
      return false;
    }
    const candidateRoots = [];
    const common = runGit([
      "-C",
      mainWorktree,
      "rev-parse",
      "--git-common-dir"
    ]);
    if (!common.error && common.status === 0) {
      const rawCommon = common.stdout.trim();
      if (rawCommon) {
        const commonDir = path20.resolve(mainWorktree, rawCommon);
        candidateRoots.push(path20.join(commonDir, "worktrees"));
      }
    }
    candidateRoots.push(path20.join(mainWorktree, ".git", "worktrees"));
    for (const root of candidateRoots) {
      let realRoot;
      try {
        realRoot = fs18.realpathSync(root);
      } catch {
        continue;
      }
      if (isContainedPath(realRoot, realTarget, false)) return true;
    }
    return false;
  } catch {
    return false;
  }
}
function realpathNormalized(value) {
  try {
    return normalizeContainmentPath(fs18.realpathSync(path20.resolve(value)));
  } catch {
    return null;
  }
}
var OrchestratorServer = class _OrchestratorServer {
  manager;
  env;
  configStore;
  historyStore;
  liveSignals;
  scriptDir;
  inflight = /* @__PURE__ */ new Map();
  steeringJobs = /* @__PURE__ */ new Set();
  steeringSessions = /* @__PURE__ */ new Set();
  notificationSink = null;
  focusJobId = null;
  focusSeq = 0;
  conversationTitles = /* @__PURE__ */ new Map();
  resolvingConversationTitles = /* @__PURE__ */ new Set();
  seenSecrets = /* @__PURE__ */ new Set();
  pinnedMaxWorkers;
  initialized = false;
  clientSupportsUi = false;
  constructor(options = {}) {
    this.env = options.env ?? process.env;
    this.scriptDir = options.scriptDir;
    this.configStore = options.configStore ?? new ConfigStore({ env: this.env });
    const config = this.configStore.getConfig();
    this.pinnedMaxWorkers = options.manager !== void 0 || options.maxWorkers !== void 0;
    const isHistoryEnabled = () => this.configStore.getConfig().persistHistory;
    const persistThinking = () => this.configStore.getConfig().persistThinking === true;
    const historySecrets = () => this.collectActiveSecrets();
    const suppressDefaultFiles = shouldSuppressDefaultTestHistory(
      this.env,
      this.configStore.dataDir
    );
    const suppressHistory = options.disableHistory === true || suppressDefaultFiles;
    const historyStore = options.historyStore ?? (suppressHistory ? void 0 : new HistoryStore({
      path: path20.join(this.configStore.dataDir, HISTORY_FILENAME),
      isEnabled: isHistoryEnabled,
      redactSecrets: historySecrets,
      persistThinking
    }));
    this.historyStore = historyStore;
    if (historyStore) {
      historyStore.setEnabledPredicate(isHistoryEnabled);
      historyStore.setRedactionSecretsProvider(historySecrets);
      historyStore.setPersistThinkingProvider(persistThinking);
    }
    const suppressLive = options.disableLiveSignals === true || !options.liveDir && suppressDefaultFiles;
    this.liveSignals = suppressLive ? void 0 : new LiveSignalStore({
      dir: options.liveDir ?? path20.join(this.configStore.dataDir, LIVE_SIGNALS_DIRNAME),
      redactSecrets: historySecrets
    });
    this.liveSignals?.pruneStale();
    if (options.manager) {
      this.manager = options.manager;
      this.manager.setRedactionSecretsProvider(historySecrets);
      this.manager.setPersistThinkingProvider(persistThinking);
      if (options.historyStore) {
        this.manager.attachHistory(options.historyStore, isHistoryEnabled);
        if (config.persistHistory) {
          this.manager.loadHistory(options.historyStore.load());
        }
      }
    } else {
      this.manager = new JobManager({
        env: this.env,
        maxWorkers: options.maxWorkers ?? config.maxWorkers,
        maxStoredJobs: options.maxStoredJobs,
        history: historyStore,
        isHistoryEnabled,
        redactSecrets: historySecrets,
        persistThinking
      });
      if (historyStore && config.persistHistory) {
        this.manager.loadHistory(historyStore.load());
      }
    }
    this.manager.setHasCliTranscriptProvider((job) => {
      if (!job.session_id || !isTerminalStatus(job.status)) return false;
      try {
        const location = this.locateJobCliTranscript(job);
        return Boolean(location && location.capabilities.read);
      } catch {
        return false;
      }
    });
    this.manager.setJobTerminalHandler((job) => this.handleJobTerminal(job));
    this.manager.setJobStateChangeHandler((job) => {
      this.liveSignals?.writeJob(job);
    });
    if (!this.pinnedMaxWorkers) {
      this.syncSemaphore(config.maxWorkers);
    }
    this.collectActiveSecrets();
  }
  setNotificationSink(sink) {
    this.notificationSink = sink;
  }
  collectActiveSecrets() {
    const active = collectHarnessEnvSecrets(
      this.configStore.getConfig(),
      this.env
    );
    for (const secret of active) {
      if (secret) this.seenSecrets.add(secret);
    }
    return [...this.seenSecrets].sort((a, b) => b.length - a.length);
  }
  emitProgressNotification(progressToken, progress, message, total) {
    const sink = this.notificationSink;
    if (!sink) return;
    const secrets = this.collectActiveSecrets();
    const safeMessage = redactTextSecrets(message, secrets);
    const params = {
      progressToken,
      progress,
      message: safeMessage
    };
    if (total !== void 0) params.total = total;
    try {
      sink({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params
      });
    } catch {
    }
  }
  syncSemaphore(maxWorkers) {
    const config = this.configStore.getConfig();
    const base = maxWorkers ?? config.maxWorkers;
    const effective = config.policy?.enableParallel === false ? 1 : base;
    if (this.manager.semaphore.max !== effective) {
      this.manager.semaphore.setMax(effective);
    }
  }
  currentConfig() {
    const config = this.configStore.getConfig();
    if (!this.pinnedMaxWorkers) {
      this.syncSemaphore(config.maxWorkers);
    }
    return config;
  }
  configuredSecretValues() {
    return this.collectActiveSecrets();
  }
  locateJobCliTranscript(job) {
    if (!job.session_id) return null;
    const config = this.currentConfig();
    const harnessEnv = config.harnesses[job.harness_id]?.env ?? {};
    const env = { ...this.env, ...harnessEnv };
    return locateCliTranscript(job.backend, job.session_id, {
      env,
      cwd: job.worktree ?? job.workdir,
      workdir: job.workdir
    });
  }
  requestKey(id) {
    return `${typeof id}:${String(id)}`;
  }
  trackRequest(id) {
    const key = this.requestKey(id);
    const controller = new AbortController();
    const jobs = /* @__PURE__ */ new Set();
    const entry = {
      key,
      controller,
      jobs,
      cancelled: false,
      detached: false,
      cancel: (reason) => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        const normalizedReason = typeof reason === "string" && reason.trim() ? reason.trim() : void 0;
        const isTimeoutReason = normalizedReason !== void 0 && /timeout|timed\s*out|deadline/i.test(normalizedReason);
        if (isTimeoutReason) entry.detached = true;
        controller.abort();
        for (const job of [...jobs]) {
          if (isTerminalStatus(job.status)) continue;
          if (job.child && job.child.exitCode === 0) continue;
          if (isTimeoutReason) {
            job.addEvent(
              "status",
              "Detached",
              "Host call timed out; worker continues running in background."
            );
            continue;
          }
          this.manager.cancelJob(
            job,
            normalizedReason ? `Cancelled by host: ${normalizedReason}` : "Cancelled by host (request cancelled)."
          );
        }
      }
    };
    this.inflight.set(key, entry);
    return entry;
  }
  endRequest(entry) {
    if (this.inflight.get(entry.key) === entry) {
      this.inflight.delete(entry.key);
    }
  }
  handleCancelled(rawParams) {
    if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
      return;
    }
    const raw = rawParams;
    const requestId = raw.requestId;
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const entry = this.inflight.get(this.requestKey(requestId));
    if (!entry) return;
    const reason = typeof raw.reason === "string" ? raw.reason : void 0;
    entry.cancel(reason);
  }
  shutdown() {
    this.manager.shutdown();
    this.manager.flushHistory();
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
  }
  async shutdownAndWait(timeoutMs = 2500) {
    const managerShutdown = this.manager.shutdownAndWait(timeoutMs);
    for (const entry of [...this.inflight.values()]) {
      entry.cancel();
    }
    await managerShutdown;
  }
  /**
   * Handle a single parsed JSON-RPC payload (object or batch array).
   */
  async handleMessage(message) {
    if (Array.isArray(message)) {
      if (message.length === 0) {
        return this.errorResponse(null, -32600, "Invalid Request");
      }
      const responses = await Promise.all(
        message.map((entry2) => this.handleMessage(entry2))
      );
      const flat = [];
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
    const request = message;
    const hasId = Object.prototype.hasOwnProperty.call(request, "id");
    const rawId = request.id;
    const idValid = rawId === null || typeof rawId === "string" || typeof rawId === "number";
    if (request.jsonrpc !== "2.0") {
      return this.errorResponse(
        hasId && idValid ? rawId : null,
        -32600,
        "Invalid Request"
      );
    }
    if (hasId && !idValid) {
      return this.errorResponse(null, -32600, "Invalid Request");
    }
    const id = idValid ? rawId : null;
    if (typeof request.method !== "string" || !request.method) {
      if (!hasId) return this.errorResponse(null, -32600, "Invalid Request");
      return this.errorResponse(id, -32600, "Invalid Request");
    }
    if (!hasId || request.method.startsWith("notifications/")) {
      if (request.method === "notifications/cancelled") {
        this.handleCancelled(request.params);
      } else if (request.method === "notifications/initialized") {
      } else if (!hasId) {
        try {
          await this.dispatch(request.method, request.params);
        } catch {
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
        result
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
  errorResponse(id, code, message, data) {
    const error = {
      code,
      message
    };
    if (data !== void 0) error.data = data;
    return { jsonrpc: "2.0", id, error };
  }
  async dispatch(method, rawParams, inflight) {
    const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams) ? rawParams : {};
    switch (method) {
      case "initialize": {
        const caps = params.capabilities && typeof params.capabilities === "object" ? params.capabilities : void 0;
        this.initialized = true;
        this.clientSupportsUi = capabilitiesSupportUi(caps);
        return {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false }
          },
          serverInfo: { ...SERVER_INFO }
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: this.initialized && !this.clientSupportsUi ? TOOL_DEFINITIONS.filter((tool) => !isAppOnlyTool(tool)) : TOOL_DEFINITIONS
        };
      case "tools/call":
        return this.handleToolsCall(params, inflight);
      case "resources/list":
        return {
          resources: [
            monitorResourceDescriptor(),
            workerCardResourceDescriptor()
          ]
        };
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
  async handleToolsCall(params, inflight) {
    const name = params.name;
    if (typeof name !== "string" || !name.trim()) {
      throw new RpcError(-32602, "Invalid params: 'name' must be a string.");
    }
    const progressToken = extractProgressToken(params._meta);
    const metaConv = extractMetaConversation(params._meta);
    if (inflight) {
      if (progressToken !== void 0) inflight.progressToken = progressToken;
      if (metaConv.conversationId) inflight.conversationId = metaConv.conversationId;
      if (metaConv.conversationTitle) inflight.conversationTitle = metaConv.conversationTitle;
    }
    return this.callTool(name, params.arguments, inflight);
  }
  readResource(uri) {
    if (uri === MONITOR_URI) {
      const html = resolveMonitorHtml({
        env: this.env,
        scriptDir: this.scriptDir
      });
      return {
        contents: [
          {
            uri: MONITOR_URI,
            mimeType: monitorResourceDescriptor().mimeType,
            text: html,
            _meta: MONITOR_RESOURCE_META
          }
        ],
        _meta: MONITOR_RESOURCE_META
      };
    }
    if (uri === WORKER_CARD_URI) {
      const html = resolveWorkerCardHtml({
        env: this.env,
        scriptDir: this.scriptDir
      });
      return {
        contents: [
          {
            uri: WORKER_CARD_URI,
            mimeType: workerCardResourceDescriptor().mimeType,
            text: html,
            _meta: CARD_RESOURCE_META
          }
        ],
        _meta: CARD_RESOURCE_META
      };
    }
    throw new RpcError(-32002, `Resource not found: ${uri}`, { uri });
  }
  findLatestJobForSession(sessionId) {
    const trimmed = sessionId?.trim();
    if (!trimmed) return void 0;
    let best;
    for (const job of this.manager.jobs.values()) {
      if (job.session_id !== trimmed) continue;
      if (!best || job.started_at_ms > best.started_at_ms) best = job;
    }
    return best;
  }
  findActiveJobForSession(sessionId, excludeJobId) {
    const trimmed = sessionId?.trim();
    if (!trimmed) return void 0;
    for (const job of this.manager.jobs.values()) {
      if (excludeJobId && job.job_id === excludeJobId) continue;
      if (job.session_id !== trimmed && job.intendedResumeSessionId !== trimmed) {
        continue;
      }
      if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
        return job;
      }
    }
    return void 0;
  }
  findActiveJobsUsingWorktree(worktreePath) {
    const target = normalizeContainmentPath(worktreePath);
    const active = [];
    for (const job of this.manager.jobs.values()) {
      if (!job.worktree) continue;
      if (normalizeContainmentPath(job.worktree) !== target) continue;
      if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
        active.push(job);
      }
    }
    return active;
  }
  resolveAgentNameForNewJob(prep, meta, inherited) {
    const explicit = prep.agent_name?.trim() || meta.agent_name?.trim() || "";
    if (!explicit && inherited?.agent_name?.trim()) {
      return inherited.agent_name.trim();
    }
    const existingNames = [];
    for (const existing of this.manager.jobs.values()) {
      if (!existing.agent_name) continue;
      if (inherited && existing.job_id === inherited.job_id) continue;
      if (prep.resumeSessionId && existing.session_id && existing.session_id === prep.resumeSessionId) {
        continue;
      }
      const sameConv = meta.conversation_id && existing.conversation_id === meta.conversation_id;
      const bothUnlinked = !meta.conversation_id && !existing.conversation_id;
      if (sameConv || bothUnlinked || !isTerminalStatus(existing.status)) {
        existingNames.push(existing.agent_name);
      }
    }
    return assignAgentName({
      explicitName: explicit || null,
      label: prep.label,
      prompt: prep.prompt,
      role: meta.role ?? null,
      existingNames
    });
  }
  rememberConversationTitle(conversationId, title) {
    const cleanId = conversationId.trim();
    const cleanTitle = title.trim();
    if (!cleanId || !cleanTitle) return;
    if (this.conversationTitles.size >= 200 && !this.conversationTitles.has(cleanId)) {
      const oldest = this.conversationTitles.keys().next().value;
      if (oldest !== void 0) this.conversationTitles.delete(oldest);
    }
    this.conversationTitles.set(cleanId, cleanTitle);
    for (const job of this.manager.jobs.values()) {
      if (job.conversation_id === cleanId && !job.conversation_title) {
        job.conversation_title = cleanTitle;
      }
    }
  }
  static isLoopbackHostPort(rawAddress) {
    const trimmed = rawAddress.trim();
    if (!trimmed || /[\s/?#@\\]/.test(trimmed)) return false;
    try {
      const parsed = new URL(`http://${trimmed}`);
      if (parsed.pathname !== "/" || parsed.search || parsed.hash) return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
    } catch {
      return false;
    }
  }
  maybeResolveConversationTitleFromHost(conversationId) {
    const cleanId = conversationId.trim();
    if (!cleanId) return;
    if (this.conversationTitles.has(cleanId) || this.resolvingConversationTitles.has(cleanId)) {
      return;
    }
    const lsAddress = this.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const csrfToken = this.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (!lsAddress || !csrfToken || !_OrchestratorServer.isLoopbackHostPort(lsAddress) || typeof fetch !== "function") {
      return;
    }
    this.resolvingConversationTitles.add(cleanId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    timer.unref?.();
    void fetch(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify({ conversationId: cleanId }),
      signal: controller.signal
    }).then((res) => res.ok ? res.json() : null).then((data) => {
      if (!data || typeof data !== "object") return;
      const conv = data.conversation;
      if (!conv || typeof conv !== "object") return;
      const rec = conv;
      const state = rec.state && typeof rec.state === "object" ? rec.state : void 0;
      const title = typeof rec.title === "string" && rec.title.trim() || typeof state?.summary === "string" && state.summary.trim() || "";
      if (title) {
        this.rememberConversationTitle(cleanId, title);
      }
    }).catch(() => {
    }).finally(() => {
      clearTimeout(timer);
      this.resolvingConversationTitles.delete(cleanId);
    });
  }
  resolveJobConversationAndRole(args, inflight, inherited) {
    const argConvId = typeof args.conversation_id === "string" && args.conversation_id.trim() ? args.conversation_id.trim() : null;
    const argConvTitle = typeof args.conversation_title === "string" && args.conversation_title.trim() ? args.conversation_title.trim() : null;
    const envConvId = this.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null;
    const conversation_id = argConvId ?? inflight?.conversationId ?? inherited?.conversation_id ?? envConvId ?? null;
    let conversation_title = argConvTitle ?? inflight?.conversationTitle ?? inherited?.conversation_title ?? (conversation_id ? this.conversationTitles.get(conversation_id) ?? null : null);
    if (conversation_id && conversation_title) {
      this.rememberConversationTitle(conversation_id, conversation_title);
    } else if (conversation_id && !conversation_title) {
      for (const existing of this.manager.jobs.values()) {
        if (existing.conversation_id === conversation_id && existing.conversation_title) {
          conversation_title = existing.conversation_title;
          this.conversationTitles.set(conversation_id, conversation_title);
          break;
        }
      }
      if (!conversation_title) {
        this.maybeResolveConversationTitleFromHost(conversation_id);
      }
    }
    const role = args.role === "execution" || args.role === "advisor" ? args.role : inherited?.role ?? null;
    return { conversation_id, conversation_title, role };
  }
  createJobFromPrep(prep, meta = {}, options) {
    const role = meta.role === "execution" || meta.role === "advisor" ? meta.role : prep.role ?? null;
    const agentName = this.resolveAgentNameForNewJob(
      prep,
      { ...meta, role },
      options?.inherited
    );
    return this.manager.createJob(
      {
        prompt: prep.prompt,
        label: prep.label,
        backend: prep.backend,
        harness_id: prep.harness_id,
        model: prep.model,
        reasoning_effort: prep.reasoning_effort,
        workdir: prep.workdir,
        worktree: prep.worktree,
        originSandbox: prep.originSandbox ?? prep.sandbox,
        effectiveSandbox: prep.sandbox,
        originWorktreeFlag: prep.useWorktree === true || Boolean(prep.worktree),
        intendedResumeSessionId: prep.resumeSessionId ?? null,
        context_files: prep.contextFiles,
        conversation_id: meta.conversation_id ?? null,
        conversation_title: meta.conversation_title ?? null,
        role,
        agent_name: agentName,
        fallbackCandidate: prep.fallbackCandidate ?? null
      },
      options?.protectJobIds ? { protectJobIds: options.protectJobIds } : void 0
    );
  }
  fallbackSandboxForJob(job) {
    if (job.role === "advisor" && !job.originSandbox) {
      return "read-only";
    }
    const config = this.currentConfig();
    const profile = config.models.find(
      (candidate) => candidate.harness === job.harness_id && (candidate.id === job.model || candidate.model === job.model)
    );
    return job.originSandbox ?? profile?.defaultSandbox ?? config.defaultSandbox ?? "workspace-write";
  }
  resumeFromJob(parent, args) {
    if (parent.originWorktreeFlag && !parent.worktree) {
      throw new Error(
        `Refusing to resume job ${parent.job_id}: its isolated worktree was removed. Pass an explicit workdir to resume instead of running directly in the main repository.`
      );
    }
    const sessionId = parent.session_id;
    if (!sessionId) {
      throw new Error(`Job ${parent.job_id} has no session_id to resume.`);
    }
    const activeForSession = this.findActiveJobForSession(
      sessionId,
      parent.job_id
    );
    if (activeForSession) {
      throw new Error(
        `Session ${sessionId} already has an active job (${activeForSession.job_id}); wait for it to finish before resuming.`
      );
    }
    const prep = prepareResume(
      {
        prompt: args.prompt,
        session_id: sessionId,
        harness: parent.harness_id,
        model: parent.model,
        sandbox: this.fallbackSandboxForJob(parent),
        workdir: parent.worktree ?? parent.workdir ?? void 0,
        reasoning_effort: args.reasoning_effort ?? void 0,
        label: args.label ?? void 0,
        allow_user_gated_effort: args.allow_user_gated_effort === true
      },
      this.env,
      this.manager.sessions,
      this.configStore
    );
    if (parent.worktree) {
      prep.worktree = parent.worktree;
    }
    const nextJob = this.createJobFromPrep(
      prep,
      {
        conversation_id: parent.conversation_id,
        conversation_title: parent.conversation_title,
        role: parent.role,
        agent_name: parent.agent_name
      },
      { inherited: parent, protectJobIds: [parent.job_id] }
    );
    if (parent.worktree) {
      nextJob.worktree = parent.worktree;
    }
    parent.steered_to_job_id = nextJob.job_id;
    nextJob.steered_from_job_id = parent.job_id;
    return { job: nextJob, prep };
  }
  startInBackground(job, prep) {
    void this.manager.startJob(job, prep).catch(() => {
    });
  }
  handleJobTerminal(job) {
    if (job.pendingFollowups.length === 0) return;
    const first = job.pendingFollowups.shift();
    if (!first) return;
    const remaining = job.pendingFollowups.splice(0);
    if (!job.session_id) {
      job.pendingFollowups = [];
      job.addEvent(
        "status",
        "Follow-up skipped",
        `Queued follow-up skipped: job ${job.job_id} has no session_id to resume.`
      );
      this.manager.persistHistorySoon();
      return;
    }
    try {
      const { job: nextJob, prep } = this.resumeFromJob(job, {
        prompt: first.prompt,
        reasoning_effort: first.reasoning_effort,
        label: first.label,
        allow_user_gated_effort: first.allow_user_gated_effort === true
      });
      nextJob.pendingFollowups = remaining;
      job.addEvent(
        "status",
        "Follow-up started",
        `Automatically resumed session in job ${nextJob.job_id}.`
      );
      this.manager.persistHistorySoon();
      this.startInBackground(nextJob, prep);
    } catch (error) {
      job.pendingFollowups = [];
      job.addEvent(
        "status",
        "Follow-up skipped",
        `Queued follow-up skipped: ${errorMessage(error)}`
      );
      this.manager.persistHistorySoon();
    }
  }
  validateAdvisorSteerEffort(job, effort, allowUserGatedEffort) {
    const trimmed = typeof effort === "string" ? effort.trim() : "";
    if (!trimmed || job.role !== "advisor" || allowUserGatedEffort) return;
    const config = this.currentConfig();
    const policy = config.policy;
    const gatedSet = new Set(policy?.advisorUserGatedEfforts ?? []);
    const profile = config.models.find(
      (candidate) => candidate.harness === job.harness_id && (candidate.id === job.model || candidate.model === job.model)
    );
    for (const entry of profile?.userGatedEfforts ?? []) gatedSet.add(entry);
    if (gatedSet.has(trimmed)) {
      throw new Error(
        `Advisor reasoning_effort '${trimmed}' is user-gated by policy (advisorUserGatedEfforts). Only use it when explicitly requested by the user with allow_user_gated_effort: true.`
      );
    }
    const maxProactive = policy?.advisorMaxProactiveEffort?.trim();
    if (maxProactive && compareEffort(trimmed, maxProactive) > 0) {
      throw new Error(
        `Advisor reasoning_effort '${trimmed}' exceeds policy.advisorMaxProactiveEffort ('${maxProactive}'). Lower reasoning_effort or set allow_user_gated_effort: true only when explicitly requested by the user.`
      );
    }
  }
  async steerJob(args) {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    if (this.manager.isShuttingDown()) {
      return errorResult("Server is shutting down.");
    }
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    const validModes = [
      "followup",
      "steer",
      "interrupt",
      "clear_queue",
      "edit_followup",
      "remove_followup",
      "replace_queue"
    ];
    const mode = typeof args.mode === "string" && validModes.includes(args.mode) ? args.mode : "followup";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if ((mode === "followup" || mode === "steer" || mode === "interrupt") && !prompt) {
      return errorResult("'prompt' is required.");
    }
    const reasoningEffort = typeof args.reasoning_effort === "string" && args.reasoning_effort.trim() ? args.reasoning_effort.trim() : null;
    const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : null;
    const allowUserGatedEffort = args.allow_user_gated_effort === true;
    if (mode === "clear_queue") {
      const clearedCount = this.manager.clearPendingFollowups(job);
      const structured = {
        action: "steer",
        status: "queue_cleared",
        mode: "clear_queue",
        job_id: job.job_id,
        cleared_count: clearedCount,
        queued_count: job.pendingFollowups.length,
        queued_followups: job.queuedFollowupViews(),
        agent_names: [displayJobTitle(job)],
        target_jobs: [summarizeTargetJob(job)],
        job: job.summary()
      };
      return textResult(formatJsonText(structured), structured);
    }
    const selector = {
      followup_id: typeof args.followup_id === "string" ? args.followup_id : null,
      index: typeof args.followup_index === "number" && Number.isInteger(args.followup_index) ? args.followup_index : null
    };
    if (mode === "edit_followup") {
      const patch = {};
      if (args.prompt !== void 0) {
        if (typeof args.prompt !== "string" || !args.prompt.trim()) {
          return errorResult(
            "'prompt' must be a non-empty string when provided for edit_followup."
          );
        }
        patch.prompt = args.prompt.trim();
      }
      if (args.reasoning_effort !== void 0) {
        if (typeof args.reasoning_effort !== "string" || !args.reasoning_effort.trim()) {
          return errorResult(
            "'reasoning_effort' must be a non-empty string when provided."
          );
        }
        const effort = args.reasoning_effort.trim();
        if (!VALID_REASONING_EFFORTS.includes(effort)) {
          return errorResult(
            `Invalid reasoning_effort '${effort}'. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
          );
        }
        try {
          this.validateAdvisorSteerEffort(
            job,
            effort,
            allowUserGatedEffort || args.allow_user_gated_effort === true
          );
        } catch (error) {
          return errorResult(errorMessage(error));
        }
        patch.reasoning_effort = effort;
        patch.has_reasoning_effort = true;
      }
      if (args.label !== void 0) {
        if (typeof args.label !== "string") {
          return errorResult("'label' must be a string.");
        }
        patch.label = args.label.trim() || null;
        patch.has_label = true;
      }
      if (typeof args.allow_user_gated_effort === "boolean") {
        patch.allow_user_gated_effort = args.allow_user_gated_effort;
      }
      if (typeof args.new_index === "number") {
        patch.new_index = args.new_index;
      }
      try {
        const followup = this.manager.editPendingFollowup(
          job,
          selector,
          patch
        );
        const structured = {
          action: "steer",
          status: "queue_updated",
          mode: "edit_followup",
          job_id: job.job_id,
          followup,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews(),
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary()
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }
    if (mode === "remove_followup") {
      try {
        const removed = this.manager.removePendingFollowup(job, selector);
        const structured = {
          action: "steer",
          status: "queue_updated",
          mode: "remove_followup",
          job_id: job.job_id,
          removed_followup: removed,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews(),
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary()
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }
    if (mode === "replace_queue") {
      if (!Array.isArray(args.queue)) {
        return errorResult(
          "'queue' is required for mode='replace_queue' and must be an array."
        );
      }
      if (args.queue.length > MAX_PENDING_FOLLOWUPS) {
        return errorResult(
          `Job ${job.job_id} cannot have more than ${MAX_PENDING_FOLLOWUPS} queued follow-ups.`
        );
      }
      const items = [];
      const requestedAt = Date.now();
      for (let i = 0; i < args.queue.length; i += 1) {
        const raw = args.queue[i];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return errorResult(`queue[${i}] must be an object.`);
        }
        const record = raw;
        const itemPrompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
        if (!itemPrompt) {
          return errorResult(
            `queue[${i}].prompt must be a non-empty string.`
          );
        }
        let itemEffort = null;
        if (record.reasoning_effort !== void 0 && record.reasoning_effort !== null) {
          if (typeof record.reasoning_effort !== "string" || !record.reasoning_effort.trim()) {
            return errorResult(
              `queue[${i}].reasoning_effort must be a non-empty string when provided.`
            );
          }
          itemEffort = record.reasoning_effort.trim();
          if (!VALID_REASONING_EFFORTS.includes(itemEffort)) {
            return errorResult(
              `queue[${i}].reasoning_effort '${itemEffort}' is invalid. Expected one of: ${VALID_REASONING_EFFORTS.join(", ")}.`
            );
          }
        }
        let itemLabel = null;
        if (record.label !== void 0 && record.label !== null) {
          if (typeof record.label !== "string") {
            return errorResult(`queue[${i}].label must be a string.`);
          }
          itemLabel = record.label.trim() || null;
        }
        if (record.allow_user_gated_effort !== void 0 && typeof record.allow_user_gated_effort !== "boolean") {
          return errorResult(
            `queue[${i}].allow_user_gated_effort must be a boolean.`
          );
        }
        const itemAllow = record.allow_user_gated_effort === true;
        if (itemEffort) {
          try {
            this.validateAdvisorSteerEffort(
              job,
              itemEffort,
              itemAllow || allowUserGatedEffort
            );
          } catch (error) {
            return errorResult(errorMessage(error));
          }
        }
        let followupId;
        if (record.followup_id !== void 0) {
          if (typeof record.followup_id !== "string") {
            return errorResult(`queue[${i}].followup_id must be a string.`);
          }
          const trimmedId = record.followup_id.trim();
          if (trimmedId) followupId = trimmedId;
        }
        items.push({
          ...followupId ? { followup_id: followupId } : {},
          prompt: itemPrompt,
          reasoning_effort: itemEffort,
          label: itemLabel,
          allow_user_gated_effort: itemAllow,
          requested_at_ms: requestedAt
        });
      }
      try {
        this.manager.replacePendingFollowups(job, items);
        const structured = {
          action: "steer",
          status: "queue_updated",
          mode: "replace_queue",
          job_id: job.job_id,
          queued_count: job.pendingFollowups.length,
          queued_followups: job.queuedFollowupViews(),
          agent_names: [displayJobTitle(job)],
          target_jobs: [summarizeTargetJob(job)],
          job: job.summary()
        };
        return textResult(formatJsonText(structured), structured);
      } catch (error) {
        return errorResult(errorMessage(error));
      }
    }
    if (this.steeringJobs.has(jobId)) {
      return errorResult(
        `Job ${jobId} is already being steered; wait for steering to complete.`
      );
    }
    const sessionLockKey = job.session_id?.trim() || null;
    if (sessionLockKey && this.steeringSessions.has(sessionLockKey)) {
      return errorResult(
        `Session ${sessionLockKey} is already being steered; wait for steering to complete.`
      );
    }
    this.steeringJobs.add(jobId);
    if (sessionLockKey) this.steeringSessions.add(sessionLockKey);
    try {
      if (mode === "followup") {
        try {
          this.validateAdvisorSteerEffort(
            job,
            reasoningEffort,
            allowUserGatedEffort
          );
        } catch (error) {
          return errorResult(errorMessage(error));
        }
        if (job.status === "queued" || job.status === "running") {
          let followup;
          try {
            followup = this.manager.queueFollowup(job, {
              prompt,
              reasoning_effort: reasoningEffort,
              label,
              allow_user_gated_effort: allowUserGatedEffort,
              requested_at_ms: Date.now()
            });
          } catch (error) {
            return errorResult(errorMessage(error));
          }
          const structured = {
            action: "steer",
            status: "queued_followup",
            mode: "followup",
            job_id: job.job_id,
            followup,
            agent_names: [displayJobTitle(job)],
            target_jobs: [summarizeTargetJob(job)],
            queued_count: job.pendingFollowups.length,
            queued_followups: job.queuedFollowupViews(),
            job: job.summary()
          };
          return textResult(formatJsonText(structured), structured);
        }
        if (!job.session_id) {
          return errorResult(`Job ${job.job_id} has no session_id to resume.`);
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "followup",
          parent_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          allow_user_gated_effort: allowUserGatedEffort
        });
      }
      if (mode === "steer") {
        try {
          this.validateAdvisorSteerEffort(
            job,
            reasoningEffort,
            allowUserGatedEffort
          );
        } catch (error) {
          return errorResult(errorMessage(error));
        }
        if (job.status === "running" && job.liveTurnHandle?.supportsLiveSteer) {
          let accepted = false;
          try {
            accepted = await job.liveTurnHandle.steerLive(prompt);
          } catch {
            accepted = false;
          }
          if (accepted) {
            job.steered_live_count += 1;
            job.addEvent("status", "Live steer injected", clipText(prompt, 240));
            this.manager.persistHistorySoon();
            const structured = {
              action: "steer",
              status: "steered_live",
              mode: "steer",
              delivery: "live",
              job_id: job.job_id,
              steered_live_count: job.steered_live_count,
              queued_count: job.pendingFollowups.length,
              queued_followups: job.queuedFollowupViews(),
              agent_names: [displayJobTitle(job)],
              target_jobs: [summarizeTargetJob(job)],
              job: job.summary()
            };
            return textResult(formatJsonText(structured), structured);
          }
        }
        if (job.status === "running" || job.status === "queued") {
          let followup;
          try {
            followup = this.manager.queueFollowup(
              job,
              {
                prompt,
                reasoning_effort: reasoningEffort,
                label,
                allow_user_gated_effort: allowUserGatedEffort,
                requested_at_ms: Date.now()
              },
              { position: "front" }
            );
          } catch (error) {
            return errorResult(errorMessage(error));
          }
          const structured = {
            action: "steer",
            status: "queued_front",
            mode: "steer",
            delivery: "queued_front",
            job_id: job.job_id,
            followup,
            queued_count: job.pendingFollowups.length,
            queued_followups: job.queuedFollowupViews(),
            agent_names: [displayJobTitle(job)],
            target_jobs: [summarizeTargetJob(job)],
            job: job.summary()
          };
          return textResult(formatJsonText(structured), structured);
        }
        if (!job.session_id) {
          return errorResult(`Job ${job.job_id} has no session_id to resume.`);
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "steer",
          parent_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          allow_user_gated_effort: allowUserGatedEffort
        });
      }
      if (job.status === "queued") {
        const preserveQueue = args.preserve_queue === true;
        const existing = preserveQueue ? [...job.pendingFollowups] : [];
        this.manager.cancelJob(job, "Interrupted for steering.");
        try {
          const combinedPrompt = `${job.prompt}

[Updated Steering Instruction]
${prompt}`;
          let prep;
          if (job.intendedResumeSessionId) {
            prep = prepareResume(
              {
                prompt: combinedPrompt,
                session_id: job.intendedResumeSessionId,
                harness: job.harness_id,
                model: job.model,
                role: job.role ?? void 0,
                workdir: job.worktree ?? job.workdir ?? void 0,
                reasoning_effort: reasoningEffort ?? job.reasoning_effort ?? void 0,
                sandbox: this.fallbackSandboxForJob(job),
                label: label ?? job.label ?? void 0,
                agent_name: job.agent_name ?? void 0,
                allow_user_gated_effort: allowUserGatedEffort
              },
              this.env,
              this.manager.sessions,
              this.configStore
            );
            if (job.worktree) {
              prep.worktree = job.worktree;
              prep.cwd = job.worktree;
            } else {
              prep.worktree = null;
              prep.cwd = prep.workdir;
            }
          } else {
            prep = prepareExec(
              {
                prompt: combinedPrompt,
                harness: job.harness_id,
                model: job.model,
                role: job.role ?? void 0,
                workdir: job.worktree ?? job.workdir ?? void 0,
                reasoning_effort: reasoningEffort ?? job.reasoning_effort ?? void 0,
                sandbox: this.fallbackSandboxForJob(job),
                ...job.originWorktreeFlag ? { worktree: true } : {},
                label: label ?? job.label ?? void 0,
                agent_name: job.agent_name ?? void 0,
                allow_user_gated_effort: allowUserGatedEffort
              },
              this.env,
              this.configStore
            );
          }
          const nextJob = this.createJobFromPrep(
            prep,
            {
              conversation_id: job.conversation_id,
              conversation_title: job.conversation_title,
              role: job.role,
              agent_name: job.agent_name
            },
            { inherited: job, protectJobIds: [job.job_id] }
          );
          nextJob.pendingFollowups = existing;
          job.steered_to_job_id = nextJob.job_id;
          nextJob.steered_from_job_id = job.job_id;
          this.manager.persistHistorySoon();
          this.startInBackground(nextJob, prep);
          const structured = {
            action: "steer",
            status: "started",
            mode: "interrupt",
            interrupted_job_id: job.job_id,
            job_id: nextJob.job_id,
            job_ids: [nextJob.job_id],
            agent_names: [displayJobTitle(nextJob)],
            target_jobs: [summarizeTargetJob(nextJob)],
            job: nextJob.summary()
          };
          return textResult(formatJsonText(structured), structured);
        } catch (error) {
          return errorResult(errorMessage(error));
        }
      }
      if (job.status === "running") {
        if (!job.session_id) {
          return errorResult(
            `Job ${job.job_id} has not reported a session_id yet; wait briefly for session initialization or use mode='followup' to queue your instruction.`
          );
        }
        const preserveQueue = args.preserve_queue === true;
        const settled = await this.manager.interruptJobForSteer(
          job,
          "Interrupted for steering.",
          { preserveQueue }
        );
        const existing = preserveQueue ? job.pendingFollowups.splice(0) : [];
        job.pendingFollowups = [];
        if (this.manager.isShuttingDown()) {
          return errorResult("Server is shutting down.");
        }
        if (!settled) {
          return errorResult(
            `Job ${job.job_id} did not exit cleanly in time; refusing to resume the session while the previous process may still be running.`
          );
        }
        return this.startSteeredResume(job, {
          status: "started",
          mode: "interrupt",
          parent_job_id: job.job_id,
          interrupted_job_id: job.job_id,
          prompt,
          reasoning_effort: reasoningEffort,
          label,
          pendingFollowups: existing,
          allow_user_gated_effort: allowUserGatedEffort
        });
      }
      if (!job.session_id) {
        return errorResult(`Job ${job.job_id} has no session_id to resume.`);
      }
      return this.startSteeredResume(job, {
        status: "started",
        mode: "interrupt",
        parent_job_id: job.job_id,
        prompt,
        reasoning_effort: reasoningEffort,
        label,
        allow_user_gated_effort: allowUserGatedEffort
      });
    } finally {
      this.steeringJobs.delete(jobId);
      if (sessionLockKey) this.steeringSessions.delete(sessionLockKey);
    }
  }
  startSteeredResume(parent, options) {
    let nextJob;
    let prep;
    try {
      const resumed = this.resumeFromJob(parent, {
        prompt: options.prompt,
        reasoning_effort: options.reasoning_effort,
        label: options.label,
        allow_user_gated_effort: options.allow_user_gated_effort === true
      });
      nextJob = resumed.job;
      prep = resumed.prep;
    } catch (error) {
      return errorResult(errorMessage(error));
    }
    if (options.pendingFollowups && options.pendingFollowups.length > 0) {
      nextJob.pendingFollowups = options.pendingFollowups;
    }
    this.manager.persistHistorySoon();
    this.startInBackground(nextJob, prep);
    const structured = {
      action: "steer",
      status: options.status,
      mode: options.mode,
      parent_job_id: options.parent_job_id,
      job_id: nextJob.job_id,
      job_ids: [nextJob.job_id],
      agent_names: [displayJobTitle(nextJob)],
      target_jobs: [summarizeTargetJob(nextJob)],
      job: nextJob.summary()
    };
    if (options.interrupted_job_id) {
      structured.interrupted_job_id = options.interrupted_job_id;
    }
    return textResult(formatJsonText(structured), structured);
  }
  async waitForSyncJob(job, runPromise, inflight) {
    const signal = inflight?.controller.signal;
    if (!signal) {
      await Promise.race([runPromise, job.done]);
      return;
    }
    if (signal.aborted) return;
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve();
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([runPromise, job.done, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
  formatSyncJobResult(job) {
    const detail = job.detail();
    if (!isTerminalStatus(job.status)) {
      const text = `${formatJobBlock(job)}
Detached from host wait; worker continues running in the background (job_id: ${job.job_id}).`;
      return textResult(text, {
        job: detail,
        job_id: job.job_id,
        status: job.status,
        detached: true
      });
    }
    const result = textResult(formatJobBlock(job), {
      job: detail,
      job_id: job.job_id,
      status: job.status
    });
    if (job.status === "error" || job.status === "cancelled") {
      result.isError = true;
    }
    return result;
  }
  describeJobProgress(job) {
    const config = this.configStore.getConfig();
    const harness = config.harnesses[job.harness_id] ?? config.harnesses[job.backend];
    const backendName = (harness?.displayName ?? job.backend).replace(/\s+CLI$/i, "").trim();
    const profile = config.models.find(
      (candidate) => candidate.harness === job.harness_id && candidate.model.trim().toLowerCase() === job.model.trim().toLowerCase()
    );
    const modelLabel = profile?.label?.trim() || job.model;
    const prefix = backendName || job.backend;
    const workerLabel = job.agent_name ? `${job.agent_name} (${modelLabel})` : modelLabel.toLowerCase().startsWith(prefix.toLowerCase()) && modelLabel.includes("\xB7") ? modelLabel : `${prefix} \xB7 ${modelLabel}`;
    return `${workerLabel} \u2014 ${job.last_activity}`;
  }
  monitorJobProgress(job, progressToken) {
    let progress = 0;
    const emit = () => {
      this.emitProgressNotification(
        progressToken,
        progress,
        this.describeJobProgress(job)
      );
      progress += 1;
    };
    emit();
    const timer = setInterval(emit, 500);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      emit();
    };
  }
  async runJobSync(args, inflight) {
    const prep = prepareExec(args, this.env, this.configStore);
    const meta = this.resolveJobConversationAndRole(args, inflight);
    const job = this.createJobFromPrep(prep, meta);
    inflight?.jobs.add(job);
    const progressToken = inflight?.progressToken;
    const stopProgress = progressToken !== void 0 ? this.monitorJobProgress(job, progressToken) : void 0;
    try {
      const runPromise = this.manager.startJob(job, prep);
      await this.waitForSyncJob(job, runPromise, inflight);
      return this.formatSyncJobResult(job);
    } finally {
      stopProgress?.();
    }
  }
  resolveWaitScriptPath() {
    const moduleDir = path20.dirname(fileURLToPath2(import.meta.url));
    const candidates = [
      ...this.scriptDir ? [path20.join(this.scriptDir, "wait.mjs")] : [],
      path20.join(moduleDir, "wait.mjs"),
      path20.resolve(moduleDir, "..", "dist", "wait.mjs"),
      path20.resolve(moduleDir, "..", "..", "plugin", "bin", "wait.mjs")
    ];
    for (const candidate of candidates) {
      if (fs18.existsSync(candidate)) return candidate;
    }
    return null;
  }
  buildWaitCommand(jobIds, mode = "all") {
    if (!this.liveSignals || jobIds.length === 0) return null;
    const waitScript = this.resolveWaitScriptPath();
    if (!waitScript) return null;
    const safeScript = waitScript.replace(/"/g, '\\"');
    const safeDir = this.liveSignals.dir.replace(/"/g, '\\"');
    return `node "${safeScript}" --dir "${safeDir}" --mode ${mode} ${jobIds.join(" ")}`;
  }
  startJobAsync(args, inflight) {
    const prep = prepareExec(args, this.env, this.configStore);
    const meta = this.resolveJobConversationAndRole(args, inflight);
    const job = this.createJobFromPrep(prep, meta);
    const summary = job.summary();
    const summaryRecord = summary;
    void this.manager.startJob(job, prep).catch(() => {
    });
    const waitCommand = this.buildWaitCommand([job.job_id], "all");
    const text = `Started job ${job.job_id} (${job.backend} \xB7 ${job.model}).
${formatJsonText(summary)}`;
    const structured = {
      job: summaryRecord,
      job_id: job.job_id,
      job_ids: [job.job_id]
    };
    if (waitCommand) structured.wait_command = waitCommand;
    return textResult(text, structured);
  }
  buildResumePrepAndMeta(args, inflight) {
    const rawSessionId = typeof args.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : null;
    if (rawSessionId) {
      if (this.steeringSessions.has(rawSessionId)) {
        throw new Error(
          `Session ${rawSessionId} is currently being steered; wait for steering to complete.`
        );
      }
      const active = this.findActiveJobForSession(rawSessionId);
      if (active) {
        throw new Error(
          `Session ${rawSessionId} already has an active job (${active.job_id}); wait for it to finish or use SteerTask.`
        );
      }
    }
    const prior = this.findLatestJobForSession(rawSessionId);
    if (prior?.originWorktreeFlag && !prior.worktree && !(typeof args.workdir === "string" && args.workdir.trim())) {
      throw new Error(
        `Refusing to resume job ${prior.job_id}: its isolated worktree was removed. Pass an explicit workdir to resume instead of running directly in the main repository.`
      );
    }
    const enrichedArgs = { ...args };
    if (prior) {
      if ((!enrichedArgs.harness || typeof enrichedArgs.harness !== "string" || !enrichedArgs.harness.trim()) && (!enrichedArgs.model || typeof enrichedArgs.model !== "string" || !enrichedArgs.model.trim())) {
        enrichedArgs.harness = prior.harness_id;
        enrichedArgs.model = prior.model;
      }
      if ((!enrichedArgs.sandbox || typeof enrichedArgs.sandbox !== "string" || !enrichedArgs.sandbox.trim()) && prior.originSandbox) {
        enrichedArgs.sandbox = prior.originSandbox;
      }
      if ((!enrichedArgs.workdir || typeof enrichedArgs.workdir !== "string" || !enrichedArgs.workdir.trim()) && (prior.worktree || prior.workdir)) {
        enrichedArgs.workdir = prior.worktree ?? prior.workdir ?? void 0;
      }
    }
    const prep = prepareResume(
      enrichedArgs,
      this.env,
      this.manager.sessions,
      this.configStore
    );
    if (!rawSessionId) {
      const activeHarnessJob = [...this.manager.jobs.values()].find(
        (job) => (job.status === "queued" || job.status === "running") && job.harness_id === prep.harness_id
      );
      if (activeHarnessJob) {
        throw new Error(
          `Harness '${prep.harness_id}' already has an active job (${activeHarnessJob.job_id}); wait for it to finish or pass an explicit session_id.`
        );
      }
    }
    const explicitWorkdir = typeof args.workdir === "string" && args.workdir.trim() ? args.workdir.trim() : null;
    if (prior?.worktree) {
      if (!explicitWorkdir) {
        prep.worktree = prior.worktree;
      } else if (normalizeContainmentPath(path20.resolve(explicitWorkdir)) !== normalizeContainmentPath(path20.resolve(prior.worktree))) {
        prep.worktree = null;
      } else {
        prep.worktree = prior.worktree;
      }
    } else if (prior && !prior.worktree) {
      prep.worktree = null;
    }
    const meta = this.resolveJobConversationAndRole(args, inflight, prior);
    return { prep, meta, prior };
  }
  startResumeAsync(args, inflight) {
    const { prep, meta, prior } = this.buildResumePrepAndMeta(args, inflight);
    const job = this.createJobFromPrep(prep, meta, {
      inherited: prior,
      protectJobIds: prior ? [prior.job_id] : void 0
    });
    if (prior?.worktree && !args.workdir) {
      job.worktree = prior.worktree;
    }
    const summary = job.summary();
    const summaryRecord = summary;
    void this.manager.startJob(job, prep).catch(() => {
    });
    const waitCommand = this.buildWaitCommand([job.job_id], "all");
    const text = `Started resumed job ${displayJobTitle(job)} (${job.job_id} \xB7 ${job.backend} \xB7 ${job.model}).
${formatJsonText(summary)}`;
    const structured = {
      job: summaryRecord,
      job_id: job.job_id,
      job_ids: [job.job_id]
    };
    if (waitCommand) structured.wait_command = waitCommand;
    return textResult(text, structured);
  }
  async resumeJobSync(args, inflight) {
    const { prep, meta, prior } = this.buildResumePrepAndMeta(args, inflight);
    const job = this.createJobFromPrep(prep, meta, {
      inherited: prior,
      protectJobIds: prior ? [prior.job_id] : void 0
    });
    if (prior?.worktree && !args.workdir) {
      job.worktree = prior.worktree;
    }
    inflight?.jobs.add(job);
    const progressToken = inflight?.progressToken;
    const stopProgress = progressToken !== void 0 ? this.monitorJobProgress(job, progressToken) : void 0;
    try {
      const runPromise = this.manager.startJob(job, prep);
      await this.waitForSyncJob(job, runPromise, inflight);
      return this.formatSyncJobResult(job);
    } finally {
      stopProgress?.();
    }
  }
  monitorWaitProgress(jobs, progressToken, missingCount = 0) {
    const total = jobs.length;
    let lastEmitAt = 0;
    let lastSignature = "";
    const missingSuffix = missingCount > 0 ? ` (${missingCount} not found)` : "";
    const snapshot = () => {
      const doneCount = jobs.filter((job) => isTerminalStatus(job.status)).length;
      const active = jobs.filter((job) => !isTerminalStatus(job.status));
      const latest = active.slice().sort((a, b) => b.last_event_at_ms - a.last_event_at_ms)[0];
      const names = jobs.map((job) => displayJobTitle(job));
      const targetLabel = names.length === 1 ? names[0] : names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
      const base = `Waiting for ${targetLabel} (${doneCount}/${total} done)${missingSuffix}`;
      const message = latest ? `${base} \u2014 ${latest.last_activity}` : base;
      const signature = jobs.map(
        (job) => `${job.job_id}:${job.status}:${job.last_event_at_ms}:${job.lastSeq}:${job.last_activity}`
      ).join("|");
      return { doneCount, message, signature };
    };
    const emit = (force) => {
      const state = snapshot();
      const now = Date.now();
      if (!force && state.signature === lastSignature) return;
      if (!force && now - lastEmitAt < 500) return;
      this.emitProgressNotification(
        progressToken,
        state.doneCount,
        state.message,
        total
      );
      lastSignature = state.signature;
      lastEmitAt = now;
    };
    emit(true);
    const timer = setInterval(() => emit(false), 250);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      emit(true);
    };
  }
  async waitForJobs(args, signal, progressToken) {
    const jobIds = Array.isArray(args.job_ids) ? args.job_ids : [];
    const rawTimeout = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 150;
    const timeoutSeconds = Math.min(
      MAX_TIMEOUT_SECONDS,
      Math.max(1, Math.floor(rawTimeout))
    );
    const mode = args.mode === "any" ? "any" : "all";
    const found = [];
    const missingIds = [];
    const blocks = [];
    for (const id of jobIds) {
      const job = this.manager.get(id);
      if (job) {
        found.push(job);
      } else {
        missingIds.push(id);
        blocks.push(`Job ${id}: not found.`);
      }
    }
    if (jobIds.length > 0 && found.length === 0) {
      const structured2 = {
        action: "wait",
        jobs: [],
        agent_names: [],
        target_jobs: [],
        timed_out: false,
        no_matches: true,
        missing_ids: missingIds,
        mode,
        completed_ids: [],
        active_ids: []
      };
      const res = textResult(blocks.join("\n\n"), structured2);
      res.isError = true;
      return res;
    }
    const missingCount = jobIds.length - found.length;
    const stopProgress = progressToken !== void 0 && found.length > 0 ? this.monitorWaitProgress(found, progressToken, missingCount) : void 0;
    let outcome;
    try {
      outcome = await waitForJobsDone(
        found,
        timeoutSeconds * 1e3,
        signal,
        mode
      );
    } finally {
      stopProgress?.();
    }
    const timedOut = outcome === "timeout";
    const cancelled = outcome === "cancelled";
    const completedIds = found.filter((job) => isTerminalStatus(job.status)).map((job) => job.job_id);
    const activeIds = found.filter((job) => !isTerminalStatus(job.status)).map((job) => job.job_id);
    const summaries = [];
    for (const job of found) {
      if (mode === "any" && !timedOut && !cancelled && !isTerminalStatus(job.status)) {
        const title = job.label ? `${job.label} (${job.job_id})` : job.job_id;
        blocks.push(
          `Job ${title} [${job.status}] is still active \u2014 ${job.last_activity}`
        );
      } else {
        blocks.push(formatJobBlock(job));
      }
      summaries.push(job.summary());
    }
    if (timedOut) {
      const stillActive = found.filter((job) => !isTerminalStatus(job.status));
      if (stillActive.length > 0) {
        blocks.push(
          `Timed out after ${timeoutSeconds}s; still running: ${stillActive.map((job) => job.job_id).join(", ")}`
        );
      }
    } else if (cancelled) {
      blocks.push("Wait cancelled by client.");
    }
    if (blocks.length === 0) blocks.push("No jobs matched.");
    const structured = {
      action: "wait",
      jobs: summaries,
      agent_names: found.map((job) => displayJobTitle(job)),
      target_jobs: found.map((job) => summarizeTargetJob(job)),
      timed_out: timedOut,
      mode,
      completed_ids: completedIds,
      active_ids: activeIds
    };
    if (missingIds.length > 0) structured.missing_ids = missingIds;
    if (cancelled) structured.cancelled = true;
    if (timedOut && activeIds.length > 0) {
      const waitCommand = this.buildWaitCommand(activeIds, mode);
      if (waitCommand) structured.wait_command = waitCommand;
    }
    return textResult(blocks.join("\n\n"), structured);
  }
  jobStatus(args) {
    const ids = Array.isArray(args.job_ids) ? args.job_ids : null;
    const rawTail = typeof args.tail_events === "number" && Number.isInteger(args.tail_events) ? args.tail_events : 0;
    const tailEvents = rawTail > 0 ? Math.min(50, Math.max(1, rawTail)) : 0;
    this.currentConfig();
    const secrets = this.collectActiveSecrets();
    const withRecentEvents = (job, summary) => {
      const queuedViews = job.queuedFollowupViews();
      const redactedQueued = secrets.length > 0 ? queuedViews.map((item) => ({
        ...item,
        prompt: redactTextSecrets(item.prompt, secrets),
        ...item.label ? { label: redactTextSecrets(item.label, secrets) } : {}
      })) : queuedViews;
      const baseSummary = {
        ...summary,
        ...redactedQueued.length > 0 ? { queued_followups: redactedQueued } : {}
      };
      if (tailEvents <= 0) return baseSummary;
      const redactedSummary = { ...baseSummary };
      for (const [key, value] of Object.entries(redactedSummary)) {
        if (typeof value === "string") {
          redactedSummary[key] = redactTextSecrets(value, secrets);
        }
      }
      const liveTail = isTerminalStatus(job.status) ? this.resolveLiveJobTranscript(job)?.events : void 0;
      const recent = (liveTail ?? job.events).slice(-tailEvents).map((event) => ({
        seq: event.seq,
        ts_ms: event.ts_ms,
        kind: event.kind,
        title: redactTextSecrets(event.title, secrets),
        text: clipWithEllipsis(
          redactTextSecrets(event.text ?? "", secrets),
          400
        ),
        ...event.raw_line !== void 0 ? { raw_line: event.raw_line } : {}
      }));
      return {
        ...redactedSummary,
        recent_events: recent
      };
    };
    if (!ids) {
      const summaries = this.manager.listSummaries();
      const matchedJobs2 = [];
      const jobs2 = summaries.map((summary) => {
        const job = this.manager.get(summary.job_id);
        if (job) matchedJobs2.push(job);
        return job ? withRecentEvents(job, summary) : summary;
      });
      return textResult(formatJsonText(jobs2), {
        action: "check",
        jobs: jobs2,
        agent_names: matchedJobs2.slice(0, 6).map((job) => displayJobTitle(job)),
        target_jobs: matchedJobs2.slice(0, 6).map((job) => summarizeTargetJob(job))
      });
    }
    const jobs = [];
    const matchedJobs = [];
    const missing = [];
    for (const id of ids) {
      const job = this.manager.get(id);
      if (job) {
        matchedJobs.push(job);
        jobs.push(withRecentEvents(job, job.summary()));
      } else {
        missing.push(id);
      }
    }
    const structured = {
      action: "check",
      jobs,
      agent_names: matchedJobs.map((job) => displayJobTitle(job)),
      target_jobs: matchedJobs.map((job) => summarizeTargetJob(job))
    };
    if (missing.length > 0) structured.missing = missing;
    const text = missing.length > 0 ? `${formatJsonText(jobs)}
Missing job ids: ${missing.join(", ")}` : formatJsonText(jobs);
    return textResult(text, structured);
  }
  cancelJobs(args) {
    const rawIds = [];
    if (typeof args.job_id === "string") rawIds.push(args.job_id);
    if (Array.isArray(args.job_ids)) {
      for (const entry of args.job_ids) {
        if (typeof entry === "string") rawIds.push(entry);
      }
    }
    const jobIds = [];
    const seen = /* @__PURE__ */ new Set();
    for (const raw of rawIds) {
      const id = raw.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      jobIds.push(id);
    }
    if (jobIds.length === 0) {
      return errorResult("Provide 'job_id' or a non-empty 'job_ids' array.");
    }
    const rawReason = typeof args.reason === "string" ? args.reason.trim() : "";
    const reason = rawReason ? rawReason.slice(0, 200) : "Cancelled by orchestrator.";
    const results = [];
    const matchedJobs = [];
    const missing = [];
    const lines = [];
    for (const id of jobIds) {
      const job = this.manager.get(id);
      if (!job) {
        missing.push(id);
        continue;
      }
      matchedJobs.push(job);
      const outcome = this.manager.cancelJob(job, reason);
      const name = displayJobTitle(job);
      results.push({
        job_id: id,
        agent_name: name,
        cancelled: outcome.cancelled,
        status: outcome.status
      });
      lines.push(
        outcome.cancelled ? `Cancelled ${name} (${id}).` : `${name} (${id}) is already ${outcome.status}.`
      );
    }
    if (missing.length > 0) {
      lines.push(`Missing job ids: ${missing.join(", ")}`);
    }
    const cancelledCount = results.filter((entry) => entry.cancelled).length;
    const structured = {
      action: "cancel",
      results,
      agent_names: matchedJobs.map((job) => displayJobTitle(job)),
      target_jobs: matchedJobs.map((job) => summarizeTargetJob(job)),
      cancelled_count: cancelledCount
    };
    if (missing.length > 0) structured.missing = missing;
    return textResult(lines.join("\n"), structured);
  }
  resolveLiveJobTranscript(job) {
    if (!isTerminalStatus(job.status)) return null;
    if (!job.session_id || !job.session_id.trim()) return null;
    try {
      const location = this.locateJobCliTranscript(job);
      if (!location || !location.capabilities.read) return null;
      const read = readCliTranscript(location, {
        env: { ...this.env, ...this.currentConfig().harnesses[job.harness_id]?.env ?? {} },
        cwd: job.worktree ?? job.workdir
      });
      return redactValueSecrets(read, this.configuredSecretValues());
    } catch {
      return null;
    }
  }
  pluginTranscriptInfo(job) {
    return {
      source: "plugin",
      path: null,
      version: null,
      capabilities: getBackendTranscriptCapabilities(job.backend),
      raw_line_count: 0,
      has_trailing_error: false,
      first_trailing_error_line: null,
      rewind_points: []
    };
  }
  appGetJob(args) {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    const sinceSeq = typeof args.since_seq === "number" && Number.isFinite(args.since_seq) ? Math.max(0, args.since_seq) : 0;
    const beforeSeq = typeof args.before_seq === "number" && Number.isFinite(args.before_seq) && args.before_seq > 0 ? Math.floor(args.before_seq) : null;
    const explicitLimit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0 ? Math.min(300, Math.max(1, Math.floor(args.limit))) : null;
    const live = this.resolveLiveJobTranscript(job);
    if (live) {
      const resetEvents = typeof args.known_version === "string" && args.known_version !== live.version;
      const page2 = paginateEventsForMonitor(live.events, {
        sinceSeq,
        beforeSeq,
        limit: explicitLimit,
        resetEvents,
        isCli: true
      });
      const detail = job.detail();
      detail.event_count = live.events.length;
      if (live.final_output !== null || !live.has_trailing_error) {
        detail.final_output = live.final_output;
      }
      if (live.last_activity) detail.last_activity = live.last_activity;
      detail.error = live.has_trailing_error ? live.last_error : job.status === "error" && !live.has_trailing_error ? null : job.error;
      const transcript2 = transcriptInfoFromRead(live);
      const structured2 = {
        job: detail,
        events: page2.events,
        next_seq: live.events.length,
        total_events: page2.total_events,
        earliest_seq: page2.earliest_seq,
        latest_seq: page2.latest_seq,
        has_more_before: page2.has_more_before,
        transcript: transcript2,
        reset_events: resetEvents
      };
      return textResult(formatJsonText(structured2), structured2);
    }
    const page = paginateEventsForMonitor(job.events, {
      sinceSeq,
      beforeSeq,
      limit: explicitLimit,
      resetEvents: false,
      isCli: false
    });
    const transcript = this.pluginTranscriptInfo(job);
    const structured = {
      job: job.detail(),
      events: page.events,
      next_seq: job.lastSeq,
      total_events: page.total_events,
      earliest_seq: page.earliest_seq,
      latest_seq: page.latest_seq,
      has_more_before: page.has_more_before,
      transcript,
      reset_events: false
    };
    return textResult(formatJsonText(structured), structured);
  }
  resolveSessionOperationContext(args) {
    const config = this.currentConfig();
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    let job = jobId ? this.manager.get(jobId) : void 0;
    if (jobId && !job) throw new Error(`Job not found: ${jobId}`);
    const explicitSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    const sessionId = explicitSessionId || job?.session_id || "";
    if (!sessionId) throw new Error("Provide 'job_id' (with a session) or a non-empty 'session_id'.");
    const harnessArg = typeof args.harness === "string" && args.harness.trim() ? args.harness.trim() : "";
    const backendArg = typeof args.backend === "string" && args.backend.trim() ? args.backend.trim() : "";
    if (!job && explicitSessionId) {
      const candidates = [...this.manager.jobs.values()].filter((candidate) => candidate.session_id === explicitSessionId).sort((a, b) => b.started_at_ms - a.started_at_ms);
      job = candidates.find(
        (candidate) => (!harnessArg || candidate.harness_id === harnessArg) && (!backendArg || candidate.backend === backendArg || candidate.harness_id === backendArg)
      ) ?? candidates[0];
    }
    const sessionRecord = this.manager.sessions.get(sessionId);
    const harnessId = harnessArg || job?.harness_id || sessionRecord?.harness_id || backendArg || sessionRecord?.backend || "";
    const harnessCfg = harnessId ? config.harnesses[harnessId] : void 0;
    const explicitBackendHarnessCfg = backendArg ? config.harnesses[backendArg] : void 0;
    const backend = backendArg && !explicitBackendHarnessCfg ? backendArg : explicitBackendHarnessCfg?.type || harnessCfg?.type || job?.backend || sessionRecord?.backend || "";
    if (!backend) throw new Error("'backend' (or a tracked job_id/session_id with routing) is required.");
    const effectiveHarnessId = harnessCfg ? harnessId : job?.harness_id || harnessCfg?.id || backend;
    const env = {
      ...this.env,
      ...harnessCfg?.env ?? {},
      ...config.harnesses[effectiveHarnessId]?.env ?? {}
    };
    const explicitWorkdir = typeof args.workdir === "string" && args.workdir.trim() ? args.workdir.trim() : null;
    return {
      sessionId,
      backend,
      harnessId: effectiveHarnessId,
      job,
      env,
      workdir: explicitWorkdir ?? job?.worktree ?? job?.workdir ?? null
    };
  }
  assertSessionNotActive(sessionId) {
    for (const candidate of this.manager.jobs.values()) {
      const active = !isTerminalStatus(candidate.status) || this.manager.isJobActive(candidate.job_id);
      if (active && (candidate.session_id === sessionId || candidate.intendedResumeSessionId === sessionId)) {
        throw new Error(
          `Session ${sessionId} is in use by active job ${candidate.job_id} (${candidate.status}); wait for it to finish or cancel it first.`
        );
      }
    }
  }
  async appRewindSession(args) {
    const ctx = this.resolveSessionOperationContext(args);
    this.assertSessionNotActive(ctx.sessionId);
    const harnessIds = [...new Set([
      ctx.harnessId,
      ctx.backend,
      ctx.job?.harness_id ?? "",
      typeof args.harness === "string" ? args.harness : ""
    ].filter(Boolean))];
    await Promise.all(
      harnessIds.map(
        (id) => this.manager.sessionPool.evict(id, ctx.sessionId).catch(() => void 0)
      )
    );
    const mode = typeof args.mode === "string" ? args.mode : void 0;
    const rewound = rewindCliSession(ctx.backend, ctx.sessionId, {
      env: ctx.env,
      cwd: ctx.workdir,
      workdir: ctx.workdir,
      ...mode ? { mode } : {},
      ...typeof args.to_line === "number" ? { to_line: args.to_line } : {},
      ...typeof args.to_seq === "number" ? { to_seq: args.to_seq } : {},
      ...typeof args.drop_turns === "number" ? { drop_turns: args.drop_turns } : {},
      backupDir: path20.join(this.configStore.dataDir, "session-backups")
    });
    for (const candidate of this.manager.jobs.values()) {
      if (candidate.session_id !== ctx.sessionId) continue;
      if (!isTerminalStatus(candidate.status)) continue;
      candidate.error = rewound.has_trailing_error ? rewound.last_error : null;
      if (rewound.final_output !== null || !rewound.has_trailing_error) {
        candidate.final_output = rewound.final_output;
      }
      if (rewound.last_activity) candidate.last_activity = rewound.last_activity;
    }
    this.manager.persistHistorySoon();
    this.manager.flushHistory();
    const structured = {
      ...rewound,
      job_id: ctx.job?.job_id ?? null
    };
    return textResult(
      `Rewound ${ctx.backend} session ${ctx.sessionId} from ${rewound.lines_before} to ${rewound.lines_after} lines (backup: ${rewound.backup_path}).`,
      structured
    );
  }
  async appDeleteSession(args) {
    const jobIdArg = typeof args.job_id === "string" ? args.job_id.trim() : "";
    const explicitSessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
    let targetJob;
    if (jobIdArg) {
      targetJob = this.manager.get(jobIdArg);
      if (!targetJob) throw new Error(`Job not found: ${jobIdArg}`);
    }
    if (targetJob && (!isTerminalStatus(targetJob.status) || this.manager.isJobActive(targetJob.job_id))) {
      throw new Error(
        `Refusing to delete session: target is active job ${targetJob.job_id} (${targetJob.status}); wait for it to finish or cancel it first.`
      );
    }
    const sessionId = explicitSessionId || targetJob?.session_id || "";
    let backend = typeof args.backend === "string" ? args.backend.trim() : "";
    let cliDeleted = false;
    let deletedPaths = [];
    if (sessionId) {
      if (!isValidTranscriptSessionId(sessionId)) {
        throw new Error("Invalid or unsafe session_id for native transcript deletion.");
      }
      this.assertSessionNotActive(sessionId);
      let ctx = null;
      try {
        ctx = this.resolveSessionOperationContext({ ...args, session_id: sessionId });
      } catch (error) {
        if (args.delete_cli_files !== false) throw error;
      }
      const sessionRecord = this.manager.sessions.get(sessionId);
      if (ctx) {
        backend = ctx.backend || backend;
        const harnessIds = [...new Set([
          ctx.harnessId,
          ctx.backend,
          ctx.job?.harness_id ?? "",
          targetJob?.harness_id ?? "",
          sessionRecord?.harness_id ?? "",
          typeof args.harness === "string" ? args.harness : ""
        ].filter(Boolean))];
        await Promise.all(
          harnessIds.map(
            (id) => this.manager.sessionPool.evict(id, sessionId).catch(() => void 0)
          )
        );
      }
      if (args.delete_cli_files !== false) {
        const env = ctx?.env ?? { ...this.env };
        const workdir = ctx?.workdir ?? (typeof args.workdir === "string" && args.workdir.trim() ? args.workdir.trim() : targetJob?.worktree ?? targetJob?.workdir ?? null);
        const deleteBackend = ctx?.backend || backend;
        if (!deleteBackend) throw new Error("'backend' is required to delete native CLI session files.");
        const deleted = deleteCliSession(deleteBackend, sessionId, {
          env,
          cwd: workdir,
          workdir
        });
        cliDeleted = deleted.cli_deleted;
        deletedPaths = deleted.deleted_paths;
        backend = deleted.backend || backend;
      }
    } else {
      backend = backend || targetJob?.backend || "";
    }
    const targetJobIds = [];
    if (sessionId) {
      for (const candidate of this.manager.jobs.values()) {
        if (candidate.session_id !== sessionId) continue;
        if (!isTerminalStatus(candidate.status) || this.manager.isJobActive(candidate.job_id)) continue;
        targetJobIds.push(candidate.job_id);
      }
    } else if (targetJob) {
      targetJobIds.push(targetJob.job_id);
    }
    const removedJobIds = this.manager.deleteJobs(targetJobIds);
    const liveDir = this.liveSignals?.dir ?? path20.join(this.configStore.dataDir, LIVE_SIGNALS_DIRNAME);
    for (const removedId of removedJobIds) {
      try {
        fs18.rmSync(path20.join(liveDir, `${removedId}.json`), { force: true });
      } catch {
      }
    }
    if (sessionId) this.manager.sessions.delete(sessionId);
    const structured = {
      ok: true,
      backend,
      session_id: sessionId || null,
      removed_job_ids: removedJobIds,
      cli_deleted: cliDeleted,
      deleted_paths: deletedPaths
    };
    const summaryLabel = sessionId || targetJob?.job_id || "session";
    return textResult(
      `Deleted session ${summaryLabel}: removed ${removedJobIds.length} tracked job(s), native_cli_deleted=${cliDeleted}.
${formatJsonText(structured)}`,
      structured
    );
  }
  async appForkSession(args, isAppTool, inflight) {
    const ctx = this.resolveSessionOperationContext(args);
    const forked = forkCliSession(ctx.backend, ctx.sessionId, {
      env: ctx.env,
      cwd: ctx.workdir,
      workdir: ctx.workdir,
      ...typeof args.before_error === "boolean" ? { before_error: args.before_error } : {},
      ...typeof args.to_line === "number" ? { to_line: args.to_line } : {},
      ...typeof args.to_seq === "number" ? { to_seq: args.to_seq } : {}
    });
    const newSessionId = forked.new_session_id;
    const config = this.currentConfig();
    const sessionRecord = this.manager.sessions.get(ctx.sessionId);
    const source = ctx.job;
    const backend = source?.backend ?? ctx.backend;
    const harnessId = source?.harness_id || ctx.harnessId || backend;
    const defaultModel = config.models.find((profile) => profile.harness === harnessId)?.model ?? "";
    const model = source?.model || sessionRecord?.model || defaultModel;
    const sandbox = source?.originSandbox ?? sessionRecord?.sandbox ?? void 0;
    this.manager.sessions.set(newSessionId, {
      backend,
      model,
      harness_id: harnessId,
      reasoning_effort: source?.reasoning_effort ?? sessionRecord?.reasoning_effort ?? null,
      sandbox,
      role: source?.role ?? sessionRecord?.role ?? null,
      worktree: source?.worktree ?? sessionRecord?.worktree ?? null,
      origin_worktree: source?.originWorktreeFlag ?? sessionRecord?.origin_worktree,
      agent_name: source?.agent_name ?? sessionRecord?.agent_name ?? null,
      conversation_id: source?.conversation_id ?? sessionRecord?.conversation_id ?? null,
      conversation_title: source?.conversation_title ?? sessionRecord?.conversation_title ?? null
    });
    const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : source?.label ? `${source.label} (Fork)` : "Forked session";
    const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt.trim() : null;
    if (prompt) {
      const resumeArgs = {
        prompt,
        session_id: newSessionId,
        harness: harnessId,
        label
      };
      if (model) resumeArgs.model = model;
      if (sandbox) resumeArgs.sandbox = sandbox;
      if (ctx.workdir) resumeArgs.workdir = ctx.workdir;
      if (source?.reasoning_effort) resumeArgs.reasoning_effort = source.reasoning_effort;
      if (source?.conversation_id) resumeArgs.conversation_id = source.conversation_id;
      if (source?.conversation_title) resumeArgs.conversation_title = source.conversation_title;
      const runResult = !isAppTool && args.async === false ? await this.resumeJobSync(resumeArgs, inflight) : this.startResumeAsync(resumeArgs, inflight);
      const dispatchedJobId = typeof runResult.structuredContent?.job_id === "string" ? runResult.structuredContent.job_id : this.findLatestJobForSession(newSessionId)?.job_id ?? null;
      const structured2 = {
        ...runResult.structuredContent ?? {},
        ok: true,
        backend: forked.backend,
        source_session_id: forked.source_session_id,
        new_session_id: newSessionId,
        path: forked.path,
        source_path: forked.source_path,
        lines_copied: forked.lines_copied,
        transcript: forked.transcript,
        job_id: dispatchedJobId,
        forked_job_id: dispatchedJobId
      };
      return textResult(
        `Forked session ${ctx.sessionId} -> ${newSessionId}${dispatchedJobId ? ` (job ${dispatchedJobId})` : ""}.
${formatJsonText({ new_session_id: newSessionId, job_id: dispatchedJobId })}`,
        structured2
      );
    }
    const placeholder = this.manager.createJob(
      {
        prompt: label,
        label,
        backend,
        harness_id: harnessId,
        model,
        reasoning_effort: source?.reasoning_effort ?? sessionRecord?.reasoning_effort ?? null,
        workdir: source?.workdir ?? ctx.workdir,
        worktree: source?.worktree ?? null,
        originSandbox: sandbox,
        effectiveSandbox: source?.effectiveSandbox ?? sandbox,
        originWorktreeFlag: source?.originWorktreeFlag ?? false,
        intendedResumeSessionId: newSessionId,
        conversation_id: source?.conversation_id ?? sessionRecord?.conversation_id ?? null,
        conversation_title: source?.conversation_title ?? sessionRecord?.conversation_title ?? null,
        role: source?.role ?? sessionRecord?.role ?? null,
        agent_name: source?.agent_name ?? sessionRecord?.agent_name ?? null
      },
      source ? { protectJobIds: [source.job_id] } : void 0
    );
    placeholder.steered_from_job_id = source?.job_id ?? null;
    placeholder.setSessionId(newSessionId);
    placeholder.status = "done";
    placeholder.finished_at_ms = Date.now();
    placeholder.resolveDone();
    this.manager.sessions.set(newSessionId, {
      backend,
      model,
      harness_id: harnessId,
      reasoning_effort: placeholder.reasoning_effort,
      sandbox,
      role: placeholder.role,
      worktree: placeholder.worktree,
      origin_worktree: placeholder.originWorktreeFlag,
      agent_name: placeholder.agent_name,
      conversation_id: placeholder.conversation_id,
      conversation_title: placeholder.conversation_title
    });
    this.manager.persistHistorySoon();
    const structured = {
      ok: true,
      backend: forked.backend,
      source_session_id: forked.source_session_id,
      new_session_id: newSessionId,
      path: forked.path,
      source_path: forked.source_path,
      lines_copied: forked.lines_copied,
      transcript: forked.transcript,
      job_id: placeholder.job_id,
      forked_job_id: placeholder.job_id,
      job: placeholder.summary()
    };
    return textResult(
      `Forked session ${ctx.sessionId} -> ${newSessionId} (${placeholder.job_id}).`,
      structured
    );
  }
  appCancelJob(args) {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    const outcome = this.manager.cancelJob(job);
    const structured = {
      job_id: jobId,
      cancelled: outcome.cancelled,
      status: outcome.status
    };
    const text = outcome.cancelled ? `Cancelled job ${jobId}.` : `Job ${jobId} is already ${outcome.status}.`;
    return textResult(text, structured);
  }
  appClearFinished() {
    const removed = this.manager.clearFinished();
    const structured = { removed };
    return textResult(`Cleared ${removed} finished job(s).`, structured);
  }
  openMonitor() {
    const jobs = this.manager.listSummaries();
    const structured = {
      jobs,
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq
    };
    return textResult(formatJsonText(structured), structured);
  }
  appListJobs() {
    const jobs = this.manager.listSummaries();
    const structured = {
      jobs,
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq
    };
    return textResult(formatJsonText(structured), structured);
  }
  appUsageAnalytics(args) {
    const range = typeof args.range === "string" && args.range.trim() ? args.range.trim() : "all";
    const conversationId = typeof args.conversation_id === "string" && args.conversation_id.trim() ? args.conversation_id.trim() : void 0;
    const analytics = computeUsageAnalytics(
      [...this.manager.jobs.values()],
      {
        range,
        conversation_id: conversationId,
        now_ms: this.manager.nowMs()
      }
    );
    return textResult(formatJsonText(analytics), analytics);
  }
  appSelectJob(args) {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) {
      return errorResult("'job_id' is required.");
    }
    this.focusJobId = jobId;
    this.focusSeq += 1;
    const structured = {
      ok: true,
      focus_job_id: this.focusJobId,
      focus_seq: this.focusSeq
    };
    return textResult(formatJsonText(structured), structured);
  }
  workerListHarnesses() {
    const config = this.currentConfig();
    const enabledHarnessIds = new Set(
      Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => harness.id)
    );
    const harnesses = Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => ({
      id: harness.id,
      type: harness.type,
      displayName: harness.displayName,
      enabled: harness.enabled
    }));
    const models = config.models.filter((profile) => enabledHarnessIds.has(profile.harness)).map((profile) => ({
      id: profile.id,
      label: profile.label,
      harness: profile.harness,
      model: profile.model,
      aliases: profile.aliases ?? [],
      role: profile.role,
      supportedEfforts: profile.supportedEfforts ?? [],
      defaultEffort: profile.defaultEffort ?? null,
      userGatedEfforts: profile.userGatedEfforts ?? []
    }));
    const activeFallback = (profileId) => {
      const id = profileId?.trim();
      if (!id) return null;
      const profile = config.models.find((entry) => entry.id === id);
      if (!profile || !enabledHarnessIds.has(profile.harness)) return null;
      return id;
    };
    const activeDefaultProfile = (profileId, role) => {
      const id = profileId?.trim();
      if (id) {
        const profile = config.models.find((entry) => entry.id === id);
        if (profile && enabledHarnessIds.has(profile.harness)) return profile.id;
      }
      const fallback = config.models.find(
        (entry) => enabledHarnessIds.has(entry.harness) && (entry.role === role || entry.role === "both")
      );
      return fallback?.id ?? null;
    };
    const structured = {
      harnesses,
      models,
      defaultExecutionProfile: activeDefaultProfile(
        config.defaultExecutionProfile,
        "execution"
      ),
      defaultAdvisorProfile: activeDefaultProfile(
        config.defaultAdvisorProfile,
        "advisor"
      ),
      defaultSandbox: config.defaultSandbox ?? "workspace-write",
      fallbackExecutionProfile: activeFallback(config.fallbackExecutionProfile),
      fallbackAdvisorProfile: activeFallback(config.fallbackAdvisorProfile),
      policy: config.policy,
      maxWorkers: config.maxWorkers,
      ...this.resolveWaitScriptPath() ? { wait_script: this.resolveWaitScriptPath() } : {},
      ...this.liveSignals ? { live_dir: this.liveSignals.dir } : {}
    };
    return textResult(formatJsonText(structured), structured);
  }
  maskConfigForResponse(config) {
    const masked = maskConfigEnvSecrets(config);
    const secrets = this.collectActiveSecrets();
    if (secrets.length === 0) return masked;
    for (const harness of Object.values(masked.harnesses)) {
      if (!Array.isArray(harness.extraArgs)) continue;
      harness.extraArgs = harness.extraArgs.map(
        (arg, index) => typeof arg === "string" && secrets.some((secret) => secret.length > 0 && arg.includes(secret)) ? `${MASKED_ENV_VALUE}#${index}` : arg
      );
    }
    return masked;
  }
  appGetConfig(args = {}) {
    const config = this.maskConfigForResponse(this.currentConfig());
    if (args.prewarm === true) {
      this.prewarmSettingsCaches();
    }
    const structured = {
      config,
      config_path: this.configStore.configPath,
      data_dir: this.configStore.dataDir,
      config_error: this.configStore.getLastError(),
      revision: this.configStore.getRevision()
    };
    return textResult(formatJsonText(structured), structured);
  }
  appSaveConfig(args) {
    this.collectActiveSecrets();
    const currentRevision = this.configStore.getRevision();
    const expectedRevision = typeof args.expected_revision === "string" ? args.expected_revision.trim() : "";
    if (expectedRevision && args.force !== true && expectedRevision !== currentRevision) {
      return errorResult(
        `Config changed since it was loaded (expected revision ${expectedRevision}, current ${currentRevision}). Reload Settings before saving or retry to overwrite.`
      );
    }
    const existing = this.configStore.getConfig();
    const restored = restoreMaskedEnvSecrets(args.config, existing);
    const config = this.configStore.save(restored);
    this.collectActiveSecrets();
    this.pinnedMaxWorkers = false;
    this.syncSemaphore(config.maxWorkers);
    this.probeCache = null;
    this.discoveryCache = null;
    const structured = {
      ok: true,
      config: this.maskConfigForResponse(config),
      config_path: this.configStore.configPath,
      revision: this.configStore.getRevision()
    };
    return textResult(formatJsonText(structured), structured);
  }
  appResetConfig() {
    this.collectActiveSecrets();
    const { config, backupPath } = this.configStore.reset();
    this.collectActiveSecrets();
    this.pinnedMaxWorkers = false;
    this.syncSemaphore(config.maxWorkers);
    this.probeCache = null;
    this.discoveryCache = null;
    const structured = {
      ok: true,
      config: this.maskConfigForResponse(config),
      config_path: this.configStore.configPath,
      revision: this.configStore.getRevision(),
      ...backupPath ? { backup_path: backupPath } : {}
    };
    return textResult(formatJsonText(structured), structured);
  }
  static SETTINGS_CACHE_TTL_MS = 10 * 60 * 1e3;
  probeCache = null;
  discoveryCache = null;
  prewarmSettingsCaches() {
    void this.cachedProbes(false, false).catch(() => void 0);
    void this.cachedDiscovery(false, false).catch(() => void 0);
  }
  settingsPathFingerprint() {
    return JSON.stringify({
      PATH: this.env.PATH ?? "",
      Path: this.env.Path ?? "",
      path: this.env.path ?? ""
    });
  }
  cachedProbes(force, includeDisabled = false) {
    const config = this.currentConfig();
    const enabledIds = Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => harness.id);
    const scopedHarnesses = includeDisabled ? config.harnesses : Object.fromEntries(
      enabledIds.map((id) => [id, config.harnesses[id]])
    );
    const key = JSON.stringify({
      harnesses: scopedHarnesses,
      includeDisabled,
      path: this.settingsPathFingerprint()
    });
    const now = Date.now();
    const hit = this.probeCache;
    if (!force && hit && hit.key === key && now - hit.at < _OrchestratorServer.SETTINGS_CACHE_TTL_MS) {
      return hit.promise;
    }
    const promise = !includeDisabled && enabledIds.length === 0 ? Promise.resolve([]) : probeHarnesses(
      config,
      includeDisabled ? { env: this.env } : { harnessIds: enabledIds, env: this.env }
    ).then((p) => p);
    const entry = { key, at: now, promise };
    this.probeCache = entry;
    promise.catch(() => {
      if (this.probeCache === entry) this.probeCache = null;
    });
    return promise;
  }
  cachedDiscovery(force, includeDisabled = false) {
    const config = this.configStore.getConfig();
    const enabledIds = Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => harness.id);
    const scopedHarnesses = includeDisabled ? config.harnesses : Object.fromEntries(
      enabledIds.map((id) => [id, config.harnesses[id]])
    );
    const key = JSON.stringify({
      h: scopedHarnesses,
      m: config.models,
      includeDisabled,
      path: this.settingsPathFingerprint()
    });
    const now = Date.now();
    const hit = this.discoveryCache;
    if (!force && hit && hit.key === key && now - hit.at < _OrchestratorServer.SETTINGS_CACHE_TTL_MS) {
      return hit.promise;
    }
    const promise = !includeDisabled && enabledIds.length === 0 ? Promise.resolve({ models: [], harnesses: [] }) : discoverModels(
      config,
      includeDisabled ? { env: this.env } : { harnessIds: enabledIds, env: this.env }
    );
    const entry = { key, at: now, promise };
    this.discoveryCache = entry;
    promise.catch(() => {
      if (this.discoveryCache === entry) this.discoveryCache = null;
    });
    return promise;
  }
  async appProbeHarnesses(args) {
    const config = this.currentConfig();
    const rawHarnessIds = Array.isArray(args.harness_ids) ? args.harness_ids : void 0;
    const harnessIds = rawHarnessIds && rawHarnessIds.length > 0 ? rawHarnessIds : void 0;
    const includeDisabled = args.include_disabled === true;
    const probes = harnessIds ? await probeHarnesses(config, { harnessIds, env: this.env }) : await this.cachedProbes(args.force === true, includeDisabled);
    const structured = {
      probes
    };
    return textResult(formatJsonText(structured), structured);
  }
  async appDiscoverModels(args) {
    const config = this.currentConfig();
    if (isPlainObject5(args.draft_harnesses)) {
      const storedConfig = this.configStore.getConfig();
      let ephemeral = cloneUserConfig(config);
      for (const [key, draftValue] of Object.entries(args.draft_harnesses)) {
        if (!isPlainObject5(draftValue)) continue;
        try {
          const restored = restoreMaskedEnvSecrets(
            { harnesses: { [key]: draftValue } },
            storedConfig
          );
          ephemeral = validateUserConfig({
            ...ephemeral,
            harnesses: { ...ephemeral.harnesses, [key]: restored.harnesses[key] }
          });
        } catch {
        }
      }
      const rawDraftIds = Array.isArray(args.harness_ids) ? args.harness_ids : void 0;
      const requestedDraftIds = rawDraftIds && rawDraftIds.length > 0 ? rawDraftIds : void 0;
      const includeDisabledDrafts = args.include_disabled === true;
      const scopedDraftIds = requestedDraftIds ?? Object.values(ephemeral.harnesses).filter((harness) => includeDisabledDrafts || harness.enabled).map((harness) => harness.id);
      const draftResult = scopedDraftIds.length === 0 ? { models: [], harnesses: [] } : await discoverModels(ephemeral, {
        harnessIds: scopedDraftIds,
        env: this.env
      });
      return textResult(
        formatJsonText(draftResult),
        draftResult
      );
    }
    const rawHarnessIds = Array.isArray(args.harness_ids) ? args.harness_ids : void 0;
    const harnessIds = rawHarnessIds && rawHarnessIds.length > 0 ? rawHarnessIds : void 0;
    const includeDisabled = args.include_disabled === true;
    const enabledIds = Object.values(config.harnesses).filter((harness) => harness.enabled).map((harness) => harness.id);
    const matchesEnabledSet = harnessIds !== void 0 && harnessIds.length === enabledIds.length && new Set(harnessIds).size === harnessIds.length && harnessIds.every((id) => enabledIds.includes(id));
    const result = harnessIds ? matchesEnabledSet && args.force !== true ? await this.cachedDiscovery(false, false) : await discoverModels(config, {
      harnessIds,
      env: this.env
    }) : await this.cachedDiscovery(args.force === true, includeDisabled);
    return textResult(
      formatJsonText(result),
      result
    );
  }
  resolveVerifiedWorktreeMain(job, worktreePath) {
    const rawMain = findMainWorktree(worktreePath);
    if (!rawMain) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: cannot resolve main worktree for ${worktreePath}.`
      };
    }
    const mainWorktree = path20.resolve(rawMain);
    if (!fs18.existsSync(mainWorktree)) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: main worktree does not exist (${mainWorktree}).`
      };
    }
    if (normalizeContainmentPath(mainWorktree) === normalizeContainmentPath(worktreePath)) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: main worktree equals tracked worktree (${worktreePath}).`
      };
    }
    if (job.workdir && fs18.existsSync(job.workdir)) {
      const top = runGit([
        "-C",
        job.workdir,
        "rev-parse",
        "--show-toplevel"
      ]);
      if (top.error || top.status !== 0) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: cannot resolve main repository for job workdir ${job.workdir}.`
        };
      }
      const rawExpected = top.stdout.trim();
      if (!rawExpected) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: empty repository root for job workdir ${job.workdir}.`
        };
      }
      const expectedMain = path20.resolve(job.workdir, rawExpected);
      const expectedReal = realpathNormalized(expectedMain);
      const actualReal = realpathNormalized(mainWorktree);
      if (!expectedReal || !actualReal || expectedReal !== actualReal) {
        return {
          mainWorktree: null,
          error: `Refusing worktree action: worktree ${worktreePath} belongs to ${mainWorktree}, which does not match expected repository ${expectedMain}.`
        };
      }
    }
    if (!verifyWorktreeGitPointer(worktreePath, mainWorktree)) {
      return {
        mainWorktree: null,
        error: `Refusing worktree action: invalid .git pointer in worktree ${worktreePath}.`
      };
    }
    return { mainWorktree, error: null };
  }
  appWorktreeAction(args) {
    const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
    if (!jobId) return errorResult("'job_id' is required.");
    const action = args.action;
    if (action !== "diff" && action !== "apply" && action !== "remove") {
      return errorResult("'action' must be 'diff', 'apply', or 'remove'.");
    }
    const job = this.manager.get(jobId);
    if (!job) return errorResult(`Job not found: ${jobId}`);
    if (!job.worktree) {
      return errorResult(`Job ${jobId} has no tracked worktree.`);
    }
    const root = getWorktreeRoot();
    const worktreePath = resolveContainedWorktreePath(job.worktree, root);
    if (!worktreePath) {
      return errorResult(
        `Refusing worktree action: path is outside or cannot be resolved within ${root} (${job.worktree}).`
      );
    }
    if (!fs18.existsSync(worktreePath)) {
      return errorResult(`Tracked worktree no longer exists: ${worktreePath}`);
    }
    let verifiedMainWorktree = null;
    if (action === "apply" || action === "diff") {
      const verified = this.resolveVerifiedWorktreeMain(job, worktreePath);
      if (verified.error || !verified.mainWorktree) {
        return errorResult(
          verified.error ?? `Refusing worktree action: cannot resolve main worktree for ${worktreePath}.`
        );
      }
      verifiedMainWorktree = verified.mainWorktree;
    }
    if (action === "apply") {
      return this.applyWorktreeAction(job, jobId, worktreePath);
    }
    if (action === "remove") {
      const activeUsingWorktree = this.findActiveJobsUsingWorktree(worktreePath);
      if (activeUsingWorktree.length > 0) {
        const ids = activeUsingWorktree.map((entry) => entry.job_id).join(", ");
        return errorResult(
          `Cannot remove worktree while job(s) are still active or settling: ${ids}.`
        );
      }
    }
    if (action === "diff") {
      const mainWorktree2 = verifiedMainWorktree ?? findMainWorktree(worktreePath) ?? worktreePath;
      const diffBase = resolveWorktreeDiffBase(worktreePath, mainWorktree2);
      const status = runGit(["-C", worktreePath, "status", "--short"]);
      const diffStat = runGit([
        "-C",
        worktreePath,
        "diff",
        "--no-ext-diff",
        "--stat",
        diffBase
      ]);
      const diff = runGit([
        "-C",
        worktreePath,
        "diff",
        "--no-ext-diff",
        diffBase
      ]);
      for (const result of [status, diffStat, diff]) {
        if (result.error) {
          return errorResult(`Failed to inspect worktree: ${result.error}`);
        }
        if (result.status !== 0) {
          return errorResult(
            `git failed in worktree: ${result.stderr.trim() || `exit ${result.status}`}`
          );
        }
      }
      const fullDiff = diff.stdout;
      const truncated = fullDiff.length > WORKTREE_DIFF_LIMIT;
      const clipped = fullDiff.slice(0, WORKTREE_DIFF_LIMIT);
      const structured2 = {
        job_id: jobId,
        action: "diff",
        worktree: worktreePath,
        status: status.stdout,
        diff_stat: diffStat.stdout,
        diff: clipped,
        truncated
      };
      return textResult(formatJsonText(structured2), structured2);
    }
    const mainWorktree = findMainWorktree(worktreePath) ?? worktreePath;
    let removed = runGit([
      "-C",
      mainWorktree,
      "worktree",
      "remove",
      "--force",
      worktreePath
    ]);
    if (removed.status !== 0 && mainWorktree !== worktreePath) {
      removed = runGit([
        "-C",
        worktreePath,
        "worktree",
        "remove",
        "--force",
        worktreePath
      ]);
    }
    if (removed.error) {
      return errorResult(`Failed to remove worktree: ${removed.error}`);
    }
    if (removed.status !== 0) {
      return errorResult(
        `git worktree remove failed: ${removed.stderr.trim() || removed.stdout.trim() || `exit ${removed.status}`}`
      );
    }
    job.worktree = null;
    job.addEvent("status", "Worktree removed", `Removed worktree ${worktreePath}`);
    job.updateActivity("Worktree removed");
    this.manager.persistHistorySoon();
    const structured = {
      job_id: jobId,
      action: "remove",
      worktree: worktreePath,
      removed: true
    };
    return textResult(formatJsonText(structured), structured);
  }
  applyWorktreeAction(job, jobId, worktreePath) {
    if (!isTerminalStatus(job.status) || this.manager.isJobActive(job.job_id)) {
      return errorResult(
        "Cannot apply worktree while job is still running; wait or cancel first."
      );
    }
    const activeUsingWorktree = this.findActiveJobsUsingWorktree(worktreePath);
    if (activeUsingWorktree.length > 0) {
      const ids = activeUsingWorktree.map((entry) => entry.job_id).join(", ");
      return errorResult(
        `Cannot apply worktree while another job sharing it is still active: ${ids}.`
      );
    }
    const rawMain = findMainWorktree(worktreePath);
    if (!rawMain) {
      return errorResult(
        `Refusing worktree apply: cannot resolve main worktree for ${worktreePath}.`
      );
    }
    const mainWorktree = path20.resolve(rawMain);
    if (!fs18.existsSync(mainWorktree)) {
      return errorResult(
        `Refusing worktree apply: main worktree does not exist (${mainWorktree}).`
      );
    }
    if (normalizeContainmentPath(mainWorktree) === normalizeContainmentPath(worktreePath)) {
      return errorResult(
        `Refusing worktree apply: main worktree equals tracked worktree (${worktreePath}).`
      );
    }
    if (!verifyWorktreeGitPointer(worktreePath, mainWorktree)) {
      return errorResult(
        `Refusing worktree apply: invalid .git pointer in worktree ${worktreePath}.`
      );
    }
    const diffBase = resolveWorktreeDiffBase(worktreePath, mainWorktree);
    const trackedDiff = runGitBuffer([
      "-C",
      worktreePath,
      "diff",
      "--no-ext-diff",
      "--binary",
      diffBase
    ]);
    if (trackedDiff.error) {
      return errorResult(
        `Failed to inspect worktree diff: ${trackedDiff.error}`
      );
    }
    if (trackedDiff.status !== 0) {
      return errorResult(
        `git diff failed in worktree: ${trackedDiff.stderr.trim() || `exit ${trackedDiff.status}`}`
      );
    }
    const trackedPatch = trackedDiff.stdout;
    const diffNameArgs = [
      "-C",
      worktreePath,
      "diff",
      "--no-ext-diff",
      "--name-only",
      diffBase
    ];
    const untrackedResult = runGitBuffer([
      "-C",
      worktreePath,
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z"
    ]);
    if (untrackedResult.error) {
      return errorResult(
        `Failed to inspect worktree untracked files: ${untrackedResult.error}`
      );
    }
    if (untrackedResult.status !== 0) {
      return errorResult(
        `git ls-files failed in worktree: ${untrackedResult.stderr.trim() || `exit ${untrackedResult.status}`}`
      );
    }
    const untracked = untrackedResult.stdout.toString("utf8").split("\0").filter((entry) => entry.length > 0);
    if (trackedPatch.length === 0 && untracked.length === 0) {
      const structured = {
        ok: true,
        applied: false,
        action: "apply",
        job_id: jobId,
        target: mainWorktree,
        files_changed: [],
        untracked_copied: [],
        message: "Worktree has no changes to apply."
      };
      return textResult(formatJsonText(structured), structured);
    }
    let tempDir = null;
    try {
      const conflicts = [];
      let patchFile = null;
      if (trackedPatch.length > 0) {
        tempDir = fs18.mkdtempSync(path20.join(os9.tmpdir(), "harnesses-apply-"));
        patchFile = path20.join(tempDir, "tracked.patch");
        const fd = fs18.openSync(patchFile, "wx", 384);
        try {
          fs18.writeFileSync(fd, trackedPatch);
        } finally {
          fs18.closeSync(fd);
        }
        try {
          fs18.chmodSync(patchFile, 384);
        } catch {
        }
        const check = spawnSync5(
          "git",
          [
            ...SAFE_GIT_CONFIG_ARGS,
            "-C",
            mainWorktree,
            "apply",
            "--check",
            patchFile
          ],
          {
            encoding: "utf8",
            timeout: 15e3,
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024
          }
        );
        if (check.error) {
          conflicts.push(
            `Tracked changes conflict with workspace: ${check.error.message}`
          );
        } else if (check.status !== 0) {
          const detail = (check.stderr || "").trim() || (check.stdout || "").trim() || `git apply --check exited with code ${check.status}`;
          conflicts.push(
            `Tracked changes conflict with workspace: ${detail}`
          );
        }
      }
      let realMain;
      let realWorktree;
      try {
        realMain = fs18.realpathSync(mainWorktree);
        realWorktree = fs18.realpathSync(worktreePath);
      } catch (error) {
        return errorResult(
          `Failed to resolve worktree paths: ${errorMessage(error)}`
        );
      }
      const validatedUntracked = [];
      for (const rel of untracked) {
        if (path20.isAbsolute(rel)) {
          conflicts.push(`Untracked file path is unsafe: ${rel}`);
          continue;
        }
        const segments = rel.split(/[\\/]+/);
        if (segments.some((segment) => segment === "..")) {
          conflicts.push(`Untracked file path is unsafe: ${rel}`);
          continue;
        }
        const src = path20.resolve(worktreePath, rel);
        if (!isContainedPath(worktreePath, src, false)) {
          conflicts.push(`Untracked file path escapes worktree: ${rel}`);
          continue;
        }
        let srcStat;
        try {
          srcStat = fs18.lstatSync(src);
        } catch {
          conflicts.push(`Untracked file cannot be read: ${rel}`);
          continue;
        }
        if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
          conflicts.push(`Untracked file is not a regular file: ${rel}`);
          continue;
        }
        let realSrc;
        try {
          realSrc = fs18.realpathSync(src);
        } catch {
          conflicts.push(`Untracked file cannot be resolved: ${rel}`);
          continue;
        }
        if (!isContainedPath(realWorktree, realSrc, false)) {
          conflicts.push(`Untracked file escapes worktree via symlink: ${rel}`);
          continue;
        }
        const dest = path20.resolve(mainWorktree, rel);
        if (!isContainedPath(mainWorktree, dest, false)) {
          conflicts.push(`Untracked file path escapes workspace: ${rel}`);
          continue;
        }
        let ancestor = dest;
        while (!fs18.existsSync(ancestor)) {
          const parent = path20.dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
        }
        let realAncestor;
        try {
          realAncestor = fs18.realpathSync(ancestor);
        } catch {
          conflicts.push(`Untracked file ancestor cannot be resolved: ${rel}`);
          continue;
        }
        if (!isContainedPath(realMain, realAncestor, true)) {
          conflicts.push(`Untracked file path escapes workspace: ${rel}`);
          continue;
        }
        let needsCopy = true;
        if (fs18.existsSync(dest)) {
          let destStat;
          try {
            destStat = fs18.lstatSync(dest);
          } catch {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`
            );
            continue;
          }
          if (!destStat.isFile() || destStat.isSymbolicLink()) {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`
            );
            continue;
          }
          let realDest;
          try {
            realDest = fs18.realpathSync(dest);
          } catch {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`
            );
            continue;
          }
          if (!isContainedPath(realMain, realDest, false)) {
            conflicts.push(`Untracked file path escapes workspace: ${rel}`);
            continue;
          }
          let identical = false;
          try {
            identical = fs18.readFileSync(src).equals(fs18.readFileSync(dest));
          } catch {
            identical = false;
          }
          if (!identical) {
            conflicts.push(
              `Untracked file already exists in workspace: ${rel}`
            );
            continue;
          }
          needsCopy = false;
        }
        validatedUntracked.push({ rel, src, dest, needsCopy });
      }
      if (conflicts.length > 0) {
        return errorResult(
          `Cannot apply worktree cleanly:
- ${conflicts.join("\n- ")}`
        );
      }
      if (trackedPatch.length > 0 && patchFile) {
        const applied = spawnSync5(
          "git",
          [...SAFE_GIT_CONFIG_ARGS, "-C", mainWorktree, "apply", patchFile],
          {
            encoding: "utf8",
            timeout: 15e3,
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024
          }
        );
        if (applied.error) {
          return errorResult(
            `Failed to apply tracked changes: ${applied.error.message}`
          );
        }
        if (applied.status !== 0) {
          return errorResult(
            `Failed to apply tracked changes: ${(applied.stderr || applied.stdout || "").trim() || `git apply exited with code ${applied.status}`}`
          );
        }
      }
      const untrackedCopied = [];
      for (const entry of validatedUntracked) {
        if (!entry.needsCopy) continue;
        fs18.mkdirSync(path20.dirname(entry.dest), { recursive: true });
        fs18.copyFileSync(entry.src, entry.dest);
        untrackedCopied.push(entry.rel);
      }
      const names = runGit(diffNameArgs);
      const filesChanged = names.error || names.status !== 0 ? [] : names.stdout.split(/\r?\n/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
      job.addEvent(
        "status",
        "Worktree applied",
        `Applied changes cleanly to ${mainWorktree}.`
      );
      job.updateActivity("Worktree applied");
      this.manager.persistHistorySoon();
      const structured = {
        ok: true,
        applied: true,
        action: "apply",
        job_id: jobId,
        worktree: worktreePath,
        target: mainWorktree,
        files_changed: filesChanged,
        untracked_copied: untrackedCopied
      };
      return textResult(formatJsonText(structured), structured);
    } finally {
      if (tempDir) {
        try {
          fs18.rmSync(tempDir, { recursive: true, force: true });
        } catch {
        }
      }
    }
  }
  redactToolResult(result) {
    const secrets = this.collectActiveSecrets();
    return redactValueSecrets(result, secrets);
  }
  async callTool(name, rawArgs, inflight) {
    const definition = getToolDefinition(name);
    if (!definition) {
      throw new RpcError(-32602, `Unknown tool: ${name}`);
    }
    if (this.initialized && !this.clientSupportsUi && isAppOnlyTool(definition)) {
      return this.redactToolResult(
        errorResult(`Tool '${name}' is restricted to MCP App UI hosts.`)
      );
    }
    if ((name === "SteerTask" || name === "app_steer_job") && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      const rawArgsRecord = rawArgs;
      const rawMode = typeof rawArgsRecord.mode === "string" ? rawArgsRecord.mode : "followup";
      if (rawMode === "followup" || rawMode === "steer" || rawMode === "interrupt") {
        const rawPrompt = rawArgsRecord.prompt;
        if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
          return this.redactToolResult(errorResult("'prompt' is required."));
        }
      }
    }
    let args;
    try {
      args = validateToolArguments(name, rawArgs);
    } catch (error) {
      return this.redactToolResult(errorResult(errorMessage(error)));
    }
    try {
      this.currentConfig();
      let result;
      switch (name) {
        case "RunTask":
          result = await this.runJobSync(args, inflight);
          break;
        case "StartTask":
          result = this.startJobAsync(args, inflight);
          break;
        case "CheckTasks":
          result = this.jobStatus(args);
          break;
        case "WaitTasks":
          result = await this.waitForJobs(
            args,
            inflight?.controller.signal,
            inflight?.progressToken
          );
          break;
        case "CancelTask":
          result = this.cancelJobs(args);
          break;
        case "ResumeTask":
          result = args.async === true ? this.startResumeAsync(args, inflight) : await this.resumeJobSync(args, inflight);
          break;
        case "SteerTask":
        case "app_steer_job":
          result = await this.steerJob(args);
          break;
        case "ListHarnesses":
          result = this.workerListHarnesses();
          break;
        case "OpenMonitor":
          result = this.openMonitor();
          break;
        case "app_list_jobs":
          result = this.appListJobs();
          break;
        case "app_usage_analytics":
          result = this.appUsageAnalytics(args);
          break;
        case "app_get_job":
          result = this.appGetJob(args);
          break;
        case "RewindSession":
        case "app_rewind_session":
          result = await this.appRewindSession(args);
          break;
        case "DeleteSession":
        case "app_delete_session":
          result = await this.appDeleteSession(args);
          break;
        case "ForkSession":
        case "app_fork_session":
          result = await this.appForkSession(
            args,
            name === "app_fork_session",
            inflight
          );
          break;
        case "app_cancel_job":
          result = this.appCancelJob(args);
          break;
        case "app_clear_finished":
          result = this.appClearFinished();
          break;
        case "app_get_config":
          result = this.appGetConfig(args);
          break;
        case "app_save_config":
          result = this.appSaveConfig(args);
          break;
        case "app_reset_config":
          result = this.appResetConfig();
          break;
        case "app_probe_harnesses":
          result = await this.appProbeHarnesses(args);
          break;
        case "app_discover_models":
          result = await this.appDiscoverModels(args);
          break;
        case "app_worktree_action":
          result = this.appWorktreeAction(args);
          break;
        case "app_select_job":
          result = this.appSelectJob(args);
          break;
        default:
          throw new RpcError(-32602, `Unknown tool: ${name}`);
      }
      return this.redactToolResult(result);
    } catch (error) {
      if (error instanceof RpcError) throw error;
      return this.redactToolResult(errorResult(errorMessage(error)));
    }
  }
};
function attachStdio(server2, input, output, options = {}) {
  let buffer = "";
  let atStart = true;
  let writeChain = Promise.resolve();
  const inflight = /* @__PURE__ */ new Set();
  const enqueueWrite = (payload) => {
    writeChain = writeChain.then(
      () => new Promise((resolve) => {
        try {
          output.write(payload, () => resolve());
        } catch {
          resolve();
        }
      })
    ).catch(() => {
    });
  };
  const send = (response) => {
    if (response === null) return;
    try {
      enqueueWrite(`${JSON.stringify(response)}
`);
    } catch {
    }
  };
  server2.setNotificationSink((notification) => {
    try {
      enqueueWrite(`${JSON.stringify(notification)}
`);
    } catch {
    }
  });
  const processParsed = (parsed) => {
    let promise;
    promise = server2.handleMessage(parsed).then((response) => {
      send(response);
    }).catch((error) => {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: errorMessage(error) }
      });
    }).finally(() => {
      inflight.delete(promise);
    });
    inflight.add(promise);
  };
  const processLine = (rawLine) => {
    let line = rawLine;
    if (line.length > 0 && line.charCodeAt(0) === 65279) {
      line = line.slice(1);
    }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" }
      });
      return;
    }
    processParsed(parsed);
  };
  const onData = (rawChunk) => {
    let chunk = typeof rawChunk === "string" ? rawChunk : String(rawChunk);
    if (atStart && chunk.length > 0) {
      if (chunk.charCodeAt(0) === 65279) chunk = chunk.slice(1);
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
  const drain = async () => {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
    await writeChain;
  };
  let ended = false;
  const onEnd = () => {
    if (ended) return;
    ended = true;
    if (buffer.length > 0) {
      processLine(buffer);
      buffer = "";
    }
    try {
      server2.shutdown();
    } catch {
    }
    void drain().then(() => {
      options.onEnd?.();
    });
  };
  if (typeof input.setEncoding === "function") {
    input.setEncoding("utf8");
  }
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", onEnd);
  if (typeof output.on === "function") {
    output.on("error", onEnd);
  }
}

// mcp-server/src/main.ts
var SHUTDOWN_TIMEOUT_MS = 2500;
var server = new OrchestratorServer();
var exiting = false;
var shutdownAndExit = async () => {
  if (exiting) return;
  exiting = true;
  try {
    await server.shutdownAndWait(SHUTDOWN_TIMEOUT_MS);
  } catch {
  } finally {
    process.exit(0);
  }
};
attachStdio(server, process.stdin, process.stdout, {
  onEnd: () => {
    void shutdownAndExit();
  }
});
var handleSignal = () => {
  void shutdownAndExit();
};
process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);
