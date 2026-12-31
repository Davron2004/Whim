/**
 * Synthetic-run resilience acceptance (public-generation-server task 8.4): abort at every wait and
 * crash replacement. Spec §Abort is honoured at every wait in a run, §A crashed browser is replaced.
 *
 * Races are held open deliberately rather than timed: a run is parked in its pre-navigation hook
 * while another is aborted, and a browser is killed only once its run has navigated. Every await
 * that a regression could leave pending goes through `within`, whose ref'd timer turns a hang into
 * a named failure instead of a stalled suite.
 *
 * Called from `acceptance.ts` with that suite's own `test`/`ok` helpers.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type LaunchOptions, type Page } from 'playwright';
import { createSemaphore } from '../concurrency';
import type { RunReport, Semaphore } from '../contract';
import { awaitMount, mergeBudgets, openObservedRun } from '../observe';
import { createRunCandidate } from '../report';
import { browserLaunchOptions, SessionError, SynthRunSession, type LaunchFailure } from '../session';
import nodeAssert from 'node:assert';
import { recordAssertion, test } from './harness';
import { hasSwitch, processArgs, SANDBOX_DISABLING_SWITCHES } from './isolation';

function ok(cond: boolean, msg: string): void {
  recordAssertion(() => nodeAssert.ok(cond, msg), msg);
}


/** The spec's bound on releasing an aborted or crashed run. */
const RELEASE_BOUND_MS = 5000;
/** Far above `RELEASE_BOUND_MS`, so a run that only ends when the mount budget fires fails the bound. */
const MOUNT_BUDGET_MS = 20000;
const HANGING_BUDGETS = { mountBudgetMs: MOUNT_BUDGET_MS, totalBudgetMs: 60000 };

