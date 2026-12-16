import { describe, expect, it } from 'vitest';
import { guard } from './pipeline/context.js';
import { startSiteUpkeep } from './upkeep.js';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await wait(5);
}

describe('site upkeep (Cloudflare)', () => {
  it('runs each task on its own timer: a long sleep cycle never delays the cut', async () => {
    const runs = { cut: 0, sleep: 0 };
    let releaseSleep: () => void = () => undefined;
    const upkeep = startSiteUpkeep({ error: () => undefined }, [
      {
        name: 'sleep cycle',
        initialDelayMs: 0,
        intervalMs: 60_000,
        run: async () => {
          runs.sleep += 1;
          // Waiting for a build slot, or packaging site after site.
          await new Promise<void>((r) => (releaseSleep = r));
        },
      },
      {
        name: 'disabled sweep',
        initialDelayMs: 0,
        intervalMs: 5,
        run: async () => {
          runs.cut += 1;
        },
      },
    ]);
    await until(() => runs.cut >= 3);
    expect(runs.sleep).toBe(1);
    expect(runs.cut).toBeGreaterThanOrEqual(3);
    releaseSleep();
    await upkeep.stop();
  });

  it('runs one pass of a task at a time, and logs a failed pass without stopping', async () => {
    const errors: string[] = [];
    let inFlight = 0;
    let most = 0;
    let passes = 0;
    const upkeep = startSiteUpkeep({ error: (_o, msg) => errors.push(msg ?? '') }, [
      {
        name: 'preview sweep',
        initialDelayMs: 0,
        intervalMs: 1,
        run: async () => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          passes += 1;
          await wait(3);
          inFlight -= 1;
          if (passes === 1) throw new Error('cloudflare unreachable');
        },
      },
    ]);
    await until(() => passes >= 3);
    await upkeep.stop();
    expect(most).toBe(1);
    expect(errors[0]).toBe('preview sweep failed');
    expect(passes).toBeGreaterThanOrEqual(3);
  });

  it('stops: aborts the running passes before their next side effect and waits for them', async () => {
    let sideEffects = 0;
    let started = false;
    const errors: string[] = [];
    const upkeep = startSiteUpkeep({ error: (_o, msg) => errors.push(msg ?? '') }, [
      {
        name: 'sleep cycle',
        initialDelayMs: 0,
        intervalMs: 60_000,
        run: async (signal) => {
          started = true;
          await wait(20);
          guard(signal);
          sideEffects += 1;
        },
      },
      { name: 'never', initialDelayMs: 60_000, intervalMs: 60_000, run: async () => undefined },
    ]);
    await until(() => started);
    await upkeep.stop();
    expect(sideEffects).toBe(0);
    // An aborted pass is not an error.
    expect(errors).toEqual([]);
  });
});
