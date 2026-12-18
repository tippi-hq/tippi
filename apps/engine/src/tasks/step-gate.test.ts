import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';
import { StepGate } from './step-gate.js';

const never = new AbortController().signal;

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('StepGate', () => {
  it('drains once the running steps finish, and holds new ones until it opens', async () => {
    const gate = new StepGate();
    const first = deferred();
    const running = gate.pass(never, () => first.promise);
    expect(gate.running).toBe(1);

    gate.close();
    const drained = gate.drained(1000);
    let laterRan = false;
    const later = gate.pass(never, async () => {
      laterRan = true;
    });
    first.resolve();
    await running;
    expect(await drained).toBe(true);
    expect(laterRan).toBe(false);

    gate.open();
    await later;
    expect(laterRan).toBe(true);
  });

  it('gives up draining after the timeout', async () => {
    const gate = new StepGate();
    const step = deferred();
    const running = gate.pass(never, () => step.promise);
    gate.close();
    expect(await gate.drained(10)).toBe(false);
    step.resolve();
    await running;
  });

  it('lets a step run the effects inside it while closed', async () => {
    const gate = new StepGate();
    const inside = deferred();
    const outer = gate.pass(never, async () => {
      await inside.promise;
      return gate.pass(never, async () => 'effect done');
    });
    gate.close();
    inside.resolve();
    expect(await outer).toBe('effect done');
  });

  it('lets a call bound to a running step pass while closed, as CLI tool calls are', async () => {
    const gate = new StepGate();
    const step = deferred();
    let call: (() => Promise<string>) | undefined;
    const running = gate.pass(never, async () => {
      call = AsyncLocalStorage.bind(() => gate.pass(never, async () => 'effect'));
      await step.promise;
    });
    gate.close();
    // Called later from elsewhere, as an HTTP request would.
    const result = await new Promise<string | undefined>((resolve) => {
      setTimeout(() => resolve(call?.()), 0);
    });
    expect(result).toBe('effect');
    step.resolve();
    await running;
  });

  it('lets a stopping engine abort a step that waits', async () => {
    const gate = new StepGate();
    gate.close();
    const stop = new AbortController();
    const waiting = gate.pass(stop.signal, async () => 'ran');
    stop.abort(new Error('stopping'));
    await expect(waiting).rejects.toThrow('stopping');
  });
});