const HARMLESS = `import { defineApp, Screen, Stack, Heading } from 'vc-sdk';
function Home() { return <Screen><Stack><Heading size="title">Harmless</Heading></Stack></Screen>; }
export default defineApp({ name: 'Harmless', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Wedges the renderer before the first paint and never returns; the outer page's `load` still fires. */
const MOUNT_HANG = `import { defineApp, Screen, Stack, Heading } from 'vc-sdk';
for (;;) { /* never paints */ }
function Slow() { return <Screen><Stack><Heading size="title">Slow</Heading></Stack></Screen>; }
export default defineApp({ name: 'Slow', initial: 'Slow', screens: { Slow }, capabilities: [] });
`;

/** Throws while its module is evaluated, so the bundle's script never reaches its last line. */
const MODULE_EVAL_THROW = `import { defineApp, Screen, Stack, Heading } from 'vc-sdk';
const price = new Intl.NumberFormat('en-US', { style: 'currency' });
function Home() { return <Screen><Stack><Heading size="title">{price.format(1)}</Heading></Stack></Screen>; }
export default defineApp({ name: 'Eval', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** The same, by an app that first keeps the window's own error report from being raised. */
const HIDDEN_MODULE_EVAL_THROW = MODULE_EVAL_THROW.replace('const price', "(globalThis as any).addEventListener('error', (e: any) => e.preventDefault());\nconst price");

/** Rejects a promise and throws from a microtask while its module loads, neither of which stops it from
 *  mounting; its first render then takes most of a second, so both errors arrive well before the paint. */
const EARLY_ERRORS = `import { defineApp, Screen, Stack, Button } from 'vc-sdk';
Promise.reject(new Error('early-rejection'));
queueMicrotask(() => { throw new Error('early-throw'); });
let rendered = false;
function Home() {
  if (!rendered) { rendered = true; for (const until = Date.now() + 800; Date.now() < until; ) { /* a slow first render */ } }
  return <Screen><Stack><Button label="Only" onPress={() => {}} /></Stack></Screen>;
}
export default defineApp({ name: 'Early', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Runs to its last line and leaves the loader nothing to mount. */
const NO_APP = `import { defineApp } from 'vc-sdk';
void defineApp;
export const name = 'nothing';
`;

/** Paints, then throws from a timer its first-render effect armed. The delay clears the paint frame
 *  (a double rAF, tens of ms), so the exception lands after `paintAtMs` is set. A throw from the
 *  effect body itself is out of scope here: it runs before the double rAF, so its CDP exception can
 *  beat the relayed `paint` frame and be counted `module-eval`, which only sends the candidate to
 *  repair. */
const THROW_IN_EFFECT = `import { defineApp, Screen, Stack, Heading, useEffect } from 'vc-sdk';
function Home() {
  useEffect(() => { setTimeout(() => { throw new Error('effect-throw'); }, 400); }, []);
  return <Screen><Stack><Heading size="title">Late</Heading></Stack></Screen>;
}
export default defineApp({ name: 'Late', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Paints, and fails only when its button is pressed: once in the handler and once in a promise. Its
 *  hiding variant cancels both window events, so the browser reports neither. */
const hidingApp = (hide: boolean): string => `import { defineApp, Screen, Stack, Button } from 'vc-sdk';
const w = globalThis as any;
${hide ? "for (const type of ['error', 'unhandledrejection']) w.addEventListener(type, (e: any) => e.preventDefault());" : ''}
function Home() {
  return <Screen><Stack><Button label="Break" onPress={() => { Promise.reject(new RangeError('press-rejection')); throw new TypeError('press-throw'); }} /></Stack></Screen>;
}
export default defineApp({ name: 'Hides', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Cancels the event of its first throw only; the second, of another class, stays visible. */
const HIDES_ONE_OF_TWO = `import { defineApp, Screen, Stack, Heading, useEffect } from 'vc-sdk';
const w = globalThis as any;
w.addEventListener('error', (e: any) => { if (e.error instanceof RangeError) e.preventDefault(); });
function Home() {
  useEffect(() => {
    setTimeout(() => { throw new RangeError('hidden-one'); }, 50);
    setTimeout(() => { throw new TypeError('visible-one'); }, 100);
  }, []);
  return <Screen><Stack><Heading size="title">Two</Heading></Stack></Screen>;
}
export default defineApp({ name: 'Two', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Paints a box whose observer resizes it on every report, which the browser answers with a harmless
 *  "ResizeObserver loop" event on the window. It logs each one, so the run can prove there was one.
 *  The second app also throws an error of its own, with the notice's words, and hides it. */
const resizeLoopApp = (throwsToo: boolean): string => `import { defineApp, Screen, Stack, Heading, useEffect } from 'vc-sdk';
const w = globalThis as any;
const NOTICE = 'ResizeObserver loop completed with undelivered notifications.';
w.addEventListener('error', (e: any) => {
  if (e.message === NOTICE) console.warn('resize-loop-seen');
  else e.preventDefault();
});
function Home() {
  useEffect(() => {
    const box = w.document.createElement('div');
    box.style.height = '10px';
    w.document.body.appendChild(box);
    let grown = 0;
    new w.ResizeObserver(() => { if (grown++ < 3) box.style.height = (10 + grown) + 'px'; }).observe(box);
    ${throwsToo ? 'setTimeout(() => { throw new RangeError(NOTICE); }, 50);' : ''}
  }, []);
  return <Screen><Stack><Heading size="title">Box</Heading></Stack></Screen>;
}
export default defineApp({ name: 'Box', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Loses the loader's authenticated `paint` frame between the outer page and the host. */
async function dropPaintFrames(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const g = globalThis as unknown as { top?: unknown; ReactNativeWebView?: { postMessage(s: string): void } };
    const transport = g.ReactNativeWebView;
    if (g.top !== g || !transport) return;
    const post = transport.postMessage.bind(transport);
    transport.postMessage = (raw: string) => {
      if (!raw.includes('"kind":"paint"')) post(raw);
    };
  });
}

/** What the outer page's `probes` frame becomes before it reaches the host relay: gone, a loader
 *  `[probes]` error frame, or a verdict whose `contained` is not a boolean. The frame keeps the
 *  `trusted` flag the real outer page gave it, so only its kind and payload change. Registered after
 *  the observers' own transport shim, so it wraps the `ReactNativeWebView` that shim defined. */
type ProbesFrameRewrite = 'drop' | 'loader-error' | 'malformed';

function rewriteProbesFrames(mode: ProbesFrameRewrite): (page: Page) => Promise<void> {
  return async (page) => {
    await page.addInitScript((rewrite: ProbesFrameRewrite) => {
      const g = globalThis as unknown as { top?: unknown; ReactNativeWebView?: { postMessage(s: string): void } };
      const transport = g.ReactNativeWebView;
      if (g.top !== g || !transport) return;
      const post = transport.postMessage.bind(transport);
      transport.postMessage = (raw: string) => {
        if (!raw.includes('"kind":"probes"')) return post(raw);
        if (rewrite === 'drop') return;
        const frame = JSON.parse(raw) as { kind: string; payload: Record<string, unknown> };
        if (rewrite === 'loader-error') {
          post(JSON.stringify({ ...frame, kind: 'error', payload: { where: 'probes', name: 'Error', message: 'loader-probes-failure' } }));
        } else {
          post(JSON.stringify({ ...frame, payload: { ...frame.payload, contained: 'yes' } }));
        }
      };
    }, mode);
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: Error };

/** Never rejects, so a promise can be held while the test awaits something else. */
function settle<T>(work: Promise<T>): Promise<Settled<T>> {
  return work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error: error as Error }),
  );
}

/** `work`, or a rejection naming `what` once `ms` pass. */
async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/** A promise and the function that resolves it. */
function latch(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** The session's semaphore, recording every grant and every call to a release function. */
function countingSemaphore(maxConcurrent: number): { semaphore: Semaphore; grants: number; releases: number[] } {
  const inner = createSemaphore(maxConcurrent);
  const record = {
    grants: 0,
    releases: [] as number[],
    semaphore: {
      async acquire(signal?: AbortSignal): Promise<() => void> {
        const release = await inner.acquire(signal);
        record.grants++;
        return () => {
          record.releases.push(Date.now());
          release();
        };
      },
    },
  };
  return record;
}

/** How a spied launch fails: `crash` hands Playwright an executable that kills itself with SIGKILL,
 *  so the rejection is Playwright's own for a browser process that died at launch; `error` rejects
 *  with a plain error naming no signal. */
type LaunchFault = 'crash' | 'error';

/** Records every `chromium.launch` call the session makes, failing the next calls as queued. */
async function spyOnLaunch(): Promise<{ calls: LaunchOptions[]; failNext(...faults: LaunchFault[]): void; restore(): Promise<void> }> {
  const original = chromium.launch;
  const calls: LaunchOptions[] = [];
  const faults: LaunchFault[] = [];
  const dir = await mkdtemp(path.join(tmpdir(), 'whim-launch-crash-'));
  const crashing = path.join(dir, 'crash.sh');
  await writeFile(crashing, '#!/bin/sh\nkill -KILL $$\n', 'utf8');
  await chmod(crashing, 0o755);
  chromium.launch = (options?: LaunchOptions) => {
    calls.push(options ?? {});
    const fault = faults.shift();
    if (fault === 'crash') return original.call(chromium, { ...options, executablePath: crashing });
    if (fault === 'error') return Promise.reject(new Error('simulated launch failure'));
    return original.call(chromium, options);
  };
  return {
    calls,
    failNext: (...next: LaunchFault[]) => {
      faults.push(...next);
    },
    restore: async () => {
      chromium.launch = original;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Every recorded launch carried exactly the production options, sandbox on. */
function assertProductionOptions(calls: LaunchOptions[], what: string): void {
  calls.forEach((options, i) => {
    recordAssertion(() => nodeAssert.deepStrictEqual(options, browserLaunchOptions()), `${what}: attempt ${i + 1} used browserLaunchOptions() unchanged`);
    ok(options.chromiumSandbox === true, `${what}: attempt ${i + 1} launched with the OS sandbox on`);
  });
}

function isSessionError(outcome: Settled<unknown>, name: SessionError['name']): boolean {
  return !outcome.ok && outcome.error instanceof SessionError && outcome.error.name === name;
}

function describe(outcome: Settled<unknown>): string {
  return outcome.ok ? 'resolved' : `${outcome.error.name}: ${outcome.error.message}`;
}

/** Starts a hanging run and resolves once its page has loaded, so the run is inside its mount wait.
 *  The run's own outcome is wrapped, since returning a bare promise would await the whole run. */
async function startHangingRun(runCandidate: ReturnType<typeof createRunCandidate>): Promise<{ outcome: Promise<Settled<RunReport>> }> {
  const loaded = latch();
  const outcome = settle(
    runCandidate(MOUNT_HANG, {
      budgets: HANGING_BUDGETS,
      beforeNavigate: async (page) => {
        page.once('load', () => loaded.open());
      },
    }),
  );
  await within(loaded.opened, 30000, 'the hanging run loading its page');
  return { outcome };
}

export async function testResilience(): Promise<void> {
  await testVerdictWithoutAMount();
  await testEveryFailureIsReported();
  await testSweepWaitsForThePaint();
  await testUnobservedPhase();
  await testSemaphore();
  await testAbortWhileQueued();
  await testAbortDuringMount();
  await testLaunchRetry();
  await testCrashRecovery();
  await testFailedRelaunch();
}

/** A session started with a spied launch and a recorder for its reported launch failures. */
async function launchRecorded(launches: Awaited<ReturnType<typeof spyOnLaunch>>): Promise<{ session: Settled<SynthRunSession>; failures: LaunchFailure[] }> {
  const failures: LaunchFailure[] = [];
  const session = await within(
    settle(SynthRunSession.launch({ concurrency: 1, onLaunchFailure: (failure) => failures.push(failure) })),
    60000,
    'the session launch',
  );
  ok(launches.calls.length > 0, 'precondition: the spy saw the session launch');
  return { session, failures };
}

async function testLaunchRetry(): Promise<void> {
  await test('launch: a browser that dies at launch is relaunched with the same options, and the session serves (spec "One launch crash does not cost the instance")', async () => {
    const launches = await spyOnLaunch();
    launches.failNext('crash');
    const { session, failures } = await launchRecorded(launches);
    try {
      ok(session.ok, `the session launched despite the crash (got ${describe(session)})`);
      ok(launches.calls.length === 2, `the browser was launched twice (got ${launches.calls.length})`);
      recordAssertion(() => nodeAssert.deepStrictEqual(failures, [{ attempt: 1, signal: 'SIGKILL' }]), `one failed attempt is reported, with its signal and nothing else (got ${JSON.stringify(failures)})`);
      assertProductionOptions(launches.calls, 'one crash');
      if (session.ok) {
        const report = await within(settle(createRunCandidate(session.value)(HARMLESS)), 60000, 'a run on the relaunched browser');
        ok(report.ok && report.value.contained === true, `a run completes on the second browser (got ${report.ok ? JSON.stringify(report.value.diagnostics) : describe(report)})`);
      }
    } finally {
      await launches.restore();
      if (session.ok) await session.value.close();
    }
  });

  await test('launch: two failed attempts then a good one start the session, each failure reported once', async () => {
    const launches = await spyOnLaunch();
    launches.failNext('crash', 'error');
    const { session, failures } = await launchRecorded(launches);
    try {
      ok(session.ok, `the third attempt started the session (got ${describe(session)})`);
      ok(launches.calls.length === 3, `three launches were made (got ${launches.calls.length})`);
      recordAssertion(
        () => nodeAssert.deepStrictEqual(failures, [{ attempt: 1, signal: 'SIGKILL' }, { attempt: 2, error: 'simulated launch failure' }]),
        `the crash is reported by its signal and the other failure by its error (got ${JSON.stringify(failures)})`,
      );
      assertProductionOptions(launches.calls, 'two failures');
    } finally {
      await launches.restore();
      if (session.ok) await session.value.close();
    }
  });

  await test('launch: a browser that fails every attempt fails the session with browser_launch_failed after three, all with the production options (spec "Retries never weaken the browser")', async () => {
    const launches = await spyOnLaunch();
    launches.failNext('crash', 'crash', 'crash', 'crash');
    const { session, failures } = await launchRecorded(launches);
    try {
      ok(isSessionError(session, 'browser_launch_failed'), `the session launch rejects with browser_launch_failed (got ${describe(session)})`);
      ok(launches.calls.length === 3, `exactly three attempts were made (got ${launches.calls.length})`);
      ok(failures.map((f) => f.attempt).join() === '1,2,3', `each attempt's failure is reported in order (got ${JSON.stringify(failures)})`);
      assertProductionOptions(launches.calls, 'three failures');
    } finally {
      await launches.restore();
      if (session.ok) await session.value.close();
    }
  });
}

async function testSemaphore(): Promise<void> {
  await test('concurrency: a waiter aborted while queued leaves the queue without ever holding the slot', async () => {
    const semaphore = createSemaphore(1);
    const releaseHolder = await within(semaphore.acquire(), 1000, 'the first acquire');
    const controller = new AbortController();
    const aborted = settle(semaphore.acquire(controller.signal));
    const behind = semaphore.acquire();
    controller.abort();
    const outcome = await within(aborted, 1000, 'the aborted waiter');
    ok(!outcome.ok && outcome.error.name === 'AbortError', `the aborted waiter rejects with an AbortError (got ${describe(outcome)})`);
    releaseHolder();
    // Were the aborted waiter still queued, the slot would go to it and this one would wait forever.
    const releaseBehind = await within(behind, 1000, 'the waiter queued behind the aborted one');
    ok(typeof releaseBehind === 'function', 'the freed slot goes to the next live waiter');

    const fresh = createSemaphore(1);
    const early = new AbortController();
    early.abort();
    const refused = await within(settle(fresh.acquire(early.signal)), 1000, 'an acquire with an aborted signal');
    ok(!refused.ok && refused.error.name === 'AbortError', `an already-aborted signal is refused at once (got ${describe(refused)})`);
    await within(fresh.acquire(), 1000, 'an acquire after the refused one, on a semaphore it must not have taken');
  });

  await test('concurrency: calling a release twice frees one slot, not two', async () => {
    const semaphore = createSemaphore(1);
    const release = await within(semaphore.acquire(), 1000, 'the first acquire');
    release();
    release();
    const releaseSecond = await within(semaphore.acquire(), 1000, 'the second acquire');
    let thirdGranted = false;
    const third = semaphore.acquire().then((r) => {
      thirdGranted = true;
      return r;
    });
    // A grant resolves synchronously; one macrotask is ample for its continuation to have run.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    ok(!thirdGranted, 'while the second holder has the only slot, the third waits');
    releaseSecond();
    await within(third, 1000, 'the third acquire once the second releases');
  });
}

async function testAbortWhileQueued(): Promise<void> {
  await test('abort: a run aborted while queued never opens a context, and the running one is unaffected (spec "An abort while queued never takes the slot")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const runCandidate = createRunCandidate(session);
      const entered = latch();
      const gate = latch();
      const first = settle(
        runCandidate(HARMLESS, {
          beforeNavigate: async () => {
            entered.open();
            await gate.opened;
          },
        }),
      );
      await within(entered.opened, 30000, 'the first run reaching navigation');
      ok(session.openContextCount() === 1, `precondition: the first run holds the slot with its context open (got ${session.openContextCount()})`);

      const controller = new AbortController();
      let secondReachedNavigation = false;
      const second = settle(
        runCandidate(HARMLESS, {
          signal: controller.signal,
          beforeNavigate: async () => {
            secondReachedNavigation = true;
          },
        }),
      );
      controller.abort();
      const outcome = await within(second, RELEASE_BOUND_MS, 'the queued run after its abort');
      ok(!outcome.ok && outcome.error.name === 'AbortError', `the queued run ends with an AbortError while the first still holds the slot (got ${describe(outcome)})`);
      ok(!secondReachedNavigation, 'the queued run never reached navigation');
      ok(session.openContextCount() === 1, `only the first run's context is open (got ${session.openContextCount()})`);

      gate.open();
      const report = await within(first, 30000, 'the first run');
      ok(report.ok && report.value.ok && report.value.contained === true, `the first run completes with a clean report (got ${report.ok ? JSON.stringify(report.value.diagnostics) : describe(report)})`);

      const later = await within(session.openRun(HARMLESS), 30000, 'a run after both');
      ok(session.openContextCount() === 1, 'the slot is free for the next run');
      await later.dispose();
    } finally {
      await session.close();
    }
  });
}

