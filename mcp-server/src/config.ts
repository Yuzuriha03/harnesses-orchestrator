export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;
export const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
export const SERVER_INFO = {
  name: "harnesses-orchestrator",
  version: "0.8.0",
} as const;

export const MONITOR_URI = "ui://harnesses-orchestrator/monitor.html";
export const MONITOR_MIME = "text/html;profile=mcp-app";
export const MONITOR_NAME = "Workers Monitor";
export const MONITOR_DESCRIPTION =
  "Real-time side pane monitor, usage analytics, and settings for parallel external CLI workers.";
export const WORKER_CARD_URI = "ui://harnesses-orchestrator/worker-card.html";
export const WORKER_CARD_NAME = "Worker Card";
export const WORKER_CARD_DESCRIPTION =
  "Inline live status card for delegated CLI workers in the conversation.";

export const DEFAULT_TIMEOUT_SECONDS = 600;
export const PERSISTENT_TIMEOUT_SECONDS = 3600;
/** Timer-safe ceiling (24h, well below Node's 32-bit signed setTimeout ms limit). */
export const MAX_TIMEOUT_SECONDS = 86400;
export const MAX_STORED_JOBS = 100;
export const MAX_EVENTS_PER_JOB = 2000;
export const MAX_EVENT_TEXT_CHARS = 8192;
export const PROMPT_PREVIEW_CHARS = 180;
export const MAX_SESSIONS = 500;
export const MAX_ACTIVITY_CHARS = 240;
export const MAX_STDERR_TAIL_CHARS = 4000;

export const MAX_WORKERS_LIMIT = 32;

export function getMaxWorkers(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HARNESSES_MAX_WORKERS ?? env.CODEX_MAX_WORKERS ?? "10";
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(MAX_WORKERS_LIMIT, Math.max(1, parsed));
}
