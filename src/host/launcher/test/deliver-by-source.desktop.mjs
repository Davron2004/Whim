// ─────────────────────────────────────────────────────────────────────────────
// deliver-by-source desktop verification (launcher-shell / #5 D3 — task 3.3).
// ─────────────────────────────────────────────────────────────────────────────
// Proves that a fixture delivered BY SOURCE (the launcher's host-record path) renders and
// contains IDENTICALLY to its baked twin, under the same headless Chromium the invariant suite
// uses. This is a STANDALONE verify — it never touches `invariants/` (§16.4: feature agents do
// not author invariants). It builds the SAME outer page the runtime ships and drives
// `__whimControl.reinject({ bundleSource })` against an EMPTY baked map, so the bytes can only
// have come from the host-supplied source.
//
// Render + verdict parity is checked here on desktop; syscall parity is the on-device
// acceptance (water-counter by source, task 7.2 — the desktop syscall sink is the RN host).
//
// It also checks what a by-source realm does with what it is handed (beta-1 D3/D4/D5), reading
// the frames the outer page relays to RN: a render error the app never caught is ONE trusted
// `render` frame (the one render-error-frame.json holds for the launcher suite), the orb inset
// pads the app's Screen without reaching the theme global, and a focused field is scrolled back
// into view when the viewport shrinks. And what the page itself does (design-system-v1 D4,
// sandbox-rendering): `paint` reaches RN stamped with the generation the host bound, the page, the
// iframe and the realm's canvas paint the theme's `bg`, and the viewport allows zoom. And that the
// launcher's own theme frame (design-system-v1 D3) reaches the realm whole, and that the shipped page
// waiting warm (task 18.4) holds no app and hands the launch a recreated realm. And that RN's half of
// the bridge provenance check (webview-bridge-provenance D1, D2, D5: `runtime-message-auth`) reads the
// shipped page as it really posts: its signed warm answer, and its exposure report and canary.
//
//   npm run build && node src/host/launcher/test/deliver-by-source.desktop.mjs
import { chromium } from 'playwright';
import { build as esbuild } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { buildSrcdoc, buildOuterHtml, withoutOuterCsp } from '../../../../build/assemble.mjs';
import { PAGE_BG } from '../../../design/generated/page.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..');
const PAGES = join(HERE, '.deliver-pages');

const artifacts = JSON.parse(await readFile(join(ROOT, 'src/runtime/generated/runtime-artifacts.json'), 'utf8'));
const { parts, bundles } = artifacts;
const SRC = bundles['tip-splitter'];
const WATER_SRC = bundles['water-counter'];
const pick = (t, re) => { const m = (t || '').match(re); return m ? m[1] : null; };

async function writePage(name, html) {
  await mkdir(PAGES, { recursive: true });
  const p = join(PAGES, name + '.html');
  await writeFile(p, html);
  return p;
}

/** Poll `ready` until it holds or `timeoutMs` passes. A condition that never holds just lets the
 *  run continue, and the verdict below reports what was actually on the page. */
