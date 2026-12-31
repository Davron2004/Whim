/**
 * server/test/fake-time.ts — `setTimeout` under a test's control, for limits too long to wait out.
 * `setImmediate`, promises and `AbortSignal.timeout` stay real, so whatever a passed time sets off
 * really runs, and a promise that never settles is given up on in real time.
 */
import { mock } from 'node:test';

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const REAL_LIMIT_MS = 5000;

export interface FakeTime {
  /** Lets `ms` go by, then lets what it set off run. */
  pass(ms: number): Promise<void>;
  /** Lets things run until `reached` holds; throws when it doesn't within five real seconds. */
  until(reached: () => boolean): Promise<void>;
  /** The promise's outcome, or a throw when it hasn't settled within five real seconds. */
  settled<T>(promise: Promise<T>): Promise<T>;
}

async function letThingsRun(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

const TIME: FakeTime = {
  async pass(ms) {
    await letThingsRun();
    mock.timers.tick(ms);
    await letThingsRun();
  },
  async until(reached) {
    const giveUpAt = performance.now() + REAL_LIMIT_MS;
    while (!reached()) {
      if (performance.now() > giveUpAt) throw new Error('fake time: what the test waits for never happened');
      await letThingsRun();
    }
  },
  settled(promise) {
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    const never = new Promise<never>((_resolve, reject) => {
      giveUp = realSetTimeout(() => reject(new Error('fake time: the promise never settled')), REAL_LIMIT_MS);
    });
    return Promise.race([promise, never]).finally(() => realClearTimeout(giveUp));
  },
};

export async function withFakeTime<T>(body: (time: FakeTime) => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    return await body(TIME);
  } finally {
    mock.timers.reset();
  }
}
