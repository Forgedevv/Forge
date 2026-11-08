import { describe, expect, it } from 'vitest';
import { BuildSlots } from './build-slots.js';
import { StepAbortedError } from './pipeline/context.js';

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('build slots', () => {
  it('refuses a capacity that is not a small positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, 65]) {
      expect(() => new BuildSlots(bad)).toThrow(/capacity/);
    }
    expect(new BuildSlots(3).capacity).toBe(3);
  });

  it('never hands out more slots than its capacity', async () => {
    const slots = new BuildSlots(2);
    const a = slots.tryAcquire();
    const b = await slots.acquire();
    expect(a).not.toBeNull();
    expect(slots.tryAcquire()).toBeNull();
    expect(slots.inUse).toBe(2);
    let third = false;
    const waiting = slots.acquire().then((slot) => {
      third = true;
      return slot;
    });
    await tick();
    expect(third).toBe(false);
    expect(slots.waiting).toBe(1);
    b.release();
    const c = await waiting;
    expect(third).toBe(true);
    // Handed over: still two in use, nobody waiting.
    expect(slots.inUse).toBe(2);
    expect(slots.waiting).toBe(0);
    a!.release();
    c.release();
    expect(slots.inUse).toBe(0);
  });

  it('serves waiters in order, and tryAcquire never jumps ahead of one', async () => {
    const slots = new BuildSlots(1);
    const held = slots.tryAcquire()!;
    const order: string[] = [];
    const first = slots.acquire().then((s) => (order.push('first'), s));
    const second = slots.acquire().then((s) => (order.push('second'), s));
    await tick();
    held.release();
    // The slot went to the first waiter: a worker poll right now gets nothing.
    expect(slots.tryAcquire()).toBeNull();
    (await first).release();
    expect(slots.tryAcquire()).toBeNull();
    (await second).release();
    expect(order).toEqual(['first', 'second']);
    expect(slots.tryAcquire()).not.toBeNull();
  });

  it('gives up a place in the queue when aborted, and refuses an aborted signal at once', async () => {
    const slots = new BuildSlots(1);
    const held = slots.tryAcquire()!;
    const controller = new AbortController();
    const waiting = slots.acquire(controller.signal);
    await tick();
    expect(slots.waiting).toBe(1);
    controller.abort('shutdown');
    await expect(waiting).rejects.toBeInstanceOf(StepAbortedError);
    expect(slots.waiting).toBe(0);
    held.release();
    expect(slots.inUse).toBe(0);
    await expect(slots.acquire(controller.signal)).rejects.toBeInstanceOf(StepAbortedError);
    expect(slots.inUse).toBe(0);
  });

  it('releases once, and announces a slot that became free (not one handed to a waiter)', async () => {
    const slots = new BuildSlots(1);
    const freed: number[] = [];
    const unsubscribe = slots.onRelease(() => freed.push(slots.inUse));
    const a = slots.tryAcquire()!;
    const waiting = slots.acquire();
    await tick();
    a.release();
    a.release();
    expect(freed).toEqual([]);
    const b = await waiting;
    b.release();
    b.release();
    expect(freed).toEqual([0]);
    expect(slots.inUse).toBe(0);
    unsubscribe();
    slots.tryAcquire()!.release();
    expect(freed).toEqual([0]);
  });
});
