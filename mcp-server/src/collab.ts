import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { redactTextSecrets } from "./history.ts";
import { isValidConversationId, normalizeContainmentPath } from "./plan-grants.ts";
import type { SemaphoreSnapshot } from "./semaphore.ts";
import { normalizeSessionKey, scopedSessionKey } from "./sessions.ts";
import { COLLAB_TOOL_NAMES, type Backend, type CollabHarness, type JobStatus, type SandboxMode } from "./types.ts";

export type CollabInspectMode = "status" | "diff" | "read";
export type CollabWorktreeStatus = "available" | "applied_retained" | "removed" | "pruned" | "missing" | "shared";
export interface PeerInspectionTarget {
  pinnedRoot: string;
  canonicalRepoRoot: string | null;
  repoSubdirPrefix: string;
  baseCommit: string | null;
  worktreeStatus: CollabWorktreeStatus;
  ownedPaths: string[];
}
export interface InspectPeerRequest {
  mode: CollabInspectMode;
  path?: string;
  paths?: string[];
  startLine?: number;
  maxLines?: number;
  cursor?: string;
  maxChars?: number;
  redact: (text: string) => string;
  signal?: AbortSignal;
}
export interface InspectPeerResult {
  ok: boolean;
  error_code?: string;
  error?: string;
  mode: CollabInspectMode;
  worktree_status: CollabWorktreeStatus;
  is_git_repo: boolean;
  base_commit?: string | null;
  head_commit?: string | null;
  entries?: Array<{ path: string; status: string; sensitive_filtered?: boolean }>;
  total_count?: number;
  filtered_sensitive_count?: number;
  diff?: string;
  path?: string;
  content?: string;
  start_line?: number;
  end_line?: number;
  total_lines?: number;
  truncated: boolean;
  next_cursor?: string | null;
}

export interface CollabBrokerOptions {
  onReadyFailed?: (binding: CollabProcessBinding, detail: string) => void;
  piReadyTimeoutMs?: number;
  dataDir: string;
  isPersistHistoryEnabled?: () => boolean;
  getExternalSecrets?: () => string[];
  getSemaphoreSnapshot?: () => SemaphoreSnapshot | null;
  isParallelEnabled?: () => boolean;
  inspectPeer?: (target: PeerInspectionTarget, req: InspectPeerRequest) => Promise<InspectPeerResult>;
  onMessageSent?: (group: CollabGroup, msg: CollabMessage) => void;
  onGroupChanged?: (group: CollabGroup) => void;
  canLiveSteer?: (groupId: string, handle: string) => boolean;
  now?: () => number;
  transitionLeaseMs?: number; // default 15_000
  authTimeoutMs?: number; // default 5_000
  maxConnections?: number; // default 128
}

export { COLLAB_TOOL_NAMES };
export const COLLAB_MCP_SERVER_NAME = "harnesses_collab";

function collabToolAliases(tool: string): string[] {
  const server = COLLAB_MCP_SERVER_NAME;
  return [
    `mcp__${server}__${tool}`, `${server}__${tool}`, `${server}_${tool}`,
    `${server}:${tool}`, `${server}/${tool}`, `${server}.${tool}`,
    `${server}-${tool}`, `mcp:${server}:${tool}`, `mcp/${server}/${tool}`, tool,
  ];
}

export function buildCollabAllowedToolsSet(): ReadonlySet<string> {
  return new Set(COLLAB_TOOL_NAMES.flatMap(collabToolAliases));
}

export function canonicalCollabToolName(rawName: string, allowedTools?: ReadonlySet<string>): string | null {
  const name = rawName.trim();
  if (allowedTools && !allowedTools.has(name)) return null;
  return COLLAB_TOOL_NAMES.find(tool => name.endsWith(tool) && collabToolAliases(tool).includes(name)) ?? null;
}

export function isAllowedCollabToolName(
  rawName: string,
  allowedTools: ReadonlySet<string> = buildCollabAllowedToolsSet(),
  options?: { allowBare?: boolean },
): boolean {
  const name = rawName.trim();
  if (options?.allowBare === false && COLLAB_TOOL_NAMES.some(tool => tool === name)) return false;
  return allowedTools.has(name);
}

export const COLLAB_CLAUDE_MCP_TOOLS = COLLAB_TOOL_NAMES.map(name => "mcp__harnesses_collab__" + name);
export const MAX_MESSAGE_BODY_CHARS = 32_000;
export const MAX_MESSAGE_SUBJECT_CHARS = 512;
export const COLLAB_MESSAGE_KINDS = [
  "note", "question", "answer", "handoff", "review_finding", "blocker", "decision",
] as const;
export const DEFAULT_STANDBY_WAKE_ON: readonly MessageKind[] = [
  "handoff", "question", "review_finding", "decision",
];
export const DEFAULT_MAX_WAKE_ROUNDS = 3;
export const MAX_WAKE_ROUNDS = 10;

export function validateWakeOn(value: unknown): MessageKind[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > COLLAB_MESSAGE_KINDS.length) {
    throw new Error(`Expected wake_on array of up to ${COLLAB_MESSAGE_KINDS.length} message kinds`);
  }
  const seen = new Set<MessageKind>();
  for (const item of value) {
    if (typeof item !== "string" || !COLLAB_MESSAGE_KINDS.includes(item as MessageKind)) {
      throw new Error(`Invalid wake_on message kind: ${String(item)}`);
    }
    seen.add(item as MessageKind);
  }
  return [...seen];
}

export function validateMaxWakeRounds(value: unknown): number {
  return integer(value, 0, MAX_WAKE_ROUNDS);
}

export function isValidGroupId(id: unknown): id is string {
  return typeof id === "string" && /^cg_[a-f0-9]{16}$/.test(id);
}

export function isValidPeerHandle(handle: unknown): handle is string {
  return typeof handle === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle) &&
    handle !== "all" && handle !== "coordinator";
}

export function derivePeerHandle(raw: string | null | undefined, used: ReadonlySet<string>, fallbackIndex = 1): string {
  const name = (raw ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "").slice(0, 32).replace(/[-_]+$/, "");
  const base = isValidPeerHandle(name) ? name : `peer-${fallbackIndex}`;
  let handle = base;
  for (let i = 2; used.has(handle); i++) {
    const suffix = "-" + i;
    handle = base.slice(0, 32 - suffix.length) + suffix;
  }
  return handle;
}

export function validateOwnedPaths(paths: unknown): string[] {
  if (paths === undefined) return [];
  if (!Array.isArray(paths) || paths.length > 64) throw new Error("Expected up to 64 owned paths");
  return Array.from(paths, raw => {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 260 || /[\x00-\x1f\x7f-\x9f]/.test(raw)) {
      throw new Error("Invalid owned path");
    }
    const value = raw.replaceAll("\\", "/");
    if (/^(\/|[A-Za-z]:)/.test(value) || value.split("/").includes("..")) {
      throw new Error("Expected relative path without traversal");
    }
    return value;
  });
}