async function until(ready, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** How many children each frame's `#whim-root` has (frames without one are skipped). */
async function rootChildCounts(page) {
  const counts = [];
  for (const f of page.frames()) {
    const n = await f.evaluate(() => document.getElementById('whim-root')?.childNodes.length ?? null).catch(() => null);
    if (n !== null) counts.push(n);
  }
  return counts;
}

async function run(browser, file, drive, waitForVerdict = true) {
  const page = await browser.newPage();
  const errors = [];
  const errorDetails = [];
  page.on('pageerror', (e) => {
    errors.push(String(e?.message || e));
    errorDetails.push({ name: String(e?.name || ''), message: String(e?.message || e) });
  });
  await page.goto(pathToFileURL(file).href, { waitUntil: 'load', timeout: 20000 });
  if (drive) await drive(page);
  if (waitForVerdict) {
    await page.waitForFunction(() => (document.title || '') !== 'WHIM:pending', { timeout: 12000 }).catch(() => {});
    // Then until the sandboxed app has actually rendered into its root.
    await until(async () => (await rootChildCounts(page)).some((n) => n > 0));
  } else {
    // A bootstrap that fails closed reports itself as a page error.
    await until(async () => errors.length > 0);
  }
  const dom = await page.evaluate(() => ({
    title: document.title || '',
    probes: document.getElementById('probes')?.textContent || '',
    delivery: document.getElementById('delivery')?.textContent || '',
    paint: document.getElementById('paint')?.textContent || '',
  }));
  let iframeState = null;
  for (const f of page.frames()) {
    try {
      const state = await f.evaluate(() => {
        const root = document.getElementById('whim-root');
        if (!root) return null;
        const own = Object.prototype.hasOwnProperty;
        let publicSdk = null;
        try {
          publicSdk = typeof window.__whimRequire === 'function'
            ? window.__whimRequire('vc-sdk')
            : null;
          // eslint-disable-next-line no-restricted-syntax -- intentional: the probe is READING whether vc-sdk is reachable; a throw here is the "absent" answer, and logging it inside a headless-Chromium probe is noise, not signal
        } catch {}
        return {
          text: root.innerText,
          rootChildren: root.childNodes.length,
          publicNavRoot: !!publicSdk && own.call(publicSdk, 'NavRoot'),
          publicNavRootProps: !!publicSdk && own.call(publicSdk, 'NavRootProps'),
          bootstrap: own.call(window, '__WHIM_VC_SDK_INTERNAL__'),
          loaderInstalled: typeof window.__whimAfterBundle === 'function',
          generation: own.call(window, '__whimGeneration'),
          appModule: own.call(window, '__WHIM_APP_MODULE__'),
        };
      });
      if (state) iframeState = state;
      // eslint-disable-next-line no-restricted-syntax -- intentional: a non-sandbox frame refusing evaluate is not the frame being probed; the probe skips it and reports on the frames it could read
    } catch {}
  }
  await page.close();
  return { dom, errors, errorDetails, iframeState, iframeText: iframeState?.text || '' };
}

const srcdocB = buildSrcdoc({ parts, channel: 'b' });
// Baked twin: tip-splitter in the baked map, autostarted by name.
const bakedPage = await writePage('baked', buildOuterHtml({
  srcdoc: srcdocB, bundles: { 'tip-splitter': SRC }, initial: 'tip-splitter', channel: 'b',
}));
// By-source: EMPTY baked map; the bytes can only come from the host-supplied bundleSource.
const sourcePage = await writePage('by-source', buildOuterHtml({
  srcdoc: srcdocB, bundles: {}, initial: 'tip-splitter', channel: 'b', autostart: false,
}));
// Non-default source: initial/baked-map defaults to tip-splitter, but we inject water-counter by
// source. Proves the selected card's bundle overrides the baked initial (B1 regression guard).
const nonDefaultPage = await writePage('non-default-source', buildOuterHtml({
  srcdoc: srcdocB, bundles: { 'tip-splitter': SRC }, initial: 'tip-splitter', channel: 'b', autostart: false,
}));

const bootstrapVariants = {
  missing: parts.sdkInject + '\ndelete globalThis.__WHIM_VC_SDK_INTERNAL__;',
  invalid: parts.sdkInject + `
Object.defineProperty(globalThis, '__WHIM_VC_SDK_INTERNAL__', {
  value: Object.freeze({ NavRoot: null }),
  enumerable: false,
  writable: false,
  configurable: true,
});`,
  undeletable: parts.sdkInject + `
(function makeBootstrapUndeletableAfterValidation() {
  var realGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  Object.getOwnPropertyDescriptor = function (target, key) {
    var descriptor = realGetOwnPropertyDescriptor(target, key);
    if (target === globalThis && key === '__WHIM_VC_SDK_INTERNAL__' && descriptor) {
      Object.defineProperty(target, key, {
        value: descriptor.value,
        enumerable: descriptor.enumerable,
        writable: descriptor.writable,
        configurable: false,
      });
    }
    return descriptor;
  };
})();`,
};

// ── Realm behavior (beta-1 D3/D4/D5) ─────────────────────────────────────────
const RENDER_ERROR_FRAME = JSON.parse(await readFile(join(HERE, 'render-error-frame.json'), 'utf8'));

/** A mini-app written here, compiled with build/build.mjs's app-bundle options (`bundleApp`). */
async function bundleSource(contents) {
  const out = await esbuild({
    stdin: { contents, loader: 'tsx', resolveDir: ROOT, sourcefile: 'realm-check.app.tsx' },
    bundle: true, format: 'iife', globalName: '__WHIM_APP_MODULE__',
    platform: 'browser', target: 'es2019',
    tsconfigRaw: '{}',
    jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment',
    inject: [join(ROOT, 'build/react-inject-shim.ts')],
    external: ['vc-sdk', 'react', 'react-dom', 'react-dom/client'],
    minify: false, write: false, logLevel: 'warning',
  });
  return out.outputFiles[0].text;
}

/** The launcher's theme-frame builder and the token module, compiled from their TypeScript sources
 *  (both pure, no React Native) so this check delivers exactly what the host builds. */
const { themeFrame, resolveTokens, COLORS, TINTS } = await (async () => {
  const out = await esbuild({
    stdin: {
      contents: `export { themeFrame } from './src/host/launcher/theme-frame';
export { resolveTokens } from './src/host/ui/tokens-pure';
export { COLORS, TINTS } from './src/design/tokens';`,
      loader: 'ts', resolveDir: ROOT, sourcefile: 'host-theme.ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'warning',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
})();

/** The page the product ships, the pool's warm probe, the host's delivery script builder and its
 *  provenance check, from their sources: the warm check drives the real page with exactly what the
 *  host injects, and reads what it posts exactly as the host does. */
const { RUNTIME_HTML, WARM_PROBE_JS, WARM_ANSWER, deliverBySourceJs, acceptRuntimeMessage, authControlJs, mintRuntimeToken, RuntimeChannel, EXPOSURE_CANARY, exposureCode } = await (async () => {
  const out = await esbuild({
    stdin: {
      contents: `export { RUNTIME_HTML } from './src/runtime/generated/runtime-html';
export { WARM_PROBE_JS, WARM_ANSWER } from './src/host/launcher/webview-pool';
export { deliverBySourceJs } from './src/host/launcher/deliver';
export { acceptRuntimeMessage, authControlJs, mintRuntimeToken, RuntimeChannel, EXPOSURE_CANARY, exposureCode } from './src/host/launcher/runtime-message-auth';`,
      loader: 'ts', resolveDir: ROOT, sourcefile: 'host-pool.ts',
    },
    bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'warning',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
})();
const productPage = await writePage('product', RUNTIME_HTML);
const navigablePage = await writePage('product-navigable', withoutOuterCsp(RUNTIME_HTML));
/** The OS CSPRNG standing in for the `WhimRandom` module. */
const nodeRandom = { randomHex: (n) => randomBytes(n).toString('hex') };

const LEDGER_ERROR = `class LedgerError extends Error {
  constructor(message: string) { super(message); this.name = 'LedgerError'; }
}`;
const BREAKS_AFTER_PAINT = await bundleSource(`import { defineApp, Screen, Button, useState } from 'vc-sdk';
${LEDGER_ERROR}
function Home() {
  const [broken, setBroken] = useState(false);
  if (broken) throw new LedgerError('Alice owes 40');
  return <Screen><Button label="Break" onPress={() => setBroken(true)} /></Screen>;
}
export default defineApp({ name: 'Breaks', initial: 'Home', screens: { Home }, capabilities: [] });
`);
const BREAKS_BEFORE_PAINT = await bundleSource(`import { defineApp } from 'vc-sdk';
${LEDGER_ERROR}
function Home(): never { throw new LedgerError('Alice owes 40'); }
export default defineApp({ name: 'Breaks at once', initial: 'Home', screens: { Home }, capabilities: [] });
`);
// A real TypeError at each place an app's own code can throw uncaught after it has painted.
const THROWS_TYPE_ERRORS = await bundleSource(`import { defineApp, Screen, Button, interval, useState } from 'vc-sdk';
const total = (trip: any) => trip.alice.total;
function Home() {
  const [ticking, setTicking] = useState(false);
  interval(() => { setTicking(false); total({}); }, 10, { running: ticking });
  return <Screen>
    <Button label="Handler" onPress={() => { total({}); }} />
    <Button label="Interval" onPress={() => setTicking(true)} />
    <Button label="Timeout" onPress={() => { setTimeout(() => total({}), 0); }} />
    <Button label="Frame" onPress={() => { requestAnimationFrame(() => total({})); }} />
    <Button label="Microtask" onPress={() => { queueMicrotask(() => total({})); }} />
    <Button label="Observer" onPress={() => { new ResizeObserver(() => total({})).observe(document.body); }} />
    <Button label="Not an error" onPress={() => { throw 'Alice owes 40'; }} />
  </Screen>;
}
export default defineApp({ name: 'Throws', initial: 'Home', screens: { Home }, capabilities: [] });
`);
const THROWS_WHILE_LOADING = await bundleSource(`import { defineApp, Screen } from 'vc-sdk';
const trips: any = {};
const total = trips.alice.total;
function Home() { return <Screen>{total}</Screen>; }
export default defineApp({ name: 'Throws at once', initial: 'Home', screens: { Home }, capabilities: [] });
`);
// A box its own ResizeObserver resizes on every report, so the browser sends its "ResizeObserver loop"
// notice, which is no error of the app; and a throw in a listener the app adds by hand, which is.
const RESIZE_LOOP = await bundleSource(`import { defineApp, Screen, Button, useEffect } from 'vc-sdk';
const w = window as any;
w.__errorEvents = 0;
w.addEventListener('error', () => { w.__errorEvents += 1; });
w.addEventListener('by-hand', () => { w.nothing.total; });
function Home() {
  useEffect(() => {
    const box = document.createElement('div');
    box.style.height = '10px';
    document.body.appendChild(box);
    let grown = 0;
    new ResizeObserver(() => { if (grown++ < 5) box.style.height = (10 + grown) + 'px'; }).observe(box);
  }, []);
  const inAnObserver = () => {
    new ResizeObserver(() => {}).observe(document.body);
    new ResizeObserver(() => { w.dispatchEvent(new Event('by-hand')); }).observe(document.body);
  };
  return <Screen>
    <Button label="By hand" onPress={() => { setTimeout(() => w.dispatchEvent(new Event('by-hand')), 0); }} />
    <Button label="In an observer" onPress={inAnObserver} />
  </Screen>;
}
export default defineApp({ name: 'Box', initial: 'Home', screens: { Home }, capabilities: [] });
`);
// Looks for the runtime's error-name functions, tries to silence `reportError`, then breaks.
const SILENCES_REPORTS = await bundleSource(`import { defineApp, Screen } from 'vc-sdk';
const w = window as any;
w.__sawErrorNames = '__WHIM_ERROR_NAMES__' in w;
try { w.reportError = () => {}; } catch {}
try { Object.defineProperty(w, 'reportError', { value: () => {} }); } catch {}
if (w) throw new RangeError('Alice owes 40');
export default defineApp({ name: 'Silent', initial: 'Home', screens: { Home: () => <Screen /> }, capabilities: [] });
`);
const INPUT_AT_THE_BOTTOM = await bundleSource(`import { defineApp, Screen, Stack, Text, TextInput, useState } from 'vc-sdk';
function Home() {
  const [note, setNote] = useState('');
  const rows = Array.from({ length: 40 }, (_, i) => <Text key={i}>Row {i + 1}</Text>);
  return <Screen><Stack>{rows}<TextInput label="Note" value={note} onChange={setNote} /></Stack></Screen>;
}
export default defineApp({ name: 'Note', initial: 'Home', screens: { Home }, capabilities: [] });
`);

// Full-height iframe (no diagnostics panel), nothing baked: every realm gets its bytes by source.
const realmPage = await writePage('realm', buildOuterHtml({
  srcdoc: srcdocB, bundles: {}, initial: 'realm-check', channel: 'b', autostart: false, showDiagnostics: false,
}));

/** Deliver `source` (with `theme`) into a fresh realm and wait for its first paint, or for the app to
 *  end while loading. `relayed()`
 *  is every frame the outer page handed RN, as RN would parse it; `realm()` is the sandbox frame.
 *  `window.__realmPaints` (outer page) keeps every raw `paint` message a realm posted to it. */
async function openRealm(browser, source, theme, viewport = { width: 400, height: 2000 }, prepare = async () => {}) {
  const page = await browser.newPage({ viewport });
  await prepare(page);
  await page.addInitScript(() => {
    if (window.top !== window) return; // the outer page only: the realm keeps the loader's own stub
    const frames = [];
    const paints = [];
    Object.defineProperty(window, '__relayed', { value: frames });
    Object.defineProperty(window, '__realmPaints', { value: paints });
    window.ReactNativeWebView = { postMessage: (s) => frames.push(JSON.parse(s)) };
    window.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string' && ev.data.includes('"kind":"paint"')) paints.push(ev.data);
    });
  });
  await page.goto(pathToFileURL(realmPage).href, { waitUntil: 'load', timeout: 20000 });
  await page.evaluate(({ src, th }) => globalThis.__whimControl.reinject({
    reset: true, bundle: 'realm-check', bundleSource: src, generation: 2, theme: th,
  }), { src: source, th: theme });
  const relayed = () => page.evaluate(() => window.__relayed.slice());
  await until(async () => (await relayed()).some((f) => f.kind === 'paint' || f.payload?.where === 'bundle'));
  const realm = () => page.frames().find((f) => f !== page.mainFrame());
  return { page, relayed, realm };
}

/** Frames the outer page relays that report an error, after a pause long enough for a second
 *  report of the same failure (the loader would post it in the same task) to have arrived. */
async function errorFramesSettled(relayed) {
  await until(async () => (await relayed()).some((f) => f.kind === 'error'), 5000);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const frames = await relayed();
  return {
    errors: frames.filter((f) => f.kind === 'error' || (f.kind === 'rejected-forgery' && f.forgedKind === 'error')),
    leaked: JSON.stringify(frames).includes('Alice'),
  };
}

/** What WebKit does to every uncaught error of an opaque-origin document, in any engine: the realm's
 *  `error` event says "Script error." and carries no error object. */
async function muteErrorsAsWebKit(page) {
  await page.addInitScript(() => {
    if (window.top === window) return;
    Object.defineProperty(ErrorEvent.prototype, 'error', { get: () => null, configurable: true });
    Object.defineProperty(ErrorEvent.prototype, 'message', { get: () => 'Script error.', configurable: true });
  });
}

/** The Screen's resolved padding, and whether the inset reached anything a mini-app can read. */
function screenAndReachableInset() {
  const screen = document.getElementById('whim-root')?.firstElementChild;
  const style = screen ? window.getComputedStyle(screen) : null;
  return {
    paddingTop: style?.paddingTop ?? null,
    paddingBottom: style?.paddingBottom ?? null,
    themeKeys: Object.keys(window.__WHIM_THEME__ ?? {}),
    sdkInsetExports: Object.keys(window.__whimRequire('vc-sdk')).filter((k) => /inset|chrome/i.test(k)),
  };
}

const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;

/** An uncaught error names its class whether the engine hands over the error object (Chromium) or
 *  withholds it (WebKit, so every iPhone), and its message leaves the realm in neither case. */
async function errorClassChecks(browser, checks, detail) {
  for (const [engine, prepare] of [['', undefined], [', error object withheld', muteErrorsAsWebKit]]) {
    const runtime = (name) => ({ kind: 'error', trusted: true, payload: { where: 'runtime', name } });
    for (const [button, name] of [
      ['Handler', 'TypeError'], ['Interval', 'TypeError'], ['Timeout', 'TypeError'], ['Frame', 'TypeError'],
      ['Microtask', 'TypeError'], ['Observer', 'TypeError'], ['Not an error', 'NonError'],
    ]) {
      const { page, relayed, realm } = await openRealm(browser, THROWS_TYPE_ERRORS, undefined, undefined, prepare);
      await realm().getByText(button).click();
      const { errors, leaked } = await errorFramesSettled(relayed);
      const check = `uncaught error class: ${button}${engine}`;
      checks[check] = isDeepStrictEqual(errors, [runtime(name)]) && !leaked;
      detail[check] = `errors=${JSON.stringify(errors)} message-leaked=${leaked}`;
      await page.close();
    }
    const { page, relayed } = await openRealm(browser, THROWS_WHILE_LOADING, undefined, undefined, prepare);
    const { errors } = await errorFramesSettled(relayed);
    const check = `uncaught error class: while loading${engine}`;
    checks[check] = isDeepStrictEqual(errors.map((f) => [f.trusted, f.payload.where, f.payload.name]), [[true, 'runtime', 'TypeError'], [true, 'bundle', 'TypeError']]);
    detail[check] = `errors=${JSON.stringify(errors)}`;
    await page.close();
  }
}

/** The browser's "ResizeObserver loop" notice is no error of the app, also where the engine withholds
 *  its words; an error thrown where the runtime cannot name it still is one. And app code can neither
 *  reach the functions that name errors nor replace the `reportError` that carries them. */
async function errorNoticeChecks(browser, checks, detail) {
  for (const [engine, prepare, byHand] of [['', undefined, 'TypeError'], [', error object withheld', muteErrorsAsWebKit, 'NonError']]) {
    for (const button of ['By hand', 'In an observer']) {
      const { page, relayed, realm } = await openRealm(browser, RESIZE_LOOP, undefined, undefined, prepare);
      const events = () => realm().evaluate(() => window.__errorEvents);
      await until(async () => (await events()) > 0, 5000);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const notices = await events();
      const reported = (await relayed()).filter((f) => f.kind === 'error').length;
      await realm().getByText(button).click();
      const { errors } = await errorFramesSettled(relayed);
      const check = `resize notice is no error, a listener's throw is: ${button}${engine}`;
      checks[check] = notices > 0 && reported === 0 &&
        isDeepStrictEqual(errors.map((f) => [f.trusted, f.payload.where, f.payload.name]), [[true, 'runtime', byHand]]);
      detail[check] = `notices=${notices} reported=${reported} then errors=${JSON.stringify(errors)}`;
      await page.close();
    }
    const { page, relayed, realm } = await openRealm(browser, SILENCES_REPORTS, undefined, undefined, prepare);
    const { errors, leaked } = await errorFramesSettled(relayed);
    const sawErrorNames = await realm().evaluate(() => window.__sawErrorNames);
    const check = `app code cannot silence or read error reports${engine}`;
    checks[check] = sawErrorNames === false && !leaked &&
      isDeepStrictEqual(errors.map((f) => [f.trusted, f.payload.where, f.payload.name]), [[true, 'runtime', 'RangeError'], [true, 'bundle', 'RangeError']]);
    detail[check] = `saw-error-names=${sawErrorNames} errors=${JSON.stringify(errors)} message-leaked=${leaked}`;
    await page.close();
  }
}

async function realmChecks(browser) {
  const checks = {};
  const detail = {};

  {
    const { page, relayed, realm } = await openRealm(browser, BREAKS_AFTER_PAINT);
    await realm().getByText('Break').click();
    const { errors, leaked } = await errorFramesSettled(relayed);
    checks['render error after paint'] = isDeepStrictEqual(errors, [RENDER_ERROR_FRAME]) && !leaked;
    detail['render error after paint'] = `errors=${JSON.stringify(errors)} message-leaked=${leaked}`;
    await page.close();
  }
  {
    const { page, relayed } = await openRealm(browser, BREAKS_BEFORE_PAINT);
    const { errors, leaked } = await errorFramesSettled(relayed);
    checks['render error before paint'] = isDeepStrictEqual(errors, [RENDER_ERROR_FRAME]) && !leaked;
    detail['render error before paint'] = `errors=${JSON.stringify(errors)} message-leaked=${leaked}`;
    await page.close();
  }

  await errorClassChecks(browser, checks, detail);
  await errorNoticeChecks(browser, checks, detail);

  // tip-splitter's Screen pads with the lg token (20px). The loader sanitizes what the host sent,
  // and installs the rest of the theme as the global the SDK reads its colours from.
  const colors = { primary: '#123456' };
  for (const [name, chromeInsetBottom, paddingBottom] of [
    ['inset 106', 106, '126px'],
    ['inset over the cap', 5000, '220px'],
    ['negative inset', -40, '20px'],
    ['inset that is not a number', '84', '20px'],
    ['no inset', undefined, '20px'],
  ]) {
    const theme = chromeInsetBottom === undefined ? { colors } : { colors, chromeInsetBottom };
    const { page, realm } = await openRealm(browser, SRC, theme);
    const seen = await realm().evaluate(screenAndReachableInset);
    checks[name] = seen.paddingTop === '20px' && seen.paddingBottom === paddingBottom &&
      isDeepStrictEqual(seen.themeKeys, ['colors']) && seen.sdkInsetExports.length === 0;
    detail[name] = `padding top=${seen.paddingTop} bottom=${seen.paddingBottom} (want ${paddingBottom}) theme keys=${JSON.stringify(seen.themeKeys)} sdk inset exports=${JSON.stringify(seen.sdkInsetExports)}`;
    await page.close();
  }

  // The launcher's own theme frame (design-system-v1 D3) for a dark phone at 135% text with Reduce
  // Motion and Increase Contrast, for an `ocean` app, delivered as MiniAppView delivers it (with the
  // orb inset): the realm installs every field but the inset, and its Screen paints from them.
  {
    const frame = themeFrame(resolveTokens({ scheme: 'dark', fontScale: 1.35, reduceMotion: true, increaseContrast: true, platform: 'ios' }), 'ocean');
    const { page, realm } = await openRealm(browser, SRC, { ...frame, chromeInsetBottom: 106 });
    const seen = await realm().evaluate(() => {
      const screen = window.getComputedStyle(document.getElementById('whim-root').firstElementChild);
      return { theme: window.__WHIM_THEME__, bg: screen.backgroundColor, color: screen.color, fontSize: screen.fontSize };
    });
    const want = { theme: frame, bg: rgb(COLORS.dark.bg), color: rgb(COLORS.dark.text), fontSize: '22.95px' /* body 17 × 1.35 */ };
    checks['host theme frame'] = frame.colors.primary === TINTS.ocean.dark && isDeepStrictEqual(seen, want);
    detail['host theme frame'] = `seen=${JSON.stringify(seen)} want=${JSON.stringify(want)}`;
    await page.close();
  }

  // The outer page stamps `paint` with the generation the host bound the realm at, as it does
  // nav-depth; the realm's own counter (1 for every fresh realm) never reaches the host.
  {
    const { page, relayed } = await openRealm(browser, SRC, { colors });
    await page.evaluate((src) => globalThis.__whimControl.reinject({
      reset: true, bundle: 'realm-check', bundleSource: src, generation: 5, theme: { colors: { primary: '#123456' } },
    }), SRC);
    const paints = async () => (await relayed()).filter((f) => f.kind === 'paint');
    await until(async () => (await paints()).length >= 2);
    const seen = (await paints()).map((f) => ({ trusted: f.trusted, generation: f.payload?.generation, ms: typeof f.payload?.mountToFirstPaintMs, app: f.payload?.appName }));
    checks['paint stamped with the bound generation'] = isDeepStrictEqual(seen, [
      { trusted: true, generation: 2, ms: 'number', app: 'Tip Splitter' },
      { trusted: true, generation: 5, ms: 'number', app: 'Tip Splitter' },
    ]);
    detail['paint stamped with the bound generation'] = `paints=${JSON.stringify(seen)}`;

    // The reset recreated the iframe: the first realm's own authenticated paint, reaching the page
    // after it, fails the rotated nonce, so it never reaches RN stamped with the new generation.
    const [oldRealmPaint] = await page.evaluate(() => window.__realmPaints.slice());
    await page.evaluate((raw) => window.postMessage(raw, '*'), oldRealmPaint);
    const refused = async () => (await relayed()).filter((f) => f.kind === 'rejected-forgery' && f.forgedKind === 'paint');
    await until(async () => (await refused()).length > 0, 3000);
    const after = (await paints()).length;
    checks['old realm paint after a reset'] = (await refused()).length === 1 && after === 2;
    detail['old realm paint after a reset'] = `refused=${(await refused()).length} paints relayed=${after}`;
    await page.close();
  }

  // The outer page, the iframe and the realm's own canvas paint the delivered theme's `bg` (the
  // token module's light `bg` without one, or with one that is not a #rrggbb colour), and both
  // documents let native controls follow the phone's scheme.
  for (const [name, theme, want] of [
    ['canvas without a theme', undefined, PAGE_BG],
    ['canvas in the theme bg', { colors: { bg: '#2A1B3C' } }, '#2A1B3C'],
    ['canvas with a bg that is not a colour', { colors: { bg: 'red;background:url(x)' } }, PAGE_BG],
  ]) {
    const { page, realm } = await openRealm(browser, SRC, theme);
    const outer = await page.evaluate(() => ({
      html: window.getComputedStyle(document.documentElement).backgroundColor,
      body: window.getComputedStyle(document.body).backgroundColor,
      iframe: window.getComputedStyle(document.getElementById('whim-iframe')).backgroundColor,
      scheme: window.getComputedStyle(document.documentElement).colorScheme,
    }));
    const inner = await realm().evaluate(() => ({
      html: window.getComputedStyle(document.documentElement).backgroundColor,
      body: window.getComputedStyle(document.body).backgroundColor,
      scheme: window.getComputedStyle(document.documentElement).colorScheme,
    }));
    const painted = [outer.html, outer.body, outer.iframe, inner.html, inner.body];
    checks[name] = painted.every((c) => c === rgb(want)) && outer.scheme === 'light dark' && inner.scheme === 'light dark';
    detail[name] = `want ${rgb(want)}; outer=${JSON.stringify(outer)} realm=${JSON.stringify(inner)}`;
    await page.close();
  }

  {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(realmPage).href, { waitUntil: 'load', timeout: 20000 });
    const viewport = await page.evaluate(() => document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? null);
    checks['viewport allows zoom'] = typeof viewport === 'string' && viewport.includes('width=device-width') && !/maximum-scale|user-scalable/.test(viewport);
    detail['viewport allows zoom'] = `viewport=${JSON.stringify(viewport)}`;
    await page.close();
  }

  {
    const { page, realm } = await openRealm(browser, INPUT_AT_THE_BOTTOM, undefined);
    const field = () => realm().evaluate(() => {
      const r = document.querySelector('input').getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, viewport: window.innerHeight, focused: document.activeElement?.tagName ?? null };
    });
    const before = await field();
    await realm().focus('input');
    // The keyboard opening: the viewport shrinks until the focused field is entirely below it.
    await page.setViewportSize({ width: 400, height: Math.floor(before.top / 2) });
    // Layout is fractional: a field scrolled flush with the bottom edge can overhang it by <1px.
    const inView = (f) => f.top >= 0 && f.bottom <= f.viewport + 1;
    await until(async () => inView(await field()), 3000);
    const after = await field();
    checks['focused field after a resize'] = inView(before) && after.focused === 'INPUT' &&
      after.viewport < before.top && inView(after);
    detail['focused field after a resize'] = `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`;
    await page.close();
  }

  // The warm WebView (design-system-v1 task 18.4): the shipped page loaded with no app. Handed its
  // token, it answers the warm probe, signed, and tells RN nothing else; its idle realm has no app in
  // it. The launch the host then delivers gets a recreated iframe: nothing the idle realm held is in
  // it, and a frame carrying the idle realm's nonce is refused as a forgery.
  {
    const page = await browser.newPage({ viewport: { width: 400, height: 800 } });
    await page.addInitScript(() => {
      if (window.top !== window) return;
      const raw = [];
      const fromRealm = [];
      Object.defineProperty(window, '__raw', { value: raw });
      Object.defineProperty(window, '__fromRealm', { value: fromRealm });
      window.ReactNativeWebView = { postMessage: (s) => raw.push(s) };
      window.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' && ev.data.includes('"__whimHarness":true')) fromRealm.push(ev.data);
      });
    });
    await page.goto(pathToFileURL(productPage).href, { waitUntil: 'load', timeout: 20000 });
    const idleReady = async () => (await page.evaluate(() => window.__fromRealm.slice())).find((s) => JSON.parse(s).kind === 'ready');
    await until(async () => (await idleReady()) !== undefined);
    const idle = page.frames().find((f) => f !== page.mainFrame());
    const idleRealm = await idle.evaluate(() => {
      window.__heldByTheIdleRealm = true;
      return {
        app: Object.prototype.hasOwnProperty.call(window, '__WHIM_APP_MODULE__'),
        rendered: document.getElementById('whim-root')?.childNodes.length ?? 0,
        held: window.__heldByTheIdleRealm === true,
      };
    });
    const token = mintRuntimeToken(nodeRandom);
    await page.evaluate(authControlJs(token));
    await page.evaluate(WARM_PROBE_JS);
    const toRN = async () => (await page.evaluate(() => window.__raw.slice()));
    const posted = await toRN();
    // As RN reads them: the body of a post signed with this page load's token, else null (dropped).
    const verified = (raw) => { const v = acceptRuntimeMessage(raw, token); return v.ok ? v.body : null; };
    const warm = posted.map(verified).filter((body) => body === null || !body.startsWith('{"__whimHostLog"'));

    await page.evaluate(deliverBySourceJs({ name: 'Tip Splitter', source: SRC, generation: 9, theme: { colors } }));
    const relayed = async () => (await toRN()).slice(posted.length).map(verified).filter((body) => body !== null).map((body) => JSON.parse(body));
    const paints = async () => (await relayed()).filter((f) => f.kind === 'paint');
    await until(async () => (await paints()).length > 0);
    // By element: the hidden exposure-probe frame is on the page too until its deadline.
    const launch = await (await page.$('#whim-iframe')).contentFrame();
    const launchRealm = await launch.evaluate(() => ({
      held: Object.prototype.hasOwnProperty.call(window, '__heldByTheIdleRealm'),
      rendered: (document.getElementById('whim-root')?.childNodes.length ?? 0) > 0,
    }));
    const forged = JSON.stringify({ ...JSON.parse(await idleReady()), kind: 'paint', payload: { mountToFirstPaintMs: 1 } });
    await page.evaluate((raw) => window.postMessage(raw, '*'), forged);
    const refused = async () => (await relayed()).filter((f) => f.kind === 'rejected-forgery' && f.forgedKind === 'paint');
    await until(async () => (await refused()).length > 0, 3000);
    const seen = {
      warm, idleRealm, launchRealm,
      paints: (await paints()).map((f) => [f.trusted, f.payload?.generation]),
      refused: (await refused()).length,
    };
    checks['warm page, then a launch'] = isDeepStrictEqual(seen, {
      warm: [WARM_ANSWER],
      idleRealm: { app: false, rendered: 0, held: true },
      launchRealm: { held: false, rendered: true },
      paints: [[true, 9]],
      refused: 1,
    });
    detail['warm page, then a launch'] = JSON.stringify(seen);
    await page.close();
  }

  // The same page loaded with its scripts off (as iOS starts a WebView while the network-deny rule
  // list is not compiled, decision #74): its orchestration never ran, so there is no control to take
  // the token or answer the probe. The host's injections run there without throwing and the page
  // posts nothing, so the pool never hands it out.
  {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(pathToFileURL(productPage).href, { waitUntil: 'load', timeout: 20000 });
    await page.evaluate(() => {
      const posted = [];
      Object.defineProperty(window, '__raw', { value: posted });
      window.ReactNativeWebView = { postMessage: (s) => posted.push(s) };
    });
    await page.evaluate(authControlJs(mintRuntimeToken(nodeRandom)));
    await page.evaluate(WARM_PROBE_JS);
    const answers = await page.evaluate(() => window.__raw.slice());
    const control = await page.evaluate(() => typeof window.__whimControl);
    checks['warm probe with the page’s scripts off'] = answers.length === 0 && control === 'undefined';
    detail['warm probe with the page’s scripts off'] = `answers=${JSON.stringify(answers)} control=${control}`;
    await context.close();
  }

  // A load end reported twice for one page (Android may; iOS's history shim can post one), then a
  // launch: RN hands the real page its WebView's token again, the page keeps the one it holds, and
  // everything it signs from then on (the launch's paint included) is read through RN's channel.
  {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const raw = [];
      Object.defineProperty(window, '__raw', { value: raw });
      window.ReactNativeWebView = { postMessage: (s) => raw.push(s) };
    });
    await page.goto(pathToFileURL(productPage).href, { waitUntil: 'load', timeout: 20000 });
    const channel = new RuntimeChannel(nodeRandom);
    const loadEnd = async () => {
      let js = '';
      channel.deliver((script) => { js = script; });
      await page.evaluate(js);
      return js;
    };
    const preAuth = (await page.evaluate(() => window.__raw.length));
    const auths = [await loadEnd(), await loadEnd()];
    await page.evaluate(deliverBySourceJs({ name: 'Tip Splitter', source: SRC, generation: 4, theme: { colors } }));
    const bodies = [];
    let fed = preAuth;
    const feed = async () => {
      const raw = await page.evaluate(() => window.__raw.slice());
      while (fed < raw.length) { const body = channel.receive(raw[fed++]); if (body !== null) bodies.push(JSON.parse(body)); }
      return bodies.some((f) => f.kind === 'paint');
    };
    await until(feed, 6000);
    const seen = {
      sameToken: auths[0] === auths[1],
      paints: bodies.filter((f) => f.kind === 'paint').map((f) => f.payload?.generation),
      dropped: channel.snapshot().dropped,
    };
    checks['repeated load end, then a launch'] = isDeepStrictEqual(seen, { sameToken: true, paints: [4], dropped: 0 });
    detail['repeated load end, then a launch'] = JSON.stringify(seen);
    await page.close();
  }

  // The navigated-frame exposure probe (webview-bridge-provenance D5) on a page whose every frame
  // can see a native bridge stand-in: what the page posts, fed in order through RN's own channel,
  // is one exposure record per page load, the canary from a sub-frame joined to it, in the
  // device-diagnostics grammar; nothing else the page signed is dropped. A sub-frame's stand-in
  // carries its post to the top frame's record (not JSON, so the page itself reads nothing into it).
  // The shipped page's own CSP refuses the probe's navigation (decision #91); the page without it
  // stands for a WebView that does not enforce that policy, where the exposure must still be read.
  for (const { name, url, want } of [
    { name: 'exposure report as RN reads it', url: productPage, want: { record: { code: 'refused', webview: true }, canaryFrom: [], dropped: 0 } },
    { name: 'exposure report as RN reads it, outer CSP not enforced', url: navigablePage, want: { record: { code: 'navigated:android+canary', webview: true }, canaryFrom: ['sub-frame'], dropped: 1 } },
  ]) {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      if (window.top === window) {
        const raw = [];
        Object.defineProperty(window, '__raw', { value: raw });
        window.ReactNativeWebView = { postMessage: (s) => raw.push({ main: true, s: String(s) }) };
        window.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.startsWith('native:')) raw.push({ main: false, s: ev.data.slice('native:'.length) });
        });
      } else {
        window.ReactNativeWebView = { postMessage: (s) => window.top.postMessage(`native:${s}`, '*') };
      }
    });
    await page.goto(pathToFileURL(url).href, { waitUntil: 'load', timeout: 20000 });
    const posts = [];
    const collect = async () => { posts.splice(0, posts.length, ...(await page.evaluate(() => window.__raw.slice()))); };
    const records = [];
    const channel = new RuntimeChannel(nodeRandom, { exposure: (r) => records.push(r) });
    let auth = '';
    channel.deliver((js) => { auth = js; });
    await page.evaluate(auth);
    let fed = 0;
    const feed = async () => { await collect(); while (fed < posts.length) channel.receive(posts[fed++].s); };
    await until(async () => { await feed(); return records.length > 0; }, 6000);
    // The canary and the report take separate paths to RN; whichever comes second has had time to.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await feed();
    const canary = posts.filter((p) => p.s === EXPOSURE_CANARY);
    const record = channel.snapshot().exposure;
    const seen = {
      record: record && { code: exposureCode(record), webview: /^chrome-\d+$/.test(record.webview ?? '') },
      canaryFrom: canary.map((p) => (p.main ? 'main frame' : 'sub-frame')),
      dropped: channel.snapshot().dropped,
    };
    checks[name] = isDeepStrictEqual(seen, want);
    detail[name] = JSON.stringify(seen);
    await page.close();
  }
  return { checks, detail };
}

