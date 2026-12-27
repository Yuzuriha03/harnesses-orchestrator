import type { Backend, SandboxMode } from "./types.ts";
import { MAX_SESSIONS } from "./config.ts";

export interface SessionRecord {
  backend: Backend;
  model: string;
  harness_id?: string;
  profile_id?: string;
  reasoning_effort?: string | null;
  sandbox?: SandboxMode;
  role?: "execution" | "advisor" | null;
  worktree?: string | null;
  workdir?: string | null;
  created_at_ms?: number;
  updated_at_ms?: number;
  agent_name?: string | null;
  origin_worktree?: boolean;
  conversation_id?: string | null;
  conversation_title?: string | null;
}

/**
 * Bounded map of returned CLI session ids to their backend/model routing.
 */
export class SessionStore {
  private readonly records = new Map<string, SessionRecord>();
  private readonly maxSessions: number;

  constructor(maxSessions: number = MAX_SESSIONS) {
    this.maxSessions = Math.max(1, maxSessions);
  }

  set(sessionId: string, record: SessionRecord): void {
    const id = sessionId.trim();
    if (!id) return;
    if (this.records.has(id)) this.records.delete(id);
    const stored: SessionRecord = {
      backend: record.backend,
      model: record.model,
    };
    if (record.harness_id && record.harness_id !== record.backend) {
      stored.harness_id = record.harness_id;
    }
    if (record.profile_id) stored.profile_id = record.profile_id;
    if (record.reasoning_effort?.trim()) {
      stored.reasoning_effort = record.reasoning_effort.trim();
    }
    if (record.sandbox) {
      stored.sandbox = record.sandbox;
    }
    if (record.role === "execution" || record.role === "advisor") {
      stored.role = record.role;
    }
    if (record.workdir) stored.workdir = record.workdir;
    if (record.created_at_ms !== undefined) stored.created_at_ms = record.created_at_ms;
    if (record.updated_at_ms !== undefined) stored.updated_at_ms = record.updated_at_ms;
    if (record.worktree) {
      stored.worktree = record.worktree;
    }
    if (record.agent_name?.trim()) {
      stored.agent_name = record.agent_name.trim();
    }
    if (record.origin_worktree !== undefined) {
      stored.origin_worktree = record.origin_worktree;
    }
    if (record.conversation_id !== undefined) {
      stored.conversation_id = record.conversation_id?.trim() || null;
    }
    if (record.conversation_title !== undefined) {
      stored.conversation_title = record.conversation_title?.trim() || null;
    }
    this.records.set(id, stored);
    while (this.records.size > this.maxSessions) {
      const oldest = this.records.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  delete(sessionId: string): boolean {
    return this.records.delete(sessionId);
  }

  get(sessionId: string): SessionRecord | undefined {
    const existing = this.records.get(sessionId);
    if (!existing) return undefined;
    // Refresh LRU ordering.
    this.records.delete(sessionId);
    this.records.set(sessionId, existing);
    return { ...existing };
  }

  latestMatchingId(matches: (record: SessionRecord) => boolean) {
    let latest: string | undefined;
    let latestTime = -Infinity;
    for (const [id, record] of this.records) {
      const time = record.updated_at_ms ?? record.created_at_ms ?? 0;
      if (time >= latestTime && matches(record)) {
        latest = id;
        latestTime = time;
      }
    }
    return latest;
  }

  get size(): number {
    return this.records.size;
  }
}