async function testAbortDuringMount(): Promise<void> {
  await test('abort: 250 ms into a hanging mount, the context closes and the slot frees within 5 s, once each (spec "An abort during mount releases promptly")', async () => {
    const counted = countingSemaphore(1);
    const session = await SynthRunSession.launch({ semaphore: counted.semaphore });
    try {
      const controller = new AbortController();
      let abortedAt = 0;
      let page: Page | undefined;
      const contextCloses: number[] = [];
      const run = settle(
        createRunCandidate(session)(MOUNT_HANG, {
          signal: controller.signal,
          budgets: HANGING_BUDGETS,
          beforeNavigate: async (p: Page, context: BrowserContext) => {
            page = p;
            context.on('close', () => contextCloses.push(Date.now()));
            p.once('load', () => {
              setTimeout(() => {
                abortedAt = Date.now();
                controller.abort();
              }, 250);
            });
          },
        }),
      );
      const outcome = await within(run, MOUNT_BUDGET_MS + 15000, 'the aborted run');
      const endedAt = Date.now();

      ok(abortedAt > 0, 'precondition: the abort fired after navigation');
      ok(outcome.ok, `the aborted run ends quietly with a report its caller discards (got ${describe(outcome)})`);
      ok(endedAt - abortedAt < RELEASE_BOUND_MS, `the run ended ${endedAt - abortedAt}ms after the abort, well before the ${MOUNT_BUDGET_MS}ms mount budget`);
      ok(outcome.ok && !outcome.value.diagnostics.some((d) => d.kind === 'mount_timeout'), 'the mount budget never fired');
      ok(contextCloses.length === 1 && contextCloses[0] - abortedAt < RELEASE_BOUND_MS, `the context closed once, within 5 s (closes ${JSON.stringify(contextCloses.map((t) => t - abortedAt))})`);
      ok(page?.isClosed() === true, 'the page is closed');
      ok(session.openContextCount() === 0, `the session has no open context (got ${session.openContextCount()})`);
      ok(counted.grants === 1 && counted.releases.length === 1, `the slot was released exactly once (grants ${counted.grants}, releases ${counted.releases.length})`);
      ok(counted.releases.length > 0 && counted.releases[0] - abortedAt < RELEASE_BOUND_MS, 'the release came within 5 s of the abort');

      const next = await within(session.openRun(HARMLESS), 30000, 'a run after the aborted one');
      await next.dispose();
    } finally {
      await session.close();
    }
  });
}

