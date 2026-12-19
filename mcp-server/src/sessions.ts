import type { Backend } from "./types.ts";
import { MAX_SESSIONS } from "./config.ts";

export interface SessionRecord {
  backend: Backend;
  model: string;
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
    this.records.set(id, { backend: record.backend, model: record.model });
    while (this.records.size > this.maxSessions) {
      const oldest = this.records.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  get(sessionId: string): SessionRecord | undefined {
    const existing = this.records.get(sessionId);
    if (!existing) return undefined;
    // Refresh LRU ordering.
    this.records.delete(sessionId);
    this.records.set(sessionId, existing);
    return { ...existing };
  }

  get size(): number {
    return this.records.size;
  }
}
