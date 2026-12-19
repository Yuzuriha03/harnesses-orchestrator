export type ReleaseFn = () => void;

export class SemaphoreAbortError extends Error {
  constructor(message = "Semaphore acquire was aborted.") {
    super(message);
    this.name = "AbortError";
  }
}

interface Waiter {
  grant: () => void;
  reject: (error: unknown) => void;
}

/**
 * Small FIFO counting semaphore used to bound concurrent worker processes.
 * Supports dynamic maximum adjustments via setMax().
 */
export class Semaphore {
  private _max: number;
  private activeCount = 0;
  private readonly waiters: Waiter[] = [];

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
    return this.activeCount;
  }

  get pending(): number {
    return this.waiters.length;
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
  }

  acquire(signal?: AbortSignal): Promise<ReleaseFn> {
    if (signal?.aborted) {
      return Promise.reject(new SemaphoreAbortError());
    }
    if (this.activeCount < this._max) {
      this.activeCount += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<ReleaseFn>((resolve, reject) => {
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        grant: () => {
          cleanup();
          this.activeCount += 1;
          resolve(this.makeRelease());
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
    while (this.activeCount < this._max && this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      next.grant();
    }
  }

  private makeRelease(): ReleaseFn {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      this.drainWaiters();
    };
  }
}