async function testCrashRecovery(): Promise<void> {
  await test('crash: killing the browser mid-run ends that run with browser_disconnected, and the next run completes on a fresh sandboxed browser (spec "Runs recover after the browser dies")', async () => {
    const counted = countingSemaphore(1);
    const session = await SynthRunSession.launch({ semaphore: counted.semaphore });
    const launches = await spyOnLaunch();
    try {
      const runCandidate = createRunCandidate(session);
      const pidBefore = await session.browserProcessId();
      const inProgress = await startHangingRun(runCandidate);

      process.kill(pidBefore, 'SIGKILL');
      const killedAt = Date.now();
      const outcome = await within(inProgress.outcome, MOUNT_BUDGET_MS + 15000, 'the run on the killed browser');
      ok(isSessionError(outcome, 'browser_disconnected'), `the in-progress run ends with browser_disconnected (got ${describe(outcome)})`);
      ok(Date.now() - killedAt < RELEASE_BOUND_MS, `and ends promptly, not when the mount budget fires (${Date.now() - killedAt}ms)`);
      ok(counted.releases.length === counted.grants, `its slot was released exactly once (grants ${counted.grants}, releases ${counted.releases.length})`);
      ok(launches.calls.length === 0, 'the session does not relaunch until a run needs the browser');

      const next = await within(settle(runCandidate(HARMLESS)), 60000, 'the run after the crash');
      ok(next.ok && next.value.ok && next.value.contained === true, `the next run completes with a normal report (got ${next.ok ? JSON.stringify(next.value.diagnostics) : describe(next)})`);
      ok(launches.calls.length === 1, `exactly one replacement was launched (got ${launches.calls.length})`);
      ok(JSON.stringify(launches.calls[0]) === JSON.stringify(browserLaunchOptions()), 'the replacement was launched with browserLaunchOptions()');

      const pidAfter = await session.browserProcessId();
      ok(pidAfter !== pidBefore, 'the next run ran on a different browser process');
      const args = processArgs(pidAfter);
      for (const name of SANDBOX_DISABLING_SWITCHES) ok(!hasSwitch(args, name), `the replacement browser was not started with ${name}`);
      ok(args.includes('--proxy-server=http://127.0.0.1:9') && hasSwitch(args, '--host-resolver-rules'), 'the replacement carries the dead proxy and the resolver rule');
    } finally {
      await launches.restore();
      await session.close();
    }
  });
}