function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Expected integer in ${min}..${max}`);
  }
  return value;
}

export function validateWaitTimeoutSeconds(value: unknown = 60): number {
  return integer(value, 1, 240);
}

type Terminal = Extract<JobStatus, "done" | "error" | "cancelled">;
type MessageKind = typeof COLLAB_MESSAGE_KINDS[number];
type RequestId = string | number;
interface SendParams {
  to: string;
  kind?: MessageKind;
  body: string;
  subject?: string;
  client_msg_id?: string;
}
interface MailParams {
  from?: string | string[];
  after_seq?: number;
  ack_seqs?: number[];
  include_acknowledged?: boolean;
  max_chars?: number;
  timeout_seconds?: number;
}
interface RecipientState {
  routing: "mailbox" | "waiter" | "live";
  delivery: "pending" | "accepted" | "failed";
  observation: "unread" | "delivered" | "acknowledged";
  deliveredAtMs?: number;
  ackedAtMs?: number;
}
export interface CollabMessage {
  msgId: string;
  groupId: string;
  seq: number;
  createdAtMs: number;
  from: string;
  to: string;
  kind: MessageKind;
  subject: string;
  body: string;
  recipients: Record<string, RecipientState>;
}
function sanitizeCollabGroupTitle(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 120);
}

export interface CollabGroup {
  groupId: string;
  conversationId: string;
  title: string | null;
  status: "active" | "closed";
  createdAtMs: number;
  updatedAtMs: number;
  closedAtMs: number | null;
  seq: number;
  stateRevision: number;
  peers: Map<string, CollabLogicalPeer>;
  messages: CollabMessage[];
  clientMsgIds: Map<string, { seq: number; msgId: string; payloadHash: string }>;
  persistEnabled: boolean;
}
interface Provenance {
  scope: string;
  sessionId: string;
  conversationId: string;
  groupId: string;
  peerHandle: string;
}
interface Workspace extends PeerInspectionTarget {
  worktreePath: string | null;
}
interface PeerInfo extends Workspace {
  handle: string;
  role: string;
  backend: Backend;
  harnessId: string;
  model: string;
  sandbox: SandboxMode;
  useWorktree: boolean;
  standby: boolean;
  wakeOn: MessageKind[];
  maxWakeRounds: number;
}
interface ActiveWaiter {
  order: number;
  bindingId?: string;
  waitTargets: CollabLogicalPeer[];
  matches: (message: CollabMessage) => boolean;
  deliver: () => void;
  finish: (result: WaitResult) => void;
}
export interface PeerReservationSnapshot {
  groupId: string;
  handle: string;
  pinnedRoot: string;
  canonicalRepoRoot: string | null;
  repoSubdirPrefix: string;
  baseCommit: string | null;
  worktreePath: string | null;
  worktreeStatus: CollabWorktreeStatus;
  ownedPaths: string[];
  useWorktree: boolean;
  backend: Backend;
  harnessId: string;
  model: string;
  sandbox: SandboxMode;
  wakeOn: MessageKind[];
  maxWakeRounds: number;
  logicalStatus: CollabLogicalPeer["logicalStatus"];
  lastSummary: string | null;
  workspaceVersion: number;
  changedFiles: CollabLogicalPeer["changedFiles"];
  changedFilesTotalCount: number | null;
  changedFilesTruncated: boolean;
  changedFilesUpdatedAtMs: number | null;
}

export interface CollabLogicalPeer extends PeerInfo {
  groupId: string;
  conversationId: string;
  logicalStatus: JobStatus | "transitioning" | "standby";
  transitionLeaseTimer: ReturnType<typeof setTimeout> | null;
  transitionLeaseUntilMs: number | null;
  currentJobId: string | null;
  jobHistory: string[];
  sessionId: string | null;
  jobGeneration: number;
  processGeneration: number;
  lastSummary: string | null;
  wakeCount: number;
  wakePending: boolean;
  wakeGeneration: number;
  wakeReservation: {
    token: number;
    previousStatus: "standby" | "done";
    prevWakeCount: number;
    prevLastWakeSeq: number;
  } | null;
  lastWakeSeq: number;
  lastWakeError: string | null;
  workspaceVersion: number;
  changedFilesRefreshSeq: number;
  inFlightChangedFilesRefresh: { workspaceVersion: number; promise: Promise<void> } | null;
  changedFiles: Array<{ path: string; status: string }> | null;
  changedFilesTotalCount: number | null;
  changedFilesTruncated: boolean;
  changedFilesUpdatedAtMs: number | null;
  activeBinding: CollabProcessBinding | null;
  activeWaiter: ActiveWaiter | null;
  liveSteerFn: ((notice: string) => Promise<boolean>) | null;
  liveSteerQueue: Promise<void>;
  timelineSink: ((title: string, text: string) => void) | null;
}
export interface CollabProcessBinding {
  bindingId: string;
  groupId: string;
  peerHandle: string;
  jobId: string;
  processGeneration: number;
  jobGeneration: number;
  harness: CollabHarness;
  bootstrapPath: string;
  tokenHash: Buffer;
  bootstrapConsumed: boolean;
  activeSocket: net.Socket | null;
  mcpAuthenticated: boolean;
  toolsVerified: boolean;
  readyFailed: boolean;
  readyTimer?: ReturnType<typeof setTimeout>;
  revoked: boolean;
  cleanupFiles: string[];
  requests: Map<RequestId, AbortController>;
}

function terminal(peer: CollabLogicalPeer) {
  return ["done", "error", "cancelled"].includes(peer.logicalStatus);
}

function describe(peer: CollabLogicalPeer) {
  return {
    handle: peer.handle, status: peer.logicalStatus, summary: peer.lastSummary,
    role: peer.role, backend: peer.backend, model: peer.model, harness_id: peer.harnessId,
    sandbox: peer.sandbox, owned_paths: peer.ownedPaths, worktree_status: peer.worktreeStatus,
    workspace_isolation: peer.worktreePath || peer.useWorktree ? "worktree" as const : "shared" as const,
    base_commit: peer.baseCommit,
    changed_files_count: peer.changedFilesTotalCount ?? (peer.changedFiles ? peer.changedFiles.length : null),
    changed_files_truncated: peer.changedFilesTruncated || ((peer.changedFilesTotalCount ?? peer.changedFiles?.length ?? 0) > 20),
    changed_files: peer.changedFiles ? peer.changedFiles.slice(0, 20) : null,
    standby: peer.standby,
    wake_on: [...peer.wakeOn],
    wake_count: peer.wakeCount,
    max_wake_rounds: peer.maxWakeRounds,
  };
}

type WaitResult =
  | ({ reason: "message" } & ReturnType<CollabBroker["readMailbox"]>)
  | { reason: "peer_terminated"; peers: ReturnType<typeof describe>[] }
  | { reason: "deadlock_detected"; cycle: string[]; detail: string }
  | { reason: "slot_starvation"; detail: string }
  | { reason: "timeout" | "cancelled" };

function unlink(file: string) {
  try { fs.unlinkSync(file); } catch {}
}

function acquireJournalLock(file: string) {
  try {
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" ||
        Date.now() - fs.lstatSync(file).mtimeMs <= 5000) throw error;
    fs.unlinkSync(file);
    fs.closeSync(fs.openSync(file, "wx", 0o600));
  }
}

function privateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid collaboration directory");
}

// All mutations are synchronous through fsync, so other requests cannot interleave.
function appendJournal(file: string, record: unknown) {
  privateDir(path.dirname(file));
  const bytes = Buffer.from(JSON.stringify(record) + "\n");
  const lock = file + ".lock";
  acquireJournalLock(lock);
  try {
    const fd = fs.openSync(file, "a", 0o600);
    try {
      const size = fs.fstatSync(fd).size;
      try {
        let offset = 0;
        while (offset < bytes.length) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error("Short collaboration journal write");
          offset += written;
        }
        fs.fsyncSync(fd);
      } catch (error) {
        // Windows append-only handles lack truncation rights. Reopen under the lease.
        fs.truncateSync(file, size);
        throw error;
      }
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    unlink(lock);
  }
}

function escapeXml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function notice(msg: CollabMessage) {
  const attrs = { seq: msg.seq, from: msg.from, to: msg.to, kind: msg.kind, group: msg.groupId };
  const head = "<collab_message " + Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeXml(String(value))}"`).join(" ") + ">";
  const limit = msg.subject.length + msg.body.length > 16000 ? ", max_chars=48000" : "";
  const tail = ` Call collab_read_mailbox(after_seq=${msg.seq - 1}${limit}) for full message; pass ack_seqs=[${msg.seq}] after handling.</collab_message>`;
  let preview = "";
  for (const char of (msg.subject + " " + msg.body).trim().replace(/\s+/g, " ")) {
    const escaped = escapeXml(char);
    if (head.length + preview.length + escaped.length + tail.length > 512) break;
    preview += escaped;
  }
  return head + preview + tail;
}

function timeline(peer: CollabLogicalPeer | undefined, text: string) {
  try { peer?.timelineSink?.("Collab", text); } catch { /* best-effort telemetry */ }
}

// Tarjan traverses waiting vertices only. Sink membership must also account for
// edges to non-waiting peers, which can still make progress.
function blockingSink(peers: Iterable<CollabLogicalPeer>) {
  const index = new Map<CollabLogicalPeer, number>();
  const low = new Map<CollabLogicalPeer, number>();
  const stack: CollabLogicalPeer[] = [];
  const stacked = new Set<CollabLogicalPeer>();
  const edges = (peer: CollabLogicalPeer) => peer.activeWaiter!.waitTargets.filter(target => !terminal(target));
  let sink: CollabLogicalPeer[] | undefined;

  function visit(peer: CollabLogicalPeer) {
    const start = index.size;
    index.set(peer, start);
    low.set(peer, start);
    stack.push(peer);
    stacked.add(peer);
    for (const target of edges(peer)) {
      if (!target.activeWaiter) continue;
      if (!index.has(target)) {
        visit(target);
        low.set(peer, Math.min(low.get(peer)!, low.get(target)!));
      } else if (stacked.has(target)) {
        low.set(peer, Math.min(low.get(peer)!, index.get(target)!));
      }
    }
    if (low.get(peer) !== start) return;
    const component = new Set<CollabLogicalPeer>();
    while (stacked.has(peer)) {
      const member = stack.pop()!;
      stacked.delete(member);
      component.add(member);
    }
    if (component.size > 1 && [...component].every(member =>
      edges(member).every(target => component.has(target)))) sink = [...component];
  }
  for (const peer of peers) {
    if (peer.activeWaiter && !index.has(peer)) visit(peer);
    if (sink) break;
  }
  return sink;
}

export class CollabBroker {
  private readonly options: CollabBrokerOptions;
  private readonly now: () => number;
  private readonly groups = new Map<string, CollabGroup>();
  private readonly bindings = new Map<string, CollabProcessBinding>();
  private readonly sessionProvenance = new Map<string, Provenance>();
  // IPC can close before the runner observes process exit and checks readiness.
  private readonly pendingCleanupFiles = new Set<string>();
  private readonly authenticatedDisconnects = new Set<string>();
  private readonly verifiedDisconnects = new Set<string>();
  private readonly failedReadiness = new Set<string>();
  private readonly archivedJournalCache = new Map<string, {
    mtimeMs: number;
    size: number;
    parsed: {
      group_id: string;
      latest_seq: number;
      created_at_ms: number;
      updated_at_ms: number;
      messages: CollabMessage[];
      peer_handles: string[];
      unacked_by_peer: Record<string, number>;
      journal_truncated?: boolean;
    };
  }>();
  private readonly issuedSecrets = new Set<string>();
  private readonly connections = new Set<net.Socket>();
  private listener: net.Server | null = null;
  private listening: Promise<string> | null = null;
  private closed = false;
  private waitOrder = 0;