const bootstrapFailurePages = {};
for (const [name, sdkInject] of Object.entries(bootstrapVariants)) {
  bootstrapFailurePages[name] = await writePage(`bootstrap-${name}`, buildOuterHtml({
    srcdoc: buildSrcdoc({ parts: { ...parts, sdkInject }, channel: 'b' }),
    bundles: { 'tip-splitter': SRC },
    initial: 'tip-splitter',
    channel: 'b',
  }));
}

const browser = await chromium.launch();
const baked = await run(browser, bakedPage);
const bySource = await run(browser, sourcePage, async (page) => {
  await page.evaluate((src) => globalThis.__whimControl.reinject({ reset: true, bundle: 'tip-splitter', bundleSource: src, generation: 2 }), SRC);
});
// Inject water-counter by source into a page whose initial/baked map defaults to tip-splitter.
// The rendered iframe MUST show Water Counter, not Tip Splitter (B1 regression guard).
const nonDefault = await run(browser, nonDefaultPage, async (page) => {
  await page.evaluate((src) => globalThis.__whimControl.reinject({ reset: true, bundle: 'water-counter', bundleSource: src, generation: 2 }), WATER_SRC);
});
const bootstrapFailures = {};
for (const [name, file] of Object.entries(bootstrapFailurePages)) {
  bootstrapFailures[name] = await run(browser, file, null, false);
}
const realm = await realmChecks(browser);
await browser.close();