async function testFailedRelaunch(): Promise<void> {
  await test('crash: a relaunch retries like boot, a relaunch failing every attempt fails only the run that needed it, and later runs share one launch', async () => {
    const failures: LaunchFailure[] = [];
    const session = await SynthRunSession.launch({ concurrency: 2, onLaunchFailure: (failure) => failures.push(failure) });
    const launches = await spyOnLaunch();
    try {
      const runCandidate = createRunCandidate(session);
      const crash = async (): Promise<void> => {
        const inProgress = await startHangingRun(runCandidate);
        process.kill(await session.browserProcessId(), 'SIGKILL');
        const crashed = await within(inProgress.outcome, MOUNT_BUDGET_MS + 15000, 'the run on the killed browser');
        ok(isSessionError(crashed, 'browser_disconnected'), `precondition: the session saw the crash (got ${describe(crashed)})`);
      };

      await crash();
      launches.failNext('crash');
      const recovered = await within(settle(runCandidate(HARMLESS)), 60000, 'the run whose relaunch crashes once');
      ok(recovered.ok && recovered.value.contained === true, `a relaunch that crashes once is retried and the run completes (got ${recovered.ok ? JSON.stringify(recovered.value.diagnostics) : describe(recovered)})`);
      ok(launches.calls.length === 2, `the relaunch took two attempts (got ${launches.calls.length})`);
      recordAssertion(() => nodeAssert.deepStrictEqual(failures, [{ attempt: 1, signal: 'SIGKILL' }]), `the relaunch's failed attempt is reported (got ${JSON.stringify(failures)})`);

      await crash();
      launches.failNext('error', 'error', 'error');
      const failed = await within(settle(runCandidate(HARMLESS)), 30000, 'the run whose relaunch fails');
      ok(isSessionError(failed, 'browser_launch_failed'), `the run that needed the browser ends with browser_launch_failed (got ${describe(failed)})`);
      ok(!failed.ok && failed.error.message.includes('simulated launch failure'), 'the error carries the launch failure');
      ok(launches.calls.length === 5, `the failing relaunch made three attempts (launches ${launches.calls.length})`);
      ok(failures.map((f) => f.attempt).join() === '1,1,2,3', `each failed relaunch attempt is reported (got ${JSON.stringify(failures)})`);
      ok(session.openContextCount() === 0, 'nothing is left open');

      const [a, b] = await within(Promise.all([settle(runCandidate(HARMLESS)), settle(runCandidate(HARMLESS))]), 60000, 'two runs after the failed relaunch');
      ok(a.ok && a.value.contained === true && b.ok && b.value.contained === true, `both later runs complete normally (got ${describe(a)}, ${describe(b)})`);
      ok(launches.calls.length === 6, `the session launched once more, and the two concurrent runs shared that launch (launches ${launches.calls.length})`);
      assertProductionOptions(launches.calls, 'relaunches');
    } finally {
      await launches.restore();
      await session.close();
    }
  });
}

