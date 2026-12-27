import type { Backend, SandboxMode } from "./types.ts";
import { MAX_SESSIONS } from "./config.ts";

export function normalizeSessionKey(sessionId: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? sessionId.toLowerCase() : sessionId;
}

export function sessionScope(source: { harness_id?: string; backend: string }): string {
  return (source.harness_id || source.backend).trim().toLowerCase();
}

export function scopedSessionKey(id: string, scope: string): string {
  return scope.trim().toLowerCase() + "::" + normalizeSessionKey(id.trim());
}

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
  collab_group_id?: string | null;
  collab_peer_handle?: string | null;
  conversation_id?: string | null;
  conversation_title?: string | null;
}

/**
 * Bounded map of returned CLI session ids to their backend/model routing.
 */
export class SessionStore {
  private readonly records = new Map<string, { sessionId: string; record: SessionRecord }>();
  private readonly maxSessions: number;

  constructor(maxSessions: number = MAX_SESSIONS) {
    this.maxSessions = Math.max(1, maxSessions);
  }

  set(sessionId: string, record: SessionRecord): void {
    const id = sessionId.trim();
    if (!id) return;
    const key = scopedSessionKey(id, sessionScope(record));
    const originalId = this.records.get(key)?.sessionId ?? id;
    this.records.delete(key);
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
    if (record.collab_group_id !== undefined) {
      stored.collab_group_id = record.collab_group_id?.trim() || null;
    }
    if (record.collab_peer_handle !== undefined) {
      stored.collab_peer_handle = record.collab_peer_handle?.trim() || null;
    }
    this.records.set(key, { sessionId: originalId, record: stored });
    while (this.records.size > this.maxSessions) {
      const oldest = this.records.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  getAll(sessionId: string): SessionRecord[] {
    const id = normalizeSessionKey(sessionId.trim());
    return [...this.records.values()].filter(entry => normalizeSessionKey(entry.sessionId) === id)
      .map(entry => ({ ...entry.record }));
  }

  private resolveKey(sessionId: string, scope?: string) {
    if (scope?.trim()) return scopedSessionKey(sessionId, scope);
    const matches = this.getAll(sessionId);
    const latest = matches.at(-1);
    if (!latest) return;
    if (matches.length > 1 && matches.some(record =>
      record.conversation_id !== latest.conversation_id || record.collab_group_id)) return;
    return scopedSessionKey(sessionId, sessionScope(latest));
  }

  has(sessionId: string, scope?: string): boolean {
    return scope?.trim() ? this.records.has(scopedSessionKey(sessionId, scope)) : this.getAll(sessionId).length > 0;
  }

  entries() {
    return this.list().values();
  }

  delete(sessionId: string, scope?: string): boolean {
    const key = this.resolveKey(sessionId, scope);
    return !!key && this.records.delete(key);
  }

  get(sessionId: string, scope?: string): SessionRecord | undefined {
    const key = this.resolveKey(sessionId, scope);
    if (!key) return;
    const existing = this.records.get(key);
    if (!existing) return undefined;
    // Refresh LRU ordering.
    this.records.delete(key);
    this.records.set(key, existing);
    return { ...existing.record };
  }

  list(): Array<[string, SessionRecord]> {
    return Array.from(this.records.values(), ({ sessionId, record }) => [sessionId, { ...record }]);
  }

  latestMatchingId(matches: (record: SessionRecord) => boolean) {
    let latest: string | undefined;
    let latestTime = -Infinity;
    for (const { sessionId, record } of this.records.values()) {
      const time = record.updated_at_ms ?? record.created_at_ms ?? 0;
      if (time >= latestTime && matches(record)) {
        latest = sessionId;
        latestTime = time;
      }
    }
    return latest;
  }

  get size(): number {
    return this.records.size;
  }
}