const verdict = (r, paintedCheck) => ({
  contained: pick(r.dom.probes, /contained=(true|false)/),
  accepted: /"accepted":\s*true/.test(r.dom.delivery),
  painted: paintedCheck(r.iframeText),
  errors: r.errors,
});
const A = verdict(baked, (t) => /Tip Splitter/.test(t) && /Per person/.test(t));
const B = verdict(bySource, (t) => /Tip Splitter/.test(t) && /Per person/.test(t));
// C: water-counter injected by source when initial/baked-map defaults to tip-splitter.
// Must render Water Counter, NOT Tip Splitter (B1 regression guard).
const C = verdict(nonDefault, (t) => /Water Counter/.test(t) && !/Tip Splitter/.test(t));

const normalRuntimeSurfaceOk = (result) =>
  result.iframeState?.publicNavRoot === false &&
  result.iframeState?.publicNavRootProps === false &&
  result.iframeState?.bootstrap === false &&
  result.iframeState?.loaderInstalled === true &&
  result.iframeState?.rootChildren > 0;

const expectedBootstrapFailure = (name, result) => {
  const typeError = result.errorDetails.some((error) =>
    error.name === 'TypeError' && (
      name === 'undeletable'
        ? /delete|erase/i.test(error.message)
        : /bootstrap is missing or invalid/.test(error.message)
    ));
  return typeError &&
    result.iframeState?.loaderInstalled === false &&
    result.iframeState?.generation === false &&
    result.iframeState?.appModule === false &&
    result.iframeState?.rootChildren === 0 &&
    result.dom.title === 'WHIM:pending' &&
    result.dom.delivery === '—' &&
    result.dom.paint === '—' &&
    result.dom.probes === '—';
};