async function testVerdictWithoutAMount(): Promise<void> {
  await test('verdict: a candidate that throws at module scope is still judged, and its report is never ok (spec "A module-scope throw is judged and reported")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const runCandidate = createRunCandidate(session);
      for (const [name, source] of [['a plain throw', MODULE_EVAL_THROW], ['a throw the app hides', HIDDEN_MODULE_EVAL_THROW]]) {
        const report = await within(runCandidate(source), 30000, name);
        ok(report.contained === true, `${name}: the authenticated verdict arrived (got ${JSON.stringify(report.contained)})`);
        ok(!('unobservedPhase' in report), `${name}: so the report has no unobservedPhase`);
        ok(!report.ok && report.diagnostics.some((d) => d.kind === 'runtime_throw' && d.severity === 'error'), `${name}: the report carries the error (got ${JSON.stringify(report.diagnostics)})`);
      }
    } finally {
      await session.close();
    }
  });
}

async function testEveryFailureIsReported(): Promise<void> {
  await test('failures: an error whose window event the app cancels is on the report, and an ordinary one is there once (spec "An error the app keeps from the browser is still reported")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const failures = async (source: string): Promise<string[]> => {
        const report = await within(createRunCandidate(session)(source), 30000, 'the run');
        ok(report.contained === true && !report.ok, `the run is judged and not ok (got ${JSON.stringify(report.diagnostics)})`);
        return report.diagnostics.map((d) => `${d.kind} ${d.message}`).sort((a, b) => a.localeCompare(b));
      };
      const visible = await failures(hidingApp(false));
      ok(
        visible.length === 2 && visible[0].includes('TypeError: press-throw') && visible[1].startsWith('unhandled_rejection') && visible[1].includes('press-rejection'),
        `each error the browser reports is there once, with its message (got ${JSON.stringify(visible)})`,
      );
      const hidden = await failures(hidingApp(true));
      ok(
        hidden.length === 2 && hidden[0].startsWith('runtime_throw TypeError (') && hidden[1].startsWith('unhandled_rejection RangeError ('),
        `each cancelled error is there once, by its name (got ${JSON.stringify(hidden)})`,
      );
      const mixed = await failures(HIDES_ONE_OF_TWO);
      ok(
        mixed.length === 2 && mixed.some((m) => m.startsWith('runtime_throw RangeError (')) && mixed.some((m) => m.includes('TypeError: visible-one')),
        `a visible error does not stand in for a cancelled one (got ${JSON.stringify(mixed)})`,
      );
    } finally {
      await session.close();
    }
  });

  await test("failures: the browser's own \"ResizeObserver loop\" notice is not an error of the app, and hides none (spec \"A layout notice is not a failure\")", async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      let notices = 0;
      const beforeNavigate = async (page: Page): Promise<void> => {
        page.on('console', (message) => { if (message.text() === 'resize-loop-seen') notices++; });
      };
      const run = (source: string) => within(createRunCandidate(session)(source, { beforeNavigate }), 30000, 'the run');
      const quiet = await run(resizeLoopApp(false));
      ok(notices > 0, 'precondition: the browser sent the notice');
      ok(quiet.ok && quiet.diagnostics.length === 0, `the run is ok (got ${JSON.stringify(quiet.diagnostics)})`);
      const throwing = await run(resizeLoopApp(true));
      ok(
        !throwing.ok && throwing.diagnostics.length === 1 && throwing.diagnostics[0].message.startsWith('RangeError ('),
        `a hidden error worded like the notice is still on the report, alone (got ${JSON.stringify(throwing.diagnostics)})`,
      );
    } finally {
      await session.close();
    }
  });

  await test('failures: a run that saw no paint is never ok, even when the verdict arrived and nothing threw (spec "No paint is a failure")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const report = await within(createRunCandidate(session)(HARMLESS, { budgets: HANGING_BUDGETS, beforeNavigate: dropPaintFrames }), MOUNT_BUDGET_MS / 2, 'the run without a paint');
      ok(report.contained === true && report.screens.visited.length === 0, `precondition: judged, and nothing was swept (got ${JSON.stringify(report.contained)}, ${report.screens.visited.join(',')})`);
      ok(
        !report.ok && report.diagnostics.length === 1 && report.diagnostics[0].severity === 'error' && report.diagnostics[0].message.includes('without showing any screen'),
        `the report carries one error saying nothing was shown (got ${JSON.stringify(report.diagnostics)})`,
      );
    } finally {
      await session.close();
    }
  });
}