  constructor(options: CollabBrokerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  getActiveSecrets(): string[] {
    return [...this.issuedSecrets];
  }

  redact(text: string) {
    return redactTextSecrets(text, [...this.issuedSecrets, ...(this.options.getExternalSecrets?.() ?? [])]);
  }

  createGroup(conversationId: string, options?: { title?: string | null }): CollabGroup {
    if (this.closed || !isValidConversationId(conversationId)) throw new Error("Cannot create group");
    const now = this.now();
    const title = sanitizeCollabGroupTitle(options?.title);
    const group: CollabGroup = {
      groupId: "cg_" + randomBytes(8).toString("hex"), conversationId, title, status: "active",
      createdAtMs: now, updatedAtMs: now, closedAtMs: null, seq: 0, stateRevision: 0,
      peers: new Map(), messages: [], clientMsgIds: new Map(),
      persistEnabled: this.options.isPersistHistoryEnabled?.() ?? true,
    };
    this.groups.set(group.groupId, group);
    return group;
  }

  setGroupTitle(groupId: string, rawTitle?: string | null): string | null {
    const group = this.groups.get(groupId);
    if (!group) throw new Error("Unknown group");
    const nextTitle = sanitizeCollabGroupTitle(rawTitle);
    if (group.title !== nextTitle) {
      group.title = nextTitle;
      group.updatedAtMs = this.now();
      group.stateRevision += 1;
      this.notifyGroupChanged(group);
    }
    return group.title;
  }

  getGroup(groupId: string) {
    return this.groups.get(groupId);
  }

  private notifyGroupChanged(group: CollabGroup) {
    try { this.options.onGroupChanged?.(group); } catch { /* best-effort signal */ }
  }

  getGroupStatus(groupId: string) {
    const group = this.groups.get(groupId);
    if (!group) throw new Error("Unknown group");
    const peers = [...group.peers.values()];
    const relay_enabled = peers.some(peer => peer.standby || peer.wakeOn.length > 0);
    const settled = group.status === "closed" || peers.every(peer =>
      !peer.wakePending && !["queued", "running", "transitioning"].includes(peer.logicalStatus));
    return {
      group_id: groupId, conversation_id: group.conversationId, title: group.title, status: group.status,
      created_at_ms: group.createdAtMs, updated_at_ms: group.updatedAtMs,
      closed_at_ms: group.closedAtMs, latest_seq: group.seq, message_count: group.messages.length,
      state_revision: group.stateRevision,
      relay_enabled, settled,
      peers: peers.map(peer => ({
        ...describe(peer), current_job_id: peer.currentJobId, session_id: peer.sessionId,
        waiting: Boolean(peer.activeWaiter),
        worktree_path: peer.worktreePath ? this.redact(peer.worktreePath) : null,
        workdir: peer.pinnedRoot ? this.redact(peer.pinnedRoot) : null,
        last_wake_error: peer.lastWakeError,
        job_history: [...peer.jobHistory],
        unacked_count: group.messages.reduce((count, message) => {
          const state = message.recipients[peer.handle];
          return state && state.observation !== "acknowledged" ? count + 1 : count;
        }, 0),
      })),
    };
  }

  listGroups() {
    return [...this.groups.values()]
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
      .map(group => this.getGroupStatus(group.groupId));
  }

  listArchivedGroupIds(limit = 50): string[] {
    const dir = path.join(this.options.dataDir, "collab");
    try {
      if (!fs.lstatSync(dir).isDirectory()) return [];
      const candidates: Array<{ id: string; mtimeMs: number }> = [];
      for (const name of fs.readdirSync(dir)) {
        const match = /^(cg_[a-f0-9]{16})\.jsonl$/.exec(name);
        if (!match) continue;
        const id = match[1]!;
        if (this.groups.has(id)) continue;
        try {
          const stat = fs.lstatSync(path.join(dir, name));
          if (!stat.isFile()) continue;
          candidates.push({ id, mtimeMs: stat.mtimeMs });
        } catch { /* ignore transient file */ }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return candidates.slice(0, limit).map(item => item.id);
    } catch {
      return [];
    }
  }

  readArchivedGroupJournal(groupId: string): {
    group_id: string;
    latest_seq: number;
    created_at_ms: number;
    updated_at_ms: number;
    messages: CollabMessage[];
    peer_handles: string[];
    unacked_by_peer: Record<string, number>;
    journal_truncated?: boolean;
  } | null {
    if (!isValidGroupId(groupId) || this.groups.has(groupId)) return null;
    const file = this.journalPath(groupId);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile()) return null;
      const cached = this.archivedJournalCache.get(groupId);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.parsed;
      }
      const MAX_BYTES = 2 * 1024 * 1024;
      let raw: string;
      let truncated = false;
      if (stat.size > MAX_BYTES) {
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.allocUnsafe(MAX_BYTES);
          const bytesRead = fs.readSync(fd, buf, 0, MAX_BYTES, stat.size - MAX_BYTES);
          const slice = buf.subarray(0, bytesRead).toString("utf8");
          const firstNl = slice.indexOf("\n");
          raw = firstNl >= 0 ? slice.slice(firstNl + 1) : slice;
          truncated = true;
        } finally {
          fs.closeSync(fd);
        }
      } else {
        raw = fs.readFileSync(file, "utf8");
      }
      const messages: CollabMessage[] = [];
      const bySeq = new Map<number, CollabMessage>();
      const peerSet = new Set<string>();
      let createdAt = stat.mtimeMs;
      let updatedAt = stat.mtimeMs;
      let latestSeq = 0;
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let rec: Record<string, unknown>;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || typeof rec !== "object") continue;
        if (rec.type === "message" && typeof rec.seq === "number" && typeof rec.from === "string" &&
            typeof rec.to === "string" && typeof rec.body === "string") {
          const recipients: Record<string, RecipientState> = Object.create(null);
          if (rec.recipients && typeof rec.recipients === "object" && !Array.isArray(rec.recipients)) {
            for (const [handle, state] of Object.entries(rec.recipients as Record<string, unknown>)) {
              if (!state || typeof state !== "object" || Array.isArray(state)) continue;
              const s = state as Partial<RecipientState>;
              recipients[handle] = {
                routing: s.routing === "live" || s.routing === "waiter" ? s.routing : "mailbox",
                delivery: s.delivery === "accepted" || s.delivery === "failed" ? s.delivery : "pending",
                observation: s.observation === "acknowledged" || s.observation === "delivered" ? s.observation : "unread",
                ...(typeof s.deliveredAtMs === "number" ? { deliveredAtMs: s.deliveredAtMs } : {}),
                ...(typeof s.ackedAtMs === "number" ? { ackedAtMs: s.ackedAtMs } : {}),
              };
              if (handle !== "coordinator") peerSet.add(handle);
            }
          }
          if (rec.from !== "coordinator") peerSet.add(rec.from);
          const created = typeof rec.createdAtMs === "number" ? rec.createdAtMs : stat.mtimeMs;
          if (!messages.length || created < createdAt) createdAt = created;
          if (created > updatedAt) updatedAt = created;
          latestSeq = Math.max(latestSeq, rec.seq);
          const msg: CollabMessage = {
            msgId: typeof rec.msgId === "string" ? rec.msgId : `cm_arch_${rec.seq}`,
            groupId,
            seq: rec.seq,
            createdAtMs: created,
            from: rec.from,
            to: rec.to,
            kind: COLLAB_MESSAGE_KINDS.includes(rec.kind as MessageKind) ? (rec.kind as MessageKind) : "note",
            subject: this.redact(typeof rec.subject === "string" ? rec.subject : ""),
            body: this.redact(rec.body),
            recipients,
          };
          messages.push(msg);
          bySeq.set(msg.seq, msg);
        } else if (rec.type === "ack" && typeof rec.handle === "string" && Array.isArray(rec.seqs)) {
          const at = typeof rec.at === "number" ? rec.at : updatedAt;
          if (at > updatedAt) updatedAt = at;
          for (const seq of rec.seqs) {
            const state = typeof seq === "number" ? bySeq.get(seq)?.recipients[rec.handle] : undefined;
            if (state) {
              state.observation = "acknowledged";
              state.ackedAtMs = at;
            }
          }
        } else if (rec.type === "rewind" && typeof rec.handle === "string" && typeof rec.afterSeq === "number") {
          for (const msg of messages) {
            const state = msg.recipients[rec.handle];
            if (state && msg.seq > rec.afterSeq) {
              state.observation = "unread";
              delete state.ackedAtMs;
              delete state.deliveredAtMs;
            }
          }
        }
      }
      const unacked_by_peer: Record<string, number> = Object.create(null);
      for (const handle of peerSet) {
        unacked_by_peer[handle] = messages.reduce((count, msg) => {
          const state = msg.recipients[handle];
          return state && state.observation !== "acknowledged" ? count + 1 : count;
        }, 0);
      }
      const parsed = {
        group_id: groupId, latest_seq: latestSeq, created_at_ms: createdAt, updated_at_ms: updatedAt,
        messages, peer_handles: [...peerSet].sort(), unacked_by_peer,
        ...(truncated ? { journal_truncated: true } : {}),
      };
      this.archivedJournalCache.set(groupId, { mtimeMs: stat.mtimeMs, size: stat.size, parsed });
      return parsed;
    } catch {
      return null;
    }
  }

  updatePeerRuntime(groupId: string, handle: string, patch: Partial<Pick<PeerInfo, "backend" | "harnessId" | "model" | "sandbox">>) {
    const peer = this.peer(groupId, handle);
    peer.backend = patch.backend ?? peer.backend;
    peer.harnessId = patch.harnessId ?? peer.harnessId;
    peer.model = patch.model ?? peer.model;
    peer.sandbox = patch.sandbox ?? peer.sandbox;
    this.group(groupId).updatedAtMs = this.now();
  }

  private group(groupId: string) {
    const group = this.groups.get(groupId);
    if (group?.status !== "active") throw new Error("Unknown or closed group");
    return group;
  }

  private peer(groupId: string, handle: string) {
    const peer = this.group(groupId).peers.get(handle);
    if (!peer) throw new Error("Unknown peer");
    return peer;
  }

  private journalPath(groupId: string) {
    if (!isValidGroupId(groupId)) throw new Error("Invalid group id");
    return path.join(this.options.dataDir, "collab", groupId + ".jsonl");
  }

  private append(group: CollabGroup, record: unknown) {
    group.persistEnabled = this.options.isPersistHistoryEnabled?.() ?? true;
    if (group.persistEnabled) appendJournal(this.journalPath(group.groupId), record);
  }

  deleteGroupJournalIfSafe(groupId: string, hasRemainingRefs: boolean) {
    if (hasRemainingRefs || this.groups.get(groupId)?.status === "active") return false;
    fs.rmSync(this.journalPath(groupId), { force: true });
    return true;
  }

  registerPeer(groupId: string, info: Partial<PeerInfo> & { handle: string; jobId?: string; sessionId?: string }) {
    const group = this.group(groupId);
    if (!isValidPeerHandle(info.handle) || group.peers.has(info.handle)) throw new Error("Invalid or duplicate peer");
    const standby = info.standby === true;
    const explicitWakeOn = info.wakeOn !== undefined ? validateWakeOn(info.wakeOn) : undefined;
    const wakeOn = explicitWakeOn && explicitWakeOn.length > 0
      ? explicitWakeOn
      : standby && explicitWakeOn === undefined
        ? [...DEFAULT_STANDBY_WAKE_ON]
        : [];
    const maxWakeRounds = info.maxWakeRounds !== undefined
      ? validateMaxWakeRounds(info.maxWakeRounds)
      : (standby || wakeOn.length > 0) ? DEFAULT_MAX_WAKE_ROUNDS : 0;
    const peer: CollabLogicalPeer = {
      groupId, conversationId: group.conversationId, handle: info.handle,
      role: info.role ?? "execution", backend: info.backend ?? "codex",
      harnessId: info.harnessId ?? info.backend ?? "codex", model: info.model ?? "",
      sandbox: info.sandbox ?? "read-only", ownedPaths: validateOwnedPaths(info.ownedPaths),
      pinnedRoot: info.pinnedRoot ?? "", canonicalRepoRoot: info.canonicalRepoRoot ?? null,
      repoSubdirPrefix: info.repoSubdirPrefix ?? "", baseCommit: info.baseCommit ?? null,
      worktreePath: info.worktreePath ?? null, worktreeStatus: info.worktreeStatus ?? "shared",
      useWorktree: info.useWorktree === true || Boolean(info.worktreePath),
      standby, wakeOn, maxWakeRounds, wakeCount: 0, wakePending: false, wakeGeneration: 0, wakeReservation: null, lastWakeSeq: 0,
      lastWakeError: null, workspaceVersion: 0, changedFilesRefreshSeq: 0, inFlightChangedFilesRefresh: null,
      changedFiles: null, changedFilesTotalCount: null, changedFilesTruncated: false, changedFilesUpdatedAtMs: null,
      logicalStatus: standby ? "standby" : "queued", transitionLeaseTimer: null, transitionLeaseUntilMs: null,
      currentJobId: null, jobHistory: [], sessionId: info.sessionId ?? null,
      jobGeneration: 0, processGeneration: 0, lastSummary: null,
      activeBinding: null, activeWaiter: null, liveSteerFn: null,
      liveSteerQueue: Promise.resolve(), timelineSink: null,
    };
    group.peers.set(peer.handle, peer);
    group.updatedAtMs = this.now();
    if (info.jobId && !standby) this.attachJobToPeer(groupId, peer.handle, info.jobId);
    if (info.sessionId) this.recordSessionProvenance(info.sessionId, groupId, peer.handle, peer.harnessId);
    this.notifyGroupChanged(group);
    return peer;
  }

  updatePeerWakePolicy(groupId: string, handle: string, patch: { wakeOn?: MessageKind[]; maxWakeRounds?: number }) {
    const peer = this.peer(groupId, handle);
    if (patch.wakeOn !== undefined) peer.wakeOn = validateWakeOn(patch.wakeOn);
    if (patch.maxWakeRounds !== undefined) peer.maxWakeRounds = validateMaxWakeRounds(patch.maxWakeRounds);
    else if (peer.wakeOn.length > 0 && peer.maxWakeRounds === 0) peer.maxWakeRounds = DEFAULT_MAX_WAKE_ROUNDS;
    const group = this.group(groupId);
    group.updatedAtMs = this.now();
    this.notifyGroupChanged(group);
  }

  beginPeerWake(
    groupId: string, handle: string, triggerSeq: number,
    options?: { fromTerminalSettlement?: boolean; coveredSeqs?: number[] },
  ): { ok: true; wakeRound: number; wakeToken: number; previousStatus: CollabLogicalPeer["logicalStatus"] } | { ok: false; reason: string } {
    const group = this.groups.get(groupId);
    if (!group || group.status !== "active") return { ok: false, reason: "group_inactive" };
    const peer = group.peers.get(handle);
    if (!peer) return { ok: false, reason: "unknown_peer" };
    if (peer.wakePending) return { ok: false, reason: "wake_pending" };
    if (peer.wakeCount >= peer.maxWakeRounds) return { ok: false, reason: "wake_budget_exhausted" };
    const allowedStatus =
      peer.logicalStatus === "standby" ||
      peer.logicalStatus === "done" ||
      (options?.fromTerminalSettlement === true &&
        (peer.logicalStatus === "running" || peer.logicalStatus === "queued" || peer.logicalStatus === "transitioning"));
    if (!allowedStatus) return { ok: false, reason: `invalid_status_${peer.logicalStatus}` };
    const previousStatus: "standby" | "done" =
      peer.logicalStatus === "standby" ? "standby" : "done";
    const prevWakeCount = peer.wakeCount;
    const prevLastWakeSeq = peer.lastWakeSeq;
    const wakeToken = (peer.wakeGeneration += 1);
    const maxCoveredSeq = options?.coveredSeqs?.length
      ? Math.max(triggerSeq, ...options.coveredSeqs)
      : triggerSeq;
    this.clearLease(peer);
    if (options?.fromTerminalSettlement === true) {
      this.cancelPeerInFlight(groupId, handle);
    }
    peer.wakePending = true;
    peer.wakeReservation = { token: wakeToken, previousStatus, prevWakeCount, prevLastWakeSeq };
    peer.wakeCount += 1;
    peer.lastWakeSeq = Math.max(peer.lastWakeSeq, maxCoveredSeq);
    peer.lastWakeError = null;
    peer.logicalStatus = "transitioning";
    const duration = this.options.transitionLeaseMs ?? 15_000;
    peer.transitionLeaseUntilMs = this.now() + duration;
    peer.transitionLeaseTimer = setTimeout(() => {
      if (peer.wakePending && peer.wakeGeneration === wakeToken) {
        this.failPeerWake(groupId, handle, previousStatus, "Wake launch transition lease expired", { wakeToken });
      }
    }, duration);
    group.updatedAtMs = this.now();
    this.recheck(group);
    this.notifyGroupChanged(group);
    return { ok: true, wakeRound: peer.wakeCount, wakeToken, previousStatus };
  }

  isWakeTokenCurrent(groupId: string, handle: string, wakeToken: number): boolean {
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    return Boolean(
      group &&
      group.status === "active" &&
      peer &&
      peer.wakePending &&
      peer.wakeGeneration === wakeToken &&
      peer.wakeReservation?.token === wakeToken,
    );
  }

  completePeerWakeLaunch(groupId: string, handle: string, wakeToken?: number): boolean {
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    if (!group || !peer) return false;
    if (wakeToken !== undefined && (peer.wakeGeneration !== wakeToken || !peer.wakePending)) return false;
    this.clearLease(peer);
    peer.wakePending = false;
    peer.wakeReservation = null;
    group.updatedAtMs = this.now();
    this.notifyGroupChanged(group);
    return true;
  }

  failPeerWake(
    groupId: string,
    handle: string,
    restoreStatus: "standby" | "done",
    reason: string,
    options?: { wakeToken?: number; consumeBudget?: boolean },
  ): boolean {
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    if (!group || !peer) return false;
    if (options?.wakeToken !== undefined && peer.wakeGeneration !== options.wakeToken) return false;
    const reservation = peer.wakeReservation;
    this.clearLease(peer);
    peer.wakePending = false;
    peer.wakeReservation = null;
    if (reservation && options?.consumeBudget !== true) {
      peer.wakeCount = reservation.prevWakeCount;
      peer.lastWakeSeq = reservation.prevLastWakeSeq;
    }
    peer.lastWakeError = this.redact(reason);
    if (group.status === "active") {
      peer.logicalStatus = restoreStatus;
    }
    timeline(peer, `⚠ wake failed: ${peer.lastWakeError}`);
    group.updatedAtMs = this.now();
    this.recheck(group);
    this.notifyGroupChanged(group);
    return true;
  }

  snapshotPeer(groupId: string, handle: string): PeerReservationSnapshot | null {
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    if (!group || !peer) return null;
    return {
      groupId,
      handle,
      pinnedRoot: peer.pinnedRoot,
      canonicalRepoRoot: peer.canonicalRepoRoot,
      repoSubdirPrefix: peer.repoSubdirPrefix,
      baseCommit: peer.baseCommit,
      worktreePath: peer.worktreePath,
      worktreeStatus: peer.worktreeStatus,
      ownedPaths: [...peer.ownedPaths],
      useWorktree: peer.useWorktree,
      backend: peer.backend,
      harnessId: peer.harnessId,
      model: peer.model,
      sandbox: peer.sandbox,
      wakeOn: [...peer.wakeOn],
      maxWakeRounds: peer.maxWakeRounds,
      logicalStatus: peer.logicalStatus,
      lastSummary: peer.lastSummary,
      workspaceVersion: peer.workspaceVersion,
      changedFiles: peer.changedFiles ? peer.changedFiles.map(file => ({ ...file })) : null,
      changedFilesTotalCount: peer.changedFilesTotalCount,
      changedFilesTruncated: peer.changedFilesTruncated,
      changedFilesUpdatedAtMs: peer.changedFilesUpdatedAtMs,
    };
  }

  restorePeerSnapshot(snapshot: PeerReservationSnapshot): boolean {
    const group = this.groups.get(snapshot.groupId);
    const peer = group?.peers.get(snapshot.handle);
    if (!group || group.status !== "active" || !peer) return false;
    peer.pinnedRoot = snapshot.pinnedRoot;
    peer.canonicalRepoRoot = snapshot.canonicalRepoRoot;
    peer.repoSubdirPrefix = snapshot.repoSubdirPrefix;
    peer.baseCommit = snapshot.baseCommit;
    peer.worktreePath = snapshot.worktreePath;
    peer.worktreeStatus = snapshot.worktreeStatus;
    peer.ownedPaths = [...snapshot.ownedPaths];
    peer.useWorktree = snapshot.useWorktree;
    peer.backend = snapshot.backend;
    peer.harnessId = snapshot.harnessId;
    peer.model = snapshot.model;
    peer.sandbox = snapshot.sandbox;
    peer.wakeOn = [...snapshot.wakeOn];
    peer.maxWakeRounds = snapshot.maxWakeRounds;
    peer.logicalStatus = snapshot.logicalStatus;
    peer.lastSummary = snapshot.lastSummary;
    peer.workspaceVersion = snapshot.workspaceVersion;
    peer.inFlightChangedFilesRefresh = null;
    peer.changedFiles = snapshot.changedFiles ? snapshot.changedFiles.map(file => ({ ...file })) : null;
    peer.changedFilesTotalCount = snapshot.changedFilesTotalCount;
    peer.changedFilesTruncated = snapshot.changedFilesTruncated;
    peer.changedFilesUpdatedAtMs = snapshot.changedFilesUpdatedAtMs;
    group.updatedAtMs = this.now();
    this.recheck(group);
    this.notifyGroupChanged(group);
    return true;
  }

  removeUnstartedPeer(groupId: string, handle: string): boolean {
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    if (!group || !peer || peer.currentJobId || peer.jobHistory.length > 0) return false;
    this.clearLease(peer);
    group.peers.delete(handle);
    group.updatedAtMs = this.now();
    this.recheck(group);
    this.notifyGroupChanged(group);
    return true;
  }

  findPendingUnreadWakeMessages(groupId: string, handle: string, options?: { maxChars?: number }): CollabMessage[] {
    const group = this.groups.get(groupId);
    if (!group || group.status !== "active") return [];
    const peer = group.peers.get(handle);
    if (!peer || !peer.wakeOn.length || peer.wakePending || peer.wakeCount >= peer.maxWakeRounds) return [];
    const maxChars = options?.maxChars ?? 48_000;
    const pending: CollabMessage[] = [];
    let remaining = maxChars;
    // Match readMailbox(after_seq = firstTrigger.seq - 1, max_chars = maxChars) pagination
    // including intervening non-trigger unacknowledged messages so wake coverage never jumps
    // past an unread trigger sitting on page 2.
    for (const msg of group.messages) {
      const state = msg.recipients[handle];
      if (!state || state.observation === "acknowledged") continue;
      const isEligibleTrigger =
        msg.seq > peer.lastWakeSeq &&
        msg.from !== handle &&
        peer.wakeOn.includes(msg.kind) &&
        state.observation === "unread";
      if (pending.length === 0) {
        if (!isEligibleTrigger) continue;
        const item = this.visibleMessage(msg);
        const size = item.subject.length + item.body.length;
        pending.push(msg);
        if (size > remaining) break;
        remaining -= size;
        continue;
      }
      const item = this.visibleMessage(msg);
      const size = item.subject.length + item.body.length;
      if (size > remaining) break;
      remaining -= size;
      if (isEligibleTrigger) pending.push(msg);
    }
    return pending;
  }

  findPendingUnreadWakeMessage(groupId: string, handle: string): CollabMessage | null {
    return this.findPendingUnreadWakeMessages(groupId, handle)[0] ?? null;
  }

  async refreshPeerChangedFiles(groupId: string, handle: string, signal?: AbortSignal): Promise<void> {
    if (!this.options.inspectPeer) return;
    const group = this.groups.get(groupId);
    const peer = group?.peers.get(handle);
    if (!group || !peer) return;
    if (!peer.pinnedRoot || ["removed", "pruned", "missing"].includes(peer.worktreeStatus)) {
      if (peer.changedFiles !== null || peer.changedFilesTotalCount !== null) {
        peer.changedFiles = null;
        peer.changedFilesTotalCount = null;
        peer.changedFilesTruncated = false;
        peer.changedFilesUpdatedAtMs = this.now();
        this.notifyGroupChanged(group);
      }
      return;
    }
    const workspaceVersion = peer.workspaceVersion;
    if (peer.inFlightChangedFilesRefresh && peer.inFlightChangedFilesRefresh.workspaceVersion === workspaceVersion) {
      return peer.inFlightChangedFilesRefresh.promise;
    }
    const refreshSeq = (peer.changedFilesRefreshSeq += 1);
    const { pinnedRoot, canonicalRepoRoot, repoSubdirPrefix, baseCommit, worktreeStatus, ownedPaths } = peer;
    const task = (async () => {
      try {
        const res = await this.options.inspectPeer!({
          pinnedRoot, canonicalRepoRoot, repoSubdirPrefix, baseCommit, worktreeStatus, ownedPaths: [...ownedPaths],
        }, {
          mode: "status", maxChars: 8000, signal, redact: text => this.redact(text),
        });
        if (peer.workspaceVersion !== workspaceVersion || peer.changedFilesRefreshSeq !== refreshSeq) return;
        if (res.ok && Array.isArray(res.entries)) {
          const totalCount =
            typeof res.total_count === "number" &&
            Number.isSafeInteger(res.total_count) &&
            res.total_count >= res.entries.length
              ? res.total_count
              : res.entries.length;
          peer.changedFilesTotalCount = totalCount;
          peer.changedFilesTruncated = Boolean(res.truncated) || totalCount > 30;
          peer.changedFiles = res.entries.slice(0, 30).map(entry => ({
            path: this.redact(entry.path),
            status: entry.status,
          }));
          peer.changedFilesUpdatedAtMs = this.now();
          this.notifyGroupChanged(group);
        } else {
          peer.changedFiles = null;
          peer.changedFilesTotalCount = null;
          peer.changedFilesTruncated = false;
          peer.changedFilesUpdatedAtMs = this.now();
          this.notifyGroupChanged(group);
        }
      } catch {
        if (peer.workspaceVersion !== workspaceVersion || peer.changedFilesRefreshSeq !== refreshSeq) return;
        peer.changedFiles = null;
        peer.changedFilesTotalCount = null;
        peer.changedFilesTruncated = false;
        peer.changedFilesUpdatedAtMs = this.now();
        this.notifyGroupChanged(group);
      } finally {
        if (peer.inFlightChangedFilesRefresh?.promise === task) {
          peer.inFlightChangedFilesRefresh = null;
        }
      }
    })();
    peer.inFlightChangedFilesRefresh = { workspaceVersion, promise: task };
    return task;
  }

  updatePeerWorkspace(groupId: string, handle: string, workspace: Partial<Workspace>) {
    const peer = this.peer(groupId, handle);
    const ownedPaths = validateOwnedPaths(workspace.ownedPaths ?? peer.ownedPaths);
    const changed =
      (workspace.pinnedRoot !== undefined && workspace.pinnedRoot !== peer.pinnedRoot) ||
      (workspace.worktreePath !== undefined && workspace.worktreePath !== peer.worktreePath) ||
      (workspace.baseCommit !== undefined && workspace.baseCommit !== peer.baseCommit) ||
      (workspace.worktreeStatus !== undefined && workspace.worktreeStatus !== peer.worktreeStatus);
    Object.assign(peer, workspace, { ownedPaths });
    if (changed) {
      peer.workspaceVersion += 1;
      peer.inFlightChangedFilesRefresh = null;
      peer.changedFiles = null;
      peer.changedFilesTotalCount = null;
      peer.changedFilesTruncated = false;
    }
  }

  private *worktreePeers(worktreePath: string) {
    const target = normalizeContainmentPath(worktreePath);
    for (const group of this.groups.values()) {
      for (const peer of group.peers.values()) {
        if (peer.worktreePath && normalizeContainmentPath(peer.worktreePath) === target) yield peer;
      }
    }
  }

  hasWorktreePin(worktreePath: string) {
    for (const peer of this.worktreePeers(worktreePath)) {
      if (this.groups.get(peer.groupId)?.status === "active" &&
          !["removed", "pruned", "missing"].includes(peer.worktreeStatus)) return true;
    }
    return false;
  }

  updateWorktreeStatus(worktreePath: string, status: CollabWorktreeStatus) {
    for (const peer of this.worktreePeers(worktreePath)) {
      if (peer.worktreeStatus !== status) {
        peer.worktreeStatus = status;
        peer.workspaceVersion += 1;
        peer.inFlightChangedFilesRefresh = null;
        if (["removed", "pruned", "missing"].includes(status)) {
          peer.changedFiles = null;
          peer.changedFilesTotalCount = null;
          peer.changedFilesTruncated = false;
        }
      }
    }
  }

  recordSessionProvenance(sessionId: string, groupId: string, peerHandle: string, scope = "") {
    scope = scope.trim().toLowerCase();
    const peer = this.peer(groupId, peerHandle);
    const key = scopedSessionKey(sessionId, scope);
    const prior = this.sessionProvenance.get(key);
    if (prior && (prior.groupId !== groupId || prior.peerHandle !== peerHandle)) {
      throw new Error("Session already belongs to another peer");
    }
    const originalId = prior?.sessionId ?? sessionId;
    this.sessionProvenance.set(key, { scope, sessionId: originalId, conversationId: peer.conversationId, groupId, peerHandle });
    peer.sessionId = originalId;
  }

  getSessionProvenance(sessionId: string, scope?: string) {
    if (scope?.trim()) {
      return this.sessionProvenance.get(scopedSessionKey(sessionId, scope)) ??
        this.sessionProvenance.get(scopedSessionKey(sessionId, ""));
    }
    let match: Provenance | undefined;
    for (const entry of this.sessionProvenance.values()) {
      if (normalizeSessionKey(entry.sessionId) !== normalizeSessionKey(sessionId)) continue;
      if (match && (match.conversationId !== entry.conversationId || match.groupId !== entry.groupId ||
          match.peerHandle !== entry.peerHandle)) {
        throw new Error("Ambiguous session_id across multiple harnesses/conversations; specify harness.");
      }
      match = entry;
    }
    return match;
  }

  listSessionProvenances(): Provenance[] {
    return [...this.sessionProvenance.values()].map(entry => ({ ...entry }));
  }

  buildCollabPromptPreamble(groupId: string, peerHandle: string) {
    const group = this.group(groupId);
    const peer = this.peer(groupId, peerHandle);
    const peers = [...group.peers.values()];
    const hasIsolatedWorktree = peers.some(p => p.handle !== peer.handle && (p.worktreePath || p.useWorktree));
    const hasRelayPeer = peers.some(p => p.standby || p.wakeOn.length > 0);
    return [
      `You are @${peer.handle} in group ${groupId}. owned_paths=${JSON.stringify(peer.ownedPaths)}`,
      ...peers.map(p => {
        const ws = p.worktreePath || p.useWorktree ? "worktree" : "shared";
        const relay = (p.standby || p.wakeOn.length > 0)
          ? ` wake_on=${JSON.stringify(p.wakeOn)} (${p.wakeCount}/${p.maxWakeRounds})`
          : "";
        return `@${p.handle} [${p.role}, ${p.sandbox}, ${p.logicalStatus}, workspace=${ws}${relay}] owned_paths=${JSON.stringify(p.ownedPaths)}`;
      }),
      "Use collab_list_peers (pass include_changes=true for fresh changed-file summaries) for progress. Call collab_inspect_peer before guessing peer edits.",
      ...(hasIsolatedWorktree
        ? ["Peers with workspace=worktree edit in isolated directories not visible in your local cwd; use collab_inspect_peer(peer=..., mode='status'|'diff'|'read') to inspect their changes."]
        : []),
      ...(hasRelayPeer
        ? ["Standby/auto-wake peers activate automatically when you send them a message with a matching kind (for example kind='handoff' or 'review_finding')."]
        : []),
      "Use collab_send_message only for handoffs, questions, review findings, blockers, and decisions.",
      "Do not send acknowledgements or small talk as separate messages. Use ack_seqs for processed messages with collab_read_mailbox or collab_wait_message.",
      "If collab_wait_message returns peer_terminated, deadlock_detected, slot_starvation, or timeout, do not blindly re-wait. Inspect peers, continue work, or report back.",
    ].join("\n");
  }

  registerLiveSteer(groupId: string, handle: string, fn: CollabLogicalPeer["liveSteerFn"]) {
    // Closing a group already clears its hooks, possibly before runTurn settles.
    if (!fn && this.groups.get(groupId)?.status === "closed") return;
    this.peer(groupId, handle).liveSteerFn = fn;
  }

  registerTimelineSink(groupId: string, handle: string, fn: CollabLogicalPeer["timelineSink"]) {
    this.peer(groupId, handle).timelineSink = fn;
  }

  private clearLease(peer: CollabLogicalPeer) {
    if (peer.transitionLeaseTimer) clearTimeout(peer.transitionLeaseTimer);
    peer.transitionLeaseTimer = null;
    peer.transitionLeaseUntilMs = null;
  }

  cancelPeerInFlight(groupId: string, handle: string) {
    const peer = this.peer(groupId, handle);
    peer.activeWaiter?.finish({ reason: "cancelled" });
    if (peer.activeBinding) this.revokeBinding(peer.activeBinding.bindingId);
    peer.liveSteerFn = null;
    peer.liveSteerQueue = Promise.resolve();
  }

  attachJobToPeer(
    groupId: string, handle: string, jobId: string, sessionId?: string,
    options?: { allowReplacementForJobId?: string | null },
  ) {
    const peer = this.peer(groupId, handle);
    if (peer.currentJobId && peer.currentJobId !== jobId &&
        (peer.logicalStatus === "queued" || peer.logicalStatus === "running") &&
        options?.allowReplacementForJobId !== peer.currentJobId) {
      throw new Error(`Peer @${handle} already has an active job (${peer.currentJobId}).`);
    }
    if (sessionId) this.recordSessionProvenance(sessionId, groupId, handle, peer.harnessId);
    if (peer.currentJobId === jobId) return peer;
    this.cancelPeerInFlight(groupId, handle);
    this.clearLease(peer);
    peer.currentJobId = jobId;
    peer.jobHistory.push(jobId);
    peer.jobGeneration++;
    peer.logicalStatus = "queued";
    const group = this.group(groupId);
    this.recheck(group);
    this.notifyGroupChanged(group);
    return peer;
  }

  markPeerRunning(groupId: string, handle: string) {
    const peer = this.peer(groupId, handle);
    this.clearLease(peer);
    peer.logicalStatus = "running";
    const group = this.group(groupId);
    this.recheck(group);
    this.notifyGroupChanged(group);
  }

  markPeerTransitioning(groupId: string, handle: string, fallback: Terminal = "error", summary?: string) {
    const peer = this.peer(groupId, handle);
    this.cancelPeerInFlight(groupId, handle);
    this.clearLease(peer);
    peer.logicalStatus = "transitioning";
    const duration = this.options.transitionLeaseMs ?? 15_000;
    peer.transitionLeaseUntilMs = this.now() + duration;
    peer.transitionLeaseTimer = setTimeout(() => {
      this.markPeerTerminal(groupId, handle, fallback, summary ?? "Transition lease expired");
    }, duration);
    const group = this.group(groupId);
    this.recheck(group);
    this.notifyGroupChanged(group);
  }

  markPeerTerminal(groupId: string, handle: string, status: Terminal, summary: string | null = null) {
    const peer = this.peer(groupId, handle);
    this.clearLease(peer);
    this.cancelPeerInFlight(groupId, handle);
    peer.wakePending = false;
    peer.logicalStatus = status;
    peer.lastSummary = summary === null ? null : this.redact(summary);
    const group = this.group(groupId);
    this.recheck(group);
    this.notifyGroupChanged(group);
  }

  closeGroup(groupId: string) {
    const group = this.groups.get(groupId);
    if (!group || group.status === "closed") return;
    for (const peer of group.peers.values()) {
      this.clearLease(peer);
      this.cancelPeerInFlight(groupId, peer.handle);
      peer.wakePending = false;
      if (!terminal(peer)) peer.logicalStatus = "cancelled";
    }
    group.status = "closed";
    group.closedAtMs = group.updatedAtMs = this.now();
    this.notifyGroupChanged(group);
  }

  private removeFile(file: string) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!this.pendingCleanupFiles.has(file)) {
          this.pendingCleanupFiles.add(file);
          setTimeout(() => {
            if (this.pendingCleanupFiles.delete(file)) this.removeFile(file);
          }, 500).unref();
        }
        return;
      }
    }
    this.pendingCleanupFiles.delete(file);
  }

  close() {
    this.closed = true;
    for (const groupId of this.groups.keys()) this.closeGroup(groupId);
    for (const file of [...this.pendingCleanupFiles]) this.removeFile(file);
    this.authenticatedDisconnects.clear();
    this.verifiedDisconnects.clear();
    this.failedReadiness.clear();
    this.stopListener();
  }

  listGroupMessages(groupId: string, afterSeq = 0) {
    const group = this.groups.get(groupId);
    if (!group) throw new Error("Unknown group");
    return group.messages.filter(msg => msg.seq > afterSeq).map(msg => this.visibleMessage(msg));
  }

  private visibleMessage(msg: CollabMessage) {
    return { ...msg, subject: this.redact(msg.subject), body: this.redact(msg.body) };
  }

  coordinatorPost(groupId: string, params: SendParams) {
    return this.sendMessage(groupId, "coordinator", params);
  }

  sendMessage(groupId: string, senderHandle: string, params: SendParams): CollabMessage & { deduped: boolean } {
    const group = this.group(groupId);
    const sender = senderHandle === "coordinator" ? undefined : this.peer(groupId, senderHandle);
    const { to, kind = "note", subject = "", body, client_msg_id: clientId } = params;
    if (to === senderHandle || (to !== "all" && to !== "coordinator" && !group.peers.has(to))) {
      throw new Error("Unknown recipient or self-send");
    }
    if (!COLLAB_MESSAGE_KINDS.includes(kind) || typeof subject !== "string" || typeof body !== "string" ||
        (clientId !== undefined && (typeof clientId !== "string" || !clientId))) throw new Error("Invalid message");
    if (body.length > MAX_MESSAGE_BODY_CHARS) throw new Error("Message body exceeds 32000 characters");
    if (subject.length > MAX_MESSAGE_SUBJECT_CHARS) throw new Error("Message subject exceeds 512 characters");
    const key = clientId && senderHandle + ":" + clientId;
    const payloadHash = createHash("sha256").update(JSON.stringify([to, kind, subject, body])).digest("hex");
    const previous = key && group.clientMsgIds.get(key);
    if (previous) {
      if (previous.payloadHash !== payloadHash) throw new Error("Conflicting client_msg_id");
      return { ...this.visibleMessage(group.messages[previous.seq - 1]!), deduped: true };
    }
    const handles = to === "all" ? [...group.peers.keys()].filter(name => name !== senderHandle) : [to];
    // A valid handle (for example "constructor") can also be an Object property.
    const recipients: Record<string, RecipientState> = Object.create(null);
    for (const handle of handles) {
      recipients[handle] = { routing: "mailbox", delivery: "pending", observation: "unread" };
    }
    const msg: CollabMessage = {
      msgId: "cm_" + randomBytes(8).toString("hex"), groupId, seq: group.seq + 1,
      createdAtMs: this.now(), from: senderHandle, to, kind,
      subject: this.redact(subject), body: this.redact(body),
      recipients,
    };
    if (msg.subject.length + msg.body.length > 48_000) throw new Error("Redacted message exceeds mailbox page size");
    this.append(group, { type: "message", ...msg });
    group.messages.push(msg);
    group.seq = msg.seq;
    group.stateRevision += 1;
    group.updatedAtMs = msg.createdAtMs;
    if (key) group.clientMsgIds.set(key, { seq: msg.seq, msgId: msg.msgId, payloadHash });
    timeline(sender, `→ @${to} [${kind}] #${msg.seq}`);
    for (const handle of handles) {
      const peer = group.peers.get(handle);
      if (peer) this.route(peer, msg);
    }
    try { this.options.onMessageSent?.(group, msg); } catch { /* best-effort relay hook */ }
    this.notifyGroupChanged(group);
    return { ...msg, deduped: false };
  }

  private route(peer: CollabLogicalPeer, msg: CollabMessage) {
    const state = msg.recipients[peer.handle]!;
    const accepted = (routing: "live" | "waiter") => {
      state.routing = routing;
      state.delivery = "accepted";
      if (state.observation === "unread") state.observation = "delivered";
      state.deliveredAtMs ??= this.now();
      const group = this.groups.get(peer.groupId);
      if (group) {
        group.stateRevision += 1;
        this.notifyGroupChanged(group);
      }
      timeline(peer, `← @${msg.from} [${routing}] #${msg.seq}`);
    };
    if (this.options.canLiveSteer && !this.options.canLiveSteer(peer.groupId, peer.handle)) {
      timeline(peer, `← @${msg.from} [mailbox] #${msg.seq} (live delivery blocked by policy)`);
      return;
    }
    if (peer.activeWaiter?.matches(msg)) {
      const waiter = peer.activeWaiter;
      accepted("waiter");
      waiter.deliver();
      return;
    }
    const steer = peer.liveSteerFn;
    if (!steer || peer.logicalStatus !== "running") return;
    const generation = peer.jobGeneration;
    const binding = peer.activeBinding;
    const current = () => peer.jobGeneration === generation && peer.activeBinding === binding &&
      peer.liveSteerFn === steer && peer.logicalStatus === "running" &&
      (!this.options.canLiveSteer || this.options.canLiveSteer(peer.groupId, peer.handle));
    peer.liveSteerQueue = peer.liveSteerQueue.then(async () => {
      if (!current() || state.observation !== "unread") return;
      try {
        if (await steer(notice(this.visibleMessage(msg))) && current()) {
          accepted("live");
          return;
        }
      } catch { /* Keep the durable mailbox delivery pending. */ }
      if (current()) timeline(peer, `← @${msg.from} [mailbox] #${msg.seq}`);
    });
  }

  private acknowledge(group: CollabGroup, handle: string, seqs?: number[]) {
    if (seqs === undefined) return;
    if (!Array.isArray(seqs)) throw new Error("Invalid ack_seqs");
    const pending = [...new Set(seqs)].filter(seq => {
      const state = group.messages[integer(seq, 1) - 1]?.recipients[handle];
      return state && state.observation !== "acknowledged";
    });
    if (!pending.length) return;
    const now = this.now();
    this.append(group, { type: "ack", handle, seqs: pending, at: now });
    for (const seq of pending) {
      const state = group.messages[seq - 1]!.recipients[handle]!;
      state.observation = "acknowledged";
      state.ackedAtMs = now;
    }
    group.stateRevision += 1;
    group.updatedAtMs = now;
    this.notifyGroupChanged(group);
  }

  resetPeerObservationAfterRewind(groupId: string, handle: string, afterSeq = 0) {
    const group = this.group(groupId);
    this.peer(groupId, handle);
    this.append(group, { type: "rewind", handle, afterSeq });
    for (const msg of group.messages) {
      const state = msg.recipients[handle];
      if (state && msg.seq > afterSeq) {
        state.observation = "unread";
        delete state.ackedAtMs;
        delete state.deliveredAtMs;
      }
    }
    group.stateRevision += 1;
    this.notifyGroupChanged(group);
  }

  private mailboxFilter(group: CollabGroup, handle: string, params: MailParams, wait: boolean) {
    const after = integer(params.after_seq ?? 0, 0);
    const max = integer(params.max_chars ?? 16000, 1, 48000);
    const from = typeof params.from === "string" ? [params.from] : params.from;
    if (from !== undefined && (!Array.isArray(from) || !from.length ||
        from.some(name => name === handle || (!group.peers.has(name) && (wait || name !== "coordinator"))))) {
      throw new Error("Unknown sender or self-wait");
    }
    const matches = (msg: CollabMessage) => {
      const state = msg.recipients[handle];
      return !!state && msg.seq > after && (!from || from.includes(msg.from)) &&
        ((!wait && params.include_acknowledged === true) || state.observation !== "acknowledged");
    };
    return { matches, max, after, from };
  }

  readMailbox(groupId: string, callerHandle: string, params: MailParams = {}) {
    const group = this.group(groupId);
    if (callerHandle !== "coordinator") this.peer(groupId, callerHandle);
    this.acknowledge(group, callerHandle, params.ack_seqs);
    const filter = this.mailboxFilter(group, callerHandle, params, false);
    const messages: CollabMessage[] = [];
    let remaining = filter.max;
    let truncated = false;
    let lastCompleteSeq = filter.after;
    let unacked_count = 0;
    let stateChanged = false;
    for (const msg of group.messages) {
      const state = msg.recipients[callerHandle];
      if (state && state.observation !== "acknowledged") unacked_count++;
      if (truncated || !filter.matches(msg)) continue;
      const item = this.visibleMessage(msg);
      const size = item.subject.length + item.body.length;
      if (size > remaining) {
        truncated = true;
        if (messages.length) continue;
        item.subject = item.subject.slice(0, remaining);
        item.body = item.body.slice(0, remaining - item.subject.length);
        messages.push(item);
        continue;
      }
      lastCompleteSeq = msg.seq;
      if (state?.observation === "unread") {
        state.observation = "delivered";
        state.deliveredAtMs = this.now();
        stateChanged = true;
      }
      messages.push(item);
      remaining -= size;
    }
    if (stateChanged) {
      group.stateRevision += 1;
      this.notifyGroupChanged(group);
    }
    return { messages, unacked_count, latest_seq: group.seq, truncated, next_after_seq: truncated ? lastCompleteSeq : null };
  }

  async waitMessage(groupId: string, handle: string, params: MailParams = {},
    signal?: AbortSignal, bindingId?: string): Promise<WaitResult> {
    const group = this.group(groupId);
    const peer = this.peer(groupId, handle);
    this.acknowledge(group, handle, params.ack_seqs);
    if (this.options.canLiveSteer && !this.options.canLiveSteer(groupId, handle)) {
      throw new Error("Live collaboration delivery is blocked while audit-only mode is enabled.");
    }
    const filter = this.mailboxFilter(group, handle, params, true);
    const timeout = validateWaitTimeoutSeconds(params.timeout_seconds);
    if (peer.activeWaiter) throw new Error("Peer already waiting");
    if (signal?.aborted || terminal(peer)) return { reason: "cancelled" };
    const targets = [...group.peers.values()].filter(target =>
      target !== peer && (!filter.from || filter.from.includes(target.handle)));
    const read = () => this.readMailbox(groupId, handle, {
      ...params, ack_seqs: undefined, include_acknowledged: false,
    });
    if (group.messages.some(filter.matches)) return { reason: "message", ...read() };
    if (targets.every(terminal)) return { reason: "peer_terminated", peers: targets.map(describe) };
    return new Promise<WaitResult>(resolve => {
      const abort = () => finish({ reason: "cancelled" });
      const timer = setTimeout(() => finish({ reason: "timeout" }), timeout * 1000);
      const finish = (result: WaitResult) => {
        if (peer.activeWaiter?.finish !== finish) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        peer.activeWaiter = null;
        resolve(result);
      };
      peer.activeWaiter = {
        order: ++this.waitOrder, bindingId, waitTargets: targets, matches: filter.matches,
        deliver: () => finish({ reason: "message", ...read() }), finish,
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.recheck(group);
    });
  }

  reevaluateWaiters(): void {
    for (const group of this.groups.values()) {
      if (group.status === "active") this.recheck(group);
    }
  }

  private recheck(group: CollabGroup) {
    group.updatedAtMs = this.now();
    for (const peer of group.peers.values()) {
      const waiter = peer.activeWaiter;
      if (waiter?.waitTargets.every(terminal)) {
        waiter.finish({ reason: "peer_terminated", peers: waiter.waitTargets.map(describe) });
      }
    }
    for (;;) {
      const cycle = blockingSink(group.peers.values());
      if (!cycle) break;
      const newest = cycle.reduce((a, b) => a.activeWaiter!.order > b.activeWaiter!.order ? a : b);
      newest.activeWaiter!.finish({
        reason: "deadlock_detected", cycle: cycle.map(member => member.handle),
        detail: "All live targets are waiting within this cycle.",
      });
    }
    const slots = this.options.getSemaphoreSnapshot?.();
    if (!slots) return;
    const waiting = new Set<string>();
    const waiters: ActiveWaiter[] = [];
    for (const current of this.groups.values()) {
      for (const peer of current.peers.values()) {
        if (!peer.activeWaiter) continue;
        waiters.push(peer.activeWaiter);
        if (peer.currentJobId) waiting.add(peer.currentJobId);
      }
    }
    const allWaiting = slots.active > 0 && slots.activeOwners.length === slots.active &&
      slots.activeOwners.every(id => waiting.has(id));
    if (this.options.isParallelEnabled?.() && slots.max > 1 && !allWaiting) return;
    for (const waiter of waiters) {
      const blocked = waiter.waitTargets.find(target => target.logicalStatus === "queued" &&
        (slots.active >= slots.max || (target.currentJobId && slots.queuedOwners.includes(target.currentJobId))));
      if (blocked) waiter.finish({
        reason: "slot_starvation", detail: `@${blocked.handle} is queued for a worker slot.`,
      });
    }
  }

  private ensureListener(): Promise<string> {
    if (this.listening) return this.listening;
    const windows = process.platform === "win32";
    let endpoint = `\\\\.\\pipe\\ho-c-${process.pid}-${randomBytes(16).toString("hex")}`;
    if (!windows) {
      endpoint = path.join(os.tmpdir(), "ho-" + randomBytes(6).toString("hex"), "c.sock");
      if (Buffer.byteLength(endpoint) > (process.platform === "darwin" ? 103 : 107)) {
        endpoint = path.join("/tmp", "ho-" + randomBytes(5).toString("hex"), "c.sock");
      }
      fs.mkdirSync(path.dirname(endpoint), { mode: 0o700 });
    }
    const server = net.createServer(socket => this.accept(socket));
    this.listener = server;
    this.listening = new Promise((resolve, reject) => {
      server.once("close", () => {
        if (!windows) {
          unlink(endpoint);
          try { fs.rmdirSync(path.dirname(endpoint)); } catch {}
        }
        reject(new Error("Collaboration listener closed"));
      });
      server.on("error", reject);
      server.listen(endpoint, () => {
        try {
          if (!windows) fs.chmodSync(endpoint, 0o600);
          resolve(endpoint);
        } catch (error) {
          reject(error);
        }
      });
    });
    return this.listening;
  }

  private stopListener() {
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    this.listener?.close();
    this.listener = null;
    this.listening = null;
  }

  async createBinding(groupId: string, peerHandle: string, jobId: string,
    harness: CollabHarness): Promise<CollabProcessBinding> {
    const peer = this.peer(groupId, peerHandle);
    if (peer.currentJobId !== jobId || terminal(peer) || peer.logicalStatus === "transitioning") {
      throw new Error("Inactive job");
    }
    if (peer.activeBinding) this.revokeBinding(peer.activeBinding.bindingId);
    const dir = path.join(this.options.dataDir, "collab-tmp");
    privateDir(dir);
    const bindingId = "cb_" + randomBytes(8).toString("hex");
    const token = randomBytes(32).toString("hex");
    this.issuedSecrets.add(token);
    const binding: CollabProcessBinding = {
      bindingId, groupId, peerHandle, jobId, harness, jobGeneration: peer.jobGeneration,
      processGeneration: ++peer.processGeneration, bootstrapPath: path.join(dir, `bs-${bindingId}.json`),
      tokenHash: createHash("sha256").update(token).digest(), bootstrapConsumed: false,
      activeSocket: null, mcpAuthenticated: false, toolsVerified: false, readyFailed: false, revoked: false, cleanupFiles: [], requests: new Map(),
    };
    peer.activeBinding = binding;
    this.bindings.set(bindingId, binding);
    try {
      const endpoint = await this.ensureListener();
      if (binding.revoked) throw new Error("Binding revoked");
      fs.writeFileSync(binding.bootstrapPath, JSON.stringify({
        endpoint, binding_id: bindingId, token, group_id: groupId, peer_handle: peerHandle,
      }), { flag: "wx", mode: 0o600 });
      if (harness === "pi") {
        binding.readyTimer = setTimeout(() => {
          if (binding.revoked || binding.toolsVerified || peer.activeBinding !== binding) return;
          const detail = "Pi collaboration extension did not report tool readiness within timeout.";
          this.failPiReadiness(binding, detail);
        }, this.options.piReadyTimeoutMs ?? 15_000);
        binding.readyTimer.unref();
      }
      return binding;
    } catch (error) {
      this.revokeBinding(bindingId);
      throw error;
    }
  }

  private failPiReadiness(binding: CollabProcessBinding, detail: string) {
    binding.readyFailed = true;
    this.revokeBinding(binding.bindingId, detail);
    this.options.onReadyFailed?.(binding, detail);
  }

  wasBindingReadyFailed(bindingId: string): boolean {
    return this.failedReadiness.has(bindingId);
  }

  isBindingReadyVerified(bindingId: string): boolean {
    const binding = this.bindings.get(bindingId);
    if (!binding) return this.verifiedDisconnects.has(bindingId);
    return binding.harness !== "pi" || binding.toolsVerified;
  }

  isBindingMcpAuthenticated(bindingId: string) {
    return this.bindings.get(bindingId)?.mcpAuthenticated ?? this.authenticatedDisconnects.has(bindingId);
  }

  revokeBinding(bindingId: string, reason = "Binding revoked") {
    this.authenticatedDisconnects.delete(bindingId);
    this.verifiedDisconnects.delete(bindingId);
    const binding = this.bindings.get(bindingId);
    if (!binding) {
      this.failedReadiness.delete(bindingId);
      return;
    }
    // The runner checks the outcome after revocation and calls cleanup once it is done.
    if (binding.readyFailed) this.failedReadiness.add(bindingId);
    clearTimeout(binding.readyTimer);
    binding.revoked = true;
    this.bindings.delete(bindingId);
    const peer = this.groups.get(binding.groupId)?.peers.get(binding.peerHandle);
    if (peer?.activeBinding === binding) peer.activeBinding = null;
    if (peer?.activeWaiter?.bindingId === bindingId) peer.activeWaiter.finish({ reason: "cancelled" });
    this.removeFile(binding.bootstrapPath);
    for (const file of binding.cleanupFiles) this.removeFile(file);
    binding.activeSocket?.destroy();
    binding.activeSocket = null;
    for (const controller of binding.requests.values()) controller.abort(new Error(reason));
    binding.requests.clear();
    if (!this.bindings.size) this.stopListener();
  }

  private authorized(binding: CollabProcessBinding, socket: net.Socket) {
    const peer = this.groups.get(binding.groupId)?.peers.get(binding.peerHandle);
    return !socket.destroyed && !binding.revoked && peer?.activeBinding === binding &&
      binding.activeSocket === socket;
  }

  private accept(socket: net.Socket) {
    socket.on("error", () => socket.destroy());
    if (this.connections.size >= (this.options.maxConnections ?? 128)) {
      socket.destroy();
      return;
    }
    this.connections.add(socket);
    const timeout = setTimeout(() => socket.destroy(), this.options.authTimeoutMs ?? 5000);
    let binding: CollabProcessBinding | undefined;
    socket.once("close", () => {
      clearTimeout(timeout);
      this.connections.delete(socket);
      if (binding?.activeSocket === socket) {
        this.revokeBinding(binding.bindingId);
        if (binding.mcpAuthenticated) this.authenticatedDisconnects.add(binding.bindingId);
        if (binding.harness === "pi" && binding.toolsVerified) this.verifiedDisconnects.add(binding.bindingId);
      }
    });
    let chunks: Buffer[] = [];
    let length = 0;
    socket.on("data", (chunk: Buffer) => {
      let start = 0;
      try {
        while (start < chunk.length && !socket.destroyed) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          length += part.length;
          if (length > (binding ? 2 * 1024 * 1024 : 65536)) {
            socket.destroy();
            return;
          }
          chunks.push(part);
          if (end < 0) return;
          start = end + 1;
          const frame = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
          length = 0;
          chunks = [];
          if (!binding) {
            const candidate = this.bindings.get(frame.binding_id);
            if (frame.type !== "auth" || !candidate || candidate.revoked || candidate.bootstrapConsumed ||
                typeof frame.token !== "string" || !/^[a-f0-9]{64}$/.test(frame.token) ||
                Buffer.from(frame.token, "hex").length !== 32 ||
                !timingSafeEqual(candidate.tokenHash, createHash("sha256").update(frame.token).digest()) ||
                this.peer(candidate.groupId, candidate.peerHandle).activeBinding !== candidate) {
              socket.destroy();
              return;
            }
            binding = candidate;
            clearTimeout(timeout);
            binding.mcpAuthenticated = true;
            binding.bootstrapConsumed = true;
            this.removeFile(binding.bootstrapPath);
            binding.activeSocket = socket;
            socket.write(JSON.stringify({
              type: "auth_ok", binding_id: binding.bindingId, group_id: binding.groupId, peer_handle: binding.peerHandle,
            }) + "\n");
            continue;
          }
          if (!this.authorized(binding, socket)) {
            socket.destroy();
            return;
          }
          const id = frame.id;
          if (typeof id !== "number" && typeof id !== "string") throw new Error("Invalid id");
          if (frame.type === "cancel") {
            binding.requests.get(id)?.abort();
          } else {
            if (binding.requests.has(id)) throw new Error("Duplicate request");
            void this.respond(binding, socket, id, frame.op, frame.params ?? {});
          }
        }
      } catch {
        socket.destroy();
      }
    });
  }

  private async respond(binding: CollabProcessBinding, socket: net.Socket, id: RequestId,
    op: string, params: Record<string, unknown>) {
    const controller = new AbortController();
    binding.requests.set(id, controller);
    const send = (response: object) => {
      if (this.authorized(binding, socket)) socket.write(JSON.stringify({ id, ...response }) + "\n");
    };
    try {
      const result = await this.dispatch(binding, op, params, controller.signal);
      if (controller.signal.aborted) send({ error: "Cancelled" });
      else send({ result });
    } catch (error) {
      send({ error: this.redact(error instanceof Error ? error.message : String(error)) });
    } finally {
      binding.requests.delete(id);
    }
  }

  private dispatch(binding: CollabProcessBinding, op: string, params: Record<string, unknown>, signal: AbortSignal) {
    const { groupId, peerHandle } = binding;
    if (binding.harness === "pi" && !binding.toolsVerified && op !== "ready") {
      throw new Error("Pi collaboration extension has not verified tools yet.");
    }
    switch (op) {
      case "ready": {
        clearTimeout(binding.readyTimer);
        binding.toolsVerified = params.tools_verified === true;
        if (binding.toolsVerified) return { ok: true };
        const details = ["missing", "shadowed"].flatMap(key => {
          const values = params[key];
          return Array.isArray(values) && values.length
            ? [key + ": " + values.filter(v => typeof v === "string").join(", ").slice(0, 200)]
            : [];
        });
        const detail = ["Pi collaboration tool verification failed", ...details].join(". ");
        this.failPiReadiness(binding, detail);
        throw new Error(detail);
      }
      case "collab_list_peers": {
        const group = this.group(groupId);
        if (params.include_changes === true && this.options.inspectPeer) {
          const timeoutController = new AbortController();
          const timer = setTimeout(() => timeoutController.abort(), 5000);
          timer.unref?.();
          const combined = typeof AbortSignal.any === "function"
            ? AbortSignal.any([signal, timeoutController.signal])
            : signal;
          const peers = [...group.peers.values()].filter(peer => Boolean(peer.pinnedRoot));
          return Promise.allSettled(peers.map(peer => this.refreshPeerChangedFiles(groupId, peer.handle, combined)))
            .finally(() => clearTimeout(timer))
            .then(() => ({
              group_id: groupId, peer_handle: peerHandle,
              peers: [...this.group(groupId).peers.values()].map(describe),
            }));
        }
        return { group_id: groupId, peer_handle: peerHandle, peers: [...group.peers.values()].map(describe) };
      }
      case "collab_send_message":
        if (typeof params.to !== "string" || typeof params.body !== "string") throw new Error("Missing recipient or body");
        return this.sendMessage(groupId, peerHandle, { ...params, to: params.to, body: params.body });
      case "collab_read_mailbox":
        return this.readMailbox(groupId, peerHandle, params);
      case "collab_wait_message":
        return this.waitMessage(groupId, peerHandle, params, signal, binding.bindingId);
      case "collab_inspect_peer": {
        const { peer, mode } = params;
        if (typeof peer !== "string" || (mode !== "status" && mode !== "diff" && mode !== "read")) {
          throw new Error("Invalid inspection target or mode");
        }
        if ((params.path !== undefined && typeof params.path !== "string") ||
            (params.cursor !== undefined && typeof params.cursor !== "string") ||
            (params.paths !== undefined && (!Array.isArray(params.paths) ||
              params.paths.some(item => typeof item !== "string")))) {
          throw new Error("Invalid inspection parameters");
        }
        const target = this.peer(groupId, peer);
        if (!target.pinnedRoot) return {
          ok: false, error_code: "peer_worktree_unavailable", error: "peer worktree unavailable",
          mode, worktree_status: target.worktreeStatus,
          is_git_repo: Boolean(target.canonicalRepoRoot), truncated: false,
        };
        if (!this.options.inspectPeer) throw new Error("Inspection unavailable");
        const { pinnedRoot, canonicalRepoRoot, repoSubdirPrefix, baseCommit, worktreeStatus, ownedPaths } = target;
        return this.options.inspectPeer({
          pinnedRoot, canonicalRepoRoot, repoSubdirPrefix, baseCommit, worktreeStatus, ownedPaths: [...ownedPaths],
        }, {
          mode, path: params.path, paths: params.paths, cursor: params.cursor,
          startLine: params.start_line === undefined ? undefined : integer(params.start_line, 1),
          maxLines: params.max_lines === undefined ? undefined : integer(params.max_lines, 1),
          maxChars: params.max_chars === undefined ? undefined : integer(params.max_chars, 1, 48000),
          signal, redact: text => this.redact(text),
        });
      }
      default: throw new Error("Unknown operation");
    }
  }
}