const bootstrapFailureChecks = Object.fromEntries(
  Object.entries(bootstrapFailures).map(([name, result]) => [name, expectedBootstrapFailure(name, result)]),
);

console.log('deliver-by-source desktop parity (tip-splitter):');
console.log(`  baked    : contained=${A.contained} painted=${A.painted} accepted=${A.accepted}${A.errors.length ? ' ERR=' + A.errors.join('|') : ''}`);
console.log(`  by-source: contained=${B.contained} painted=${B.painted} accepted=${B.accepted}${B.errors.length ? ' ERR=' + B.errors.join('|') : ''}`);
console.log('deliver-by-source non-default app (water-counter over tip-splitter initial):');
console.log(`  non-default: contained=${C.contained} painted=${C.painted} accepted=${C.accepted}${C.errors.length ? ' ERR=' + C.errors.join('|') : ''}`);
console.log('vc-sdk loader-only navigation bootstrap:');
console.log(`  normal: public-root=${baked.iframeState?.publicNavRoot} public-props=${baked.iframeState?.publicNavRootProps} bootstrap=${baked.iframeState?.bootstrap} loader=${baked.iframeState?.loaderInstalled} rendered=${baked.iframeState?.rootChildren > 0}`);
for (const [name, result] of Object.entries(bootstrapFailures)) {
  const errors = result.errorDetails.map((error) => `${error.name}: ${error.message}`).join('|');
  console.log(`  ${name}: fail-closed=${bootstrapFailureChecks[name]}${errors ? ' ERR=' + errors : ''}`);
}
console.log('realm behavior of a by-source delivery:');
for (const [name, passed] of Object.entries(realm.checks)) {
  console.log(`  ${name}: ${passed ? 'ok' : 'FAILED'} — ${realm.detail[name]}`);
}
// Page B was built with an EMPTY baked map, so a rendered + contained tip-splitter proves the
// bytes came ONLY from the host-supplied bundleSource — identical verdict to the baked twin.
// Page C proves the selected source overrides the baked initial: water-counter renders,
// not the tip-splitter that would have run under the fallback path (B1 regression guard).