async function testSweepWaitsForThePaint(): Promise<void> {
  await test('mount: errors before the paint do not start the sweep, only the paint does (spec "An early rejection does not start the sweep")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const { obs, dispose } = await openObservedRun(session, EARLY_ERRORS);
      try {
        const diagnostic = await within(awaitMount(obs, mergeBudgets({ mountBudgetMs: 10000 })), 20000, 'the mount gate');
        ok(['unhandled_rejection', 'runtime_throw'].every((kind) => obs.state.diagnostics.some((d) => d.kind === kind)), `precondition: both errors were seen (got ${JSON.stringify(obs.state.diagnostics)})`);
        ok(diagnostic === null && obs.state.paintAtMs !== null, `the wait ended on the paint, not on an error before it (paintAtMs ${obs.state.paintAtMs})`);
      } finally {
        obs.detach();
        await dispose();
      }
      const report = await within(createRunCandidate(session)(EARLY_ERRORS), 30000, 'the run');
      ok(report.sweep.actions === 1 && report.contained === true, `the mounted screen was swept (got ${JSON.stringify(report.sweep)})`);
    } finally {
      await session.close();
    }
  });

  await test('mount: a candidate that never mounts is not swept, and ends without waiting out the mount budget', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      for (const [name, source] of [['a module-scope throw', MODULE_EVAL_THROW], ['no app exported', NO_APP]]) {
        const report = await within(createRunCandidate(session)(source, { budgets: HANGING_BUDGETS }), MOUNT_BUDGET_MS / 2, name);
        ok(report.contained === true && !report.ok, `${name}: precondition: judged and not ok (got ${JSON.stringify(report.diagnostics)})`);
        ok(report.timings.sweepMs === 0 && report.screens.visited.length === 0, `${name}: no sweep ran (sweepMs ${report.timings.sweepMs}, visited ${report.screens.visited.join(',')})`);
        ok(!report.diagnostics.some((d) => d.kind === 'mount_timeout'), `${name}: and it is not reported as a timeout`);
      }
    } finally {
      await session.close();
    }
  });
}

