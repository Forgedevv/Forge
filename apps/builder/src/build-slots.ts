import { StepAbortedError } from './pipeline/context.js';

/**
 * Build slots shared by the job worker and the site upkeep (SPEC-CLOUDFLARE section 3.1). With
 * Cloudflare hosting a sleep or wake-up packages the site in the sandbox, in the same process as
 * the jobs: each packaging is a full install and build (4 GiB by default). The slots make sure the
 * jobs and the packagings of the site upkeep together never exceed `BUILDER_CONCURRENCY`.
 *
 * - The worker takes one slot per job, before it claims the job (`tryAcquire`, never waits), and
 *   gives it back when the job's concurrency slot is freed. A job never waits for a slot in the
 *   middle of its run: its sandbox steps barely fit in the cap on one job.
 * - The sleep cycle, a wake-up and a re-enable take one slot for each packaging (`acquire`), and
 *   wait their turn.
 *
 * Waiters are served in order and `tryAcquire` never jumps ahead of one, so a busy worker cannot
 * starve the sleep cycle. A freed slot (one no waiter took) is announced to `onRelease` listeners:
 * the worker polls at once, so a waiting job gets it before the next packaging of the cycle.
 */

/** One slot taken. `release` is idempotent. */
export interface BuildSlot {
  release(): void;
}

interface Waiter {
  grant(slot: BuildSlot): void;
}

export class BuildSlots {
  readonly capacity: number;
  private used = 0;
  private readonly waiters: Waiter[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
      throw new Error('build slots: the capacity must be an integer from 1 to 64');
    }
    this.capacity = capacity;
  }

  /** Slots taken (by jobs and by packagings of the site upkeep). */
  get inUse(): number {
    return this.used;
  }

  /** Callers waiting for a slot. */
  get waiting(): number {
    return this.waiters.length;
  }

  /** A free slot now, or null when none is free or someone already waits for one. */
  tryAcquire(): BuildSlot | null {
    if (this.used >= this.capacity || this.waiters.length > 0) return null;
    this.used += 1;
    return this.slot();
  }

  /**
   * A slot, as soon as one is free (in order of arrival). Rejects with `StepAbortedError` when
   * `signal` aborts first; the place in the queue is given up.
   */
  acquire(signal?: AbortSignal): Promise<BuildSlot> {
    if (signal?.aborted) return Promise.reject(new StepAbortedError(signal.reason));
    const now = this.tryAcquire();
    if (now !== null) return Promise.resolve(now);
    return new Promise<BuildSlot>((resolve, reject) => {
      const onAbort = (): void => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new StepAbortedError(signal?.reason));
      };
      const waiter: Waiter = {
        grant: (slot) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(slot);
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Called each time a slot becomes free (not when it goes straight to a waiter). */
  onRelease(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private slot(): BuildSlot {
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.free();
      },
    };
  }

  private free(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      // Handed over: the count does not change.
      next.grant(this.slot());
      return;
    }
    this.used -= 1;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        /* a listener never breaks a release */
      }
    }
  }
}