// Parity = same containment verdict + same render, with page B's bytes proven to be the
// host-supplied source (empty baked map). `accepted` is logged but not gated (the #delivery
// diagnostic is transient and reads the same on the known-good baked twin).
const ok =
  A.contained === 'true' &&
  B.contained === A.contained &&
  A.painted && B.painted === A.painted &&
  A.errors.length === 0 && B.errors.length === 0 &&
  C.contained === 'true' && C.painted && C.errors.length === 0 &&
  normalRuntimeSurfaceOk(baked) &&
  Object.values(bootstrapFailureChecks).every(Boolean) &&
  Object.values(realm.checks).every(Boolean);

if (!ok) {
  console.error('\n❌ by-source delivery verification failed.');
  if (!(A.contained === 'true' && B.contained === A.contained && A.painted && B.painted === A.painted && A.errors.length === 0 && B.errors.length === 0)) {
    console.error('   tip-splitter parity check failed.');
  }
  if (!(C.contained === 'true' && C.painted && C.errors.length === 0)) {
    console.error('   non-default source (water-counter) did NOT render when initial=tip-splitter (B1 regression).');
  }
  if (!normalRuntimeSurfaceOk(baked)) {
    console.error('   public vc-sdk/root-bootstrap surface was visible or the trusted loader did not render.');
  }
  for (const [name, passed] of Object.entries(bootstrapFailureChecks)) {
    if (!passed) console.error(`   ${name} bootstrap did not fail closed before delivery/mount.`);
  }
  for (const [name, passed] of Object.entries(realm.checks)) {
    if (!passed) console.error(`   realm check failed: ${name}.`);
  }
  process.exit(1);
}
console.log('\n✅ by-source delivery renders + contains identically to its baked twin.');
console.log('✅ non-default source (water-counter) renders correctly over tip-splitter initial (B1 guard green).');
console.log('✅ navigation bootstrap stays loader-only and missing/invalid/undeletable states fail closed.');
console.log('✅ a by-source realm reports an uncaught render error once, pads Screen by the sanitized orb inset without exposing it, and keeps a focused field in view.');
console.log('✅ the page stamps paint with the bound generation, paints the theme bg (light bg by default) and allows zoom.');
console.log('✅ the launcher’s theme frame reaches the realm whole, without the orb inset, and its Screen paints from it.');