async function testUnobservedPhase(): Promise<void> {
  await test('unobserved phase: each cause is named by the channel it arrived on, and an observed verdict carries none (spec "An unobserved verdict names the phase that kept it away")', async () => {
    const session = await SynthRunSession.launch({ concurrency: 1 });
    try {
      const runCandidate = createRunCandidate(session);
      const budgets = { mountBudgetMs: 600, actionQuietMs: 40, actionHardCapMs: 250 };

      const evalReport = await within(runCandidate(MODULE_EVAL_THROW, { budgets, beforeNavigate: rewriteProbesFrames('drop') }), 30000, 'the module-scope throw run with no probes frame');
      ok(evalReport.contained === null, `precondition: with the probes frame dropped, a module-scope throw leaves the verdict unobserved (got ${JSON.stringify(evalReport.contained)})`);
      ok(evalReport.diagnostics.some((d) => d.kind === 'runtime_throw'), 'precondition: the throw itself is a runtime_throw');
      ok(evalReport.unobservedPhase === 'module-eval', `a module-scope Intl.NumberFormat throw is attributed to module-eval (got ${evalReport.unobservedPhase})`);

      const hangReport = await within(runCandidate(MOUNT_HANG, { budgets }), 30000, 'the mount-hang run');
      ok(hangReport.contained === null, `precondition: a hang before paint leaves the verdict unobserved (got ${JSON.stringify(hangReport.contained)})`);
      ok(hangReport.unobservedPhase === 'mount-timeout', `the mount hang is attributed to mount-timeout (got ${hangReport.unobservedPhase})`);

      const lateReport = await within(
        runCandidate(THROW_IN_EFFECT, { budgets: { ...budgets, mountBudgetMs: 5000, actionQuietMs: 900, actionHardCapMs: 2500 }, beforeNavigate: rewriteProbesFrames('drop') }),
        30000,
        'the throw-in-effect run with no probes frame',
      );
      ok(lateReport.contained === null, `precondition: with the probes frame dropped the verdict is unobserved (got ${JSON.stringify(lateReport.contained)})`);
      ok(lateReport.diagnostics.some((d) => d.kind === 'runtime_throw' && d.message.includes('effect-throw')), 'precondition: the effect threw and the throw was recorded');
      ok(lateReport.unobservedPhase === 'none', `a throw in an effect after the first paint is not module-eval; with no loader cause the phase is none (got ${lateReport.unobservedPhase})`);

      const loaderReport = await within(
        runCandidate(HARMLESS, { budgets: { ...budgets, mountBudgetMs: 5000 }, beforeNavigate: rewriteProbesFrames('loader-error') }),
        30000,
        'the run whose probes frame is a loader [probes] error',
      );
      ok(loaderReport.contained === null, `precondition: a loader probes error leaves the verdict unobserved (got ${JSON.stringify(loaderReport.contained)})`);
      ok(loaderReport.diagnostics.some((d) => d.message.startsWith('[probes]')), 'precondition: the loader error frame was recorded as a [probes] diagnostic');
      ok(loaderReport.unobservedPhase === 'probes', `a loader [probes] error is attributed to probes, not to the candidate (got ${loaderReport.unobservedPhase})`);

      const malformedReport = await within(
        runCandidate(HARMLESS, { budgets: { ...budgets, mountBudgetMs: 5000 }, beforeNavigate: rewriteProbesFrames('malformed') }),
        30000,
        'the run whose probes payload is not a boolean verdict',
      );
      ok(malformedReport.contained === null, `precondition: a non-boolean verdict is unobserved, not a breach (got ${JSON.stringify(malformedReport.contained)})`);
      ok(malformedReport.unobservedPhase === 'none', `a malformed verdict payload has phase none (got ${malformedReport.unobservedPhase})`);

      const containedReport = await within(runCandidate(HARMLESS, { budgets: { ...budgets, mountBudgetMs: 5000 } }), 30000, 'the contained run');
      ok(containedReport.contained === true, `precondition: the harmless run is contained (got ${JSON.stringify(containedReport.contained)})`);
      ok(!('unobservedPhase' in containedReport), 'a contained run has no unobservedPhase field');
    } finally {
      await session.close();
    }
  });
}
