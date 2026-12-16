/// <reference types="node" />
import { StepAbortedError } from './pipeline/context.js';
import type { WorkerLogger } from './worker.js';
import { sanitizeError } from './worker/messages.js';

/**
 * Upkeep of the client sites with Cloudflare hosting: periodic tasks of the builder process (the
 * sleep cycle; the cut of disabled sites and the preview sweep), each on its own timer.
 *
 * Unlike the Vercel scheduler (sleep.ts `startSleepScheduler`, one task at a time), the tasks do
 * not wait for one another: a sleep cycle may wait hours for build slots and package one site
 * after another, and the cut of disabled sites (the kill switch) must never queue behind it. Each
 * task runs one pass at a time; the next pass starts `intervalMs` after the previous one ended. A
 * failed pass is logged and the task goes on. `stop()` aborts the signal of every running pass
 * (each stops before its next side effect) and waits for them.
 */

export interface UpkeepTask {
  /** Name in the logs (`disabled sweep`, `sleep cycle`...). */
  name: string;
  run(signal: AbortSignal): Promise<unknown>;
  /** First pass after this delay (0: at once). */
  initialDelayMs: number;
  /** Delay between the end of a pass and the start of the next one. */
  intervalMs: number;
}

export interface SiteUpkeep {
  /** Stops scheduling, aborts the running passes before their next side effect, waits for them. */
  stop(): Promise<void>;
}

export function startSiteUpkeep(
  logger: Pick<WorkerLogger, 'error'>,
  tasks: readonly UpkeepTask[],
): SiteUpkeep {
  const controller = new AbortController();
  const timers = new Set<NodeJS.Timeout>();
  const running = new Set<Promise<void>>();
  let stopped = false;

  const pass = async (task: UpkeepTask): Promise<void> => {
    try {
      await task.run(controller.signal);
    } catch (err) {
      if (err instanceof StepAbortedError || controller.signal.aborted) return;
      logger.error({ error: sanitizeError(err) }, `${task.name} failed`);
    }
  };

  const schedule = (task: UpkeepTask, delayMs: number): void => {
    if (stopped) return;
    const timer = setTimeout(
      () => {
        timers.delete(timer);
        if (stopped) return;
        const done = pass(task).finally(() => {
          running.delete(done);
          schedule(task, Math.max(1, task.intervalMs));
        });
        running.add(done);
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    timers.add(timer);
  };

  for (const task of tasks) schedule(task, task.initialDelayMs);

  return {
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      controller.abort('shutdown');
      await Promise.all([...running]);
    },
  };
}
