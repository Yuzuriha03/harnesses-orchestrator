export type ReleaseFn = () => void;

export class SemaphoreAbortError extends Error {
  constructor(message = "Semaphore acquire was aborted.") {
    super(message);
    this.name = "AbortError";
  }
}

interface Waiter {
  ownerId: string | null;
  grant: () => void;
  reject: (error: unknown) => void;
}

export interface SemaphoreSnapshot {
  max: number;
  active: number;
  pending: number;
  activeOwners: string[];
  queuedOwners: string[];
}

/**
 * Small FIFO counting semaphore used to bound concurrent worker processes.
 * Supports dynamic maximum adjustments via setMax().
 */
export class Semaphore {
  private _max: number;
  private readonly activeOwners = new Map<symbol, string | null>();
  private readonly waiters: Waiter[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Semaphore max must be a positive integer (got ${max}).`);
    }
    this._max = max;
  }

  get max(): number {
    return this._max;
  }

  get active(): number {
    return this.activeOwners.size;
  }

  get pending(): number {
    return this.waiters.length;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notifyChange(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* Observer failures must not disrupt slot admission. */ }
    }
  }

  /**
   * Adjust the maximum concurrency live. Raising the limit immediately
   * admits queued waiters; lowering it lets active work finish naturally.
   */
  setMax(max: number): void {
    if (!Number.isInteger(max) || max < 1) {
      throw new Error(`Semaphore max must be a positive integer (got ${max}).`);
    }
    this._max = max;
    this.drainWaiters();
    this.notifyChange();
  }

  snapshot(): SemaphoreSnapshot {
    return {
      max: this.max,
      active: this.active,
      pending: this.pending,
      activeOwners: [...this.activeOwners.values()].filter(id => id !== null),
      queuedOwners: this.waiters.map(waiter => waiter.ownerId).filter(id => id !== null),
    };
  }

  acquire(signal?: AbortSignal, ownerId: string | null = null): Promise<ReleaseFn> {
    if (signal?.aborted) {
      return Promise.reject(new SemaphoreAbortError());
    }
    if (this.active < this._max) {
      return Promise.resolve(this.makeRelease(ownerId));
    }
    return new Promise<ReleaseFn>((resolve, reject) => {
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        ownerId,
        grant: () => {
          cleanup();
          resolve(this.makeRelease(waiter.ownerId));
        },
        reject: (error: unknown) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = (): void => {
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

  private drainWaiters(): void {
    while (this.active < this._max && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      next.grant();
    }
  }

  private makeRelease(ownerId: string | null): ReleaseFn {
    const slot = Symbol();
    this.activeOwners.set(slot, ownerId);
    return () => {
      if (!this.activeOwners.delete(slot)) return;
      this.drainWaiters();
      this.notifyChange();
    };
  }
}
