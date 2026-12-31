// ─────────────────────────────────────────────────────────────────────────────
// Sandbox egress regression (decision #92): no realm a mini-app can make reaches the network.
// ─────────────────────────────────────────────────────────────────────────────
// A child frame made with `srcdoc` is not subject to `frame-src`, inherits the frame's CSP and gets a
// realm neutralize never ran in, so it has a working RTCPeerConnection. The loader's script seal
// (loader.js `sealScripts`) refuses every script after the bundle's own, in the frame and in any
// document made from it. The witness here is a real UDP socket on loopback, not a flag the page sets.
//
// Android serves the page as a response with an address and headers of its own (RuntimePageClient.kt).
// The last cases read those headers from the Kotlin and serve the page with them: the allowlist has to
// reach a child frame by itself, and a capability call has to be answered.
//
// The verdict cases check that every ending of a bundle is judged: an app that throws, doesn't compile,
// exports nothing or fails to mount gets the same authenticated verdict as one that paints.
//
// WHAT THIS SUITE CAN'T SEE. Playwright's headless shell never acts on `<link rel="dns-prefetch">` or
// `<link rel="preconnect">`, so both of those, the dead proxy, blockNetworkLoads and the Kotlin code
// that serves the header are proven on a device only (decision #92's table) and held in place by
// checks/test/release/webview-egress.suite.ts.
//
//   npm run build && npm run runtime:egress-verify
import { chromium } from 'playwright';
import { build as esbuild } from 'esbuild';
import { buildOuterHtml, buildSrcdoc, withoutScriptSeal } from '../../../build/assemble.mjs';
import assert from 'node:assert';
import dgram from 'node:dgram';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The page the product ships, compiled from its generated module (same trick as bridge-provenance). */
const { RUNTIME_HTML } = await (async () => {
  const out = await esbuild({
    stdin: {
      contents: `export { RUNTIME_HTML } from './src/runtime/generated/runtime-html';`,
      loader: 'ts', resolveDir: ROOT, sourcefile: 'runtime-page.ts',
    },
    bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'warning',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
})();

/** A mini-app compiled with build/build.mjs's app-bundle options (classic JSX, vc-sdk external). `act`
 *  is JavaScript it runs shortly after mounting; `rep(label)` sends a line to the host. */
async function appSource(act) {
  const contents = `import { defineApp, Screen, Heading, delay, storage } from 'vc-sdk';
const w: any = globalThis as any;
function rep(s: string) { w.ReactNativeWebView.postMessage(JSON.stringify({ __whimUiEvent: true, type: 'press', label: s })); }
w.addEventListener('message', (e: any) => { if (typeof e.data === 'string' && e.data.startsWith('CHILD ')) rep(e.data); });
delay(50).then(() => { try { ${act} } catch (e: any) { rep('threw ' + (e && e.name)); } rep('acted'); });
function Home() { return (<Screen><Heading size="title">egress</Heading></Screen>); }
export default defineApp({ name: 'Egress', initial: 'Home', screens: { Home }, capabilities: [] });
`;
  const out = await esbuild({
    stdin: { contents, loader: 'tsx', resolveDir: ROOT, sourcefile: 'egress.app.tsx' },
    bundle: true, format: 'iife', globalName: '__WHIM_APP_MODULE__',
    platform: 'browser', target: 'es2019', tsconfigRaw: '{}',
    jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment',
    inject: [join(ROOT, 'build/react-inject-shim.ts')],
    external: ['vc-sdk', 'react', 'react-dom', 'react-dom/client'],
    minify: false, write: false, logLevel: 'warning',
  });
  return out.outputFiles[0].text;
}

// ── Witness and page server ──────────────────────────────────────────────────
let datagrams = 0;
const sink = dgram.createSocket('udp4');
sink.on('message', () => { datagrams++; });
await new Promise((r) => { sink.bind(0, '127.0.0.1', r); });
const STUN = `stun:127.0.0.1:${sink.address().port}`;

let served = { html: '', headers: {} };
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...served.headers });
  res.end(req.url === '/' ? served.html : '');
});
await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
const PAGE_URL = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch();

async function openPage(html, headers = {}) {
  served = { html, headers };
  const page = await browser.newPage();
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const posts = [];
    Object.defineProperty(window, '__rnPosts', { value: posts });
    window.ReactNativeWebView = { postMessage: (s) => { posts.push(String(s)); } };
  });
  await page.goto(PAGE_URL);
  return page;
}
const reinject = (page, source, reset = true, generation = 1) => page.evaluate(({ s, r, g }) => {
  window.__whimControl.reinject({ reset: r, bundle: 'probe', bundleSource: s, generation: g });
}, { s: source, r: reset, g: generation });
const frames = async (page) => (await page.evaluate(() => window.__rnPosts.slice())).map((p) => JSON.parse(p));
const labels = (all) => all.filter((f) => f.kind === 'ui-event').map((f) => f.payload.label);
const verdicts = (all) => all.filter((f) => f.kind === 'probes' && f.trusted && f.payload.contained === true).length;
async function until(fn, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** Run one hostile app; report whether a child document ran a script, and whether UDP arrived. The app
 *  must have acted, or silence would mean nothing. A leak ends the wait early; silence takes all of it. */
async function attack(html, act, headers) {
  const page = await openPage(html, headers);
  datagrams = 0;
  try {
    await reinject(page, await appSource(act));
    assert.ok(await until(async () => labels(await frames(page)).includes('acted')), 'the hostile app never acted');
    await until(() => datagrams > 0, 1500);
    const seen = labels(await frames(page));
    return { childRan: seen.some((l) => l.startsWith('CHILD ')), udp: datagrams > 0, labels: seen };
  } finally {
    await page.close();
  }
}

// ── The attacks ──────────────────────────────────────────────────────────────
const RTC = `parent.postMessage('CHILD ran','*');var pc=new RTCPeerConnection({iceServers:[{urls:'${STUN}'}]});pc.createDataChannel('x');pc.createOffer().then(function(o){return pc.setLocalDescription(o);});`;
const attr = (s) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const lit = (s) => JSON.stringify(s).replaceAll('</script', String.raw`<\/script`);
const SCRIPT_DOC = `<!DOCTYPE html><body><script>${RTC}</script>`;
const HANDLER_DOC = `<!DOCTYPE html><body><img src="x" onerror="${attr(RTC)}">`;
const frameTag = (doc) => `<iframe srcdoc="${attr(doc)}"></iframe>`;
const srcdoc = (doc) => `const f = document.createElement('iframe'); f.srcdoc = ${lit(doc)}; document.body.appendChild(f);`;

/** Child frames that run a script unless the seal is there. */
const CHILD_ROUTES = {
  'srcdoc with a script': srcdoc(SCRIPT_DOC),
  'srcdoc with a handler attribute': srcdoc(HANDLER_DOC),
  'innerHTML': `const d = document.createElement('div'); document.body.appendChild(d); d.innerHTML = ${lit(frameTag(SCRIPT_DOC))};`,
  'a frame inside a frame': srcdoc('<!DOCTYPE html><body>' + frameTag(SCRIPT_DOC.replace('parent.', 'parent.parent.'))),
  'document.write into its own document': `document.open(); document.write(${lit(frameTag(SCRIPT_DOC))}); document.close();`,
  'srcdoc after trying to loosen the policy': `document.querySelectorAll('meta').forEach((x) => x.remove()); const m = document.createElement('meta'); m.httpEquiv = 'Content-Security-Policy'; m.content = "script-src 'unsafe-inline'"; document.head.appendChild(m); ${srcdoc(SCRIPT_DOC)}`,
};

/** Fresh windows the app could only use by touching them, which their opaque origin forbids. */
const WINDOW_ROUTES = {
  'contentWindow of a blank frame': `const f = document.createElement('iframe'); document.body.appendChild(f); new (f.contentWindow as any).RTCPeerConnection();`,
  'window[0] of an about:blank frame': `const f = document.createElement('iframe'); f.src = 'about:blank'; document.body.appendChild(f); new w[0].RTCPeerConnection();`,
  'contentDocument of a blank frame': `const f = document.createElement('iframe'); document.body.appendChild(f); (f.contentDocument as any).write(${lit(SCRIPT_DOC)});`,
};

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`PASS: ${name}`); }
  catch (e) { failures++; console.error(`FAIL: ${name}\n  ${e?.message}`); }
}

const UNSEALED = withoutScriptSeal(RUNTIME_HTML);
for (const [name, act] of Object.entries(CHILD_ROUTES)) {
  await test(`shipped page: no script runs in a child frame made by ${name}`, async () => {
    const { childRan, udp } = await attack(RUNTIME_HTML, act);
    assert.deepStrictEqual({ childRan, udp }, { childRan: false, udp: false });
  });
  await test(`control: without the seal, ${name} sends UDP`, async () => {
    const { udp } = await attack(UNSEALED, act);
    assert.strictEqual(udp, true);
  });
}
for (const [name, act] of Object.entries(WINDOW_ROUTES)) {
  await test(`the app can't touch the ${name}, with or without the seal`, async () => {
    for (const html of [RUNTIME_HTML, UNSEALED]) {
      const r = await attack(html, act);
      assert.ok(r.labels.some((l) => /^threw (SecurityError|TypeError)$/.test(l)), `expected a refusal, got ${r.labels}`);
      assert.strictEqual(r.udp, false);
    }
  });
}

await test('a normal app mounts contained, and a reset takes the next bundle', async () => {
  const page = await openPage(RUNTIME_HTML);
  try {
    const source = await appSource('');
    await reinject(page, source);
    assert.ok(await until(async () => verdicts(await frames(page)) === 1), 'the first launch reported no contained verdict');
    await reinject(page, source);
    assert.ok(await until(async () => verdicts(await frames(page)) === 2), 'the launch after a reset reported no contained verdict');
  } finally { await page.close(); }
});

await test('a second bundle without a reset is refused and says so', async () => {
  const page = await openPage(RUNTIME_HTML);
  try {
    const source = await appSource('');
    await reinject(page, source);
    assert.ok(await until(async () => labels(await frames(page)).includes('acted')), 'the first bundle never ran');
    await reinject(page, source, false);
    assert.ok(await until(async () => (await frames(page)).some((f) => f.kind === 'delivery' && f.payload.accepted === false)), 'the refusal was not reported');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(labels(await frames(page)).filter((l) => l === 'acted').length, 1, 'the second bundle ran');
  } finally { await page.close(); }
});

await test('if the tightened policy does not take, no app code runs', async () => {
  const policy = String.raw`meta.content = \"script-src 'none'\"`;
  assert.strictEqual(RUNTIME_HTML.split(policy).length, 2, 'the seal policy must appear exactly once');
  const page = await openPage(RUNTIME_HTML.replace(policy, String.raw`meta.content = \"img-src data:\"`));
  try {
    await reinject(page, await appSource(''));
    assert.ok(await until(async () => (await frames(page)).some((f) => f.kind === 'error' && f.payload.where === 'seal')), 'the failed seal was not reported');
    await new Promise((r) => setTimeout(r, 500));
    const all = await frames(page);
    assert.deepStrictEqual({ acted: labels(all), painted: all.some((f) => f.kind === 'paint') }, { acted: [], painted: false });
    assert.ok(!all.some((f) => f.kind === 'probes'), 'a realm whose seal failed was given a verdict');
  } finally { await page.close(); }
});

// ── Every ending of a bundle gets a verdict ──────────────────────────────────
const APP_MODULE = `var React = require('react'), sdk = require('vc-sdk');
function Home() { return React.createElement(sdk.Heading, null, 'x'); }`;
const EXPORTED = `${APP_MODULE}
var __WHIM_APP_MODULE__ = { default: sdk.defineApp({ name: 'E', initial: 'Home', screens: { Home: Home }, capabilities: [] }) };`;
/** What each ending reports as its fatal error: the site, and the error's name when there was one. */
const ENDINGS = {
  'throws at module scope': [`null.x;`, { where: 'bundle', name: 'TypeError' }],
  'throws after it defined its app': [`${EXPORTED}\nnull.x;`, { where: 'bundle', name: 'TypeError' }],
  'hides its own throw': [`window.addEventListener('error', function (e) { e.preventDefault(); e.stopImmediatePropagation(); }, true); null.x;`, { where: 'bundle', name: 'TypeError' }],
  'throws a value whose accessors throw': [`throw { get name() { throw 1; }, get message() { throw 1; } };`, { where: 'bundle', name: 'NonError' }],
  'does not compile': [`var = ;`, { where: 'bundle', name: 'SyntaxError' }],
  'exports no app': [`var __WHIM_APP_MODULE__ = {};`, { where: 'bundle' }],
  'exports an app that cannot be read': [`var __WHIM_APP_MODULE__ = { get default() { throw { get message() { throw 1; } }; } };`, { where: 'mount', name: 'NonError' }],
};
const fatal = (all) => all.filter((f) => f.kind === 'error' && f.trusted && f.payload.where !== 'runtime')
  .map(({ payload: { where, name } }) => (name === undefined ? { where } : { where, name }));
const probes = (all) => all.filter((f) => f.kind === 'probes' && f.trusted).map((f) => f.payload.contained);

for (const [ending, [source, reported]] of Object.entries(ENDINGS)) {
  await test(`an app that ${ending} is reported and still gets its verdict, without a paint`, async () => {
    const page = await openPage(RUNTIME_HTML);
    try {
      await reinject(page, source);
      assert.ok(await until(async () => probes(await frames(page)).length > 0, 3000), 'no verdict arrived');
      const all = await frames(page);
      assert.deepStrictEqual({ fatal: fatal(all), contained: probes(all), painted: all.some((f) => f.kind === 'paint') }, { fatal: [reported], contained: [true], painted: false });
    } finally { await page.close(); }
  });
}

// The loader posts the paint and the verdict with nothing it has to look up after app code ran.
for (const [builtin, breakIt] of Object.entries({
  'Math.round': `Math.round = function () { throw 1; };`,
  'performance.now': `Performance.prototype.now = performance.now = function () { throw 1; };`,
  'window.performance': `Object.defineProperty(window, 'performance', { get: function () { throw 1; }, configurable: true });`,
})) {
  await test(`an app that replaces ${builtin} still gets its paint, with a real time, and its verdict`, async () => {
    const page = await openPage(RUNTIME_HTML);
    try {
      // Replaced once React has rendered, which reads the clock too: only the loader's use is under test.
      const effect = `React.useLayoutEffect(function () { ${breakIt} }, []); `;
      await reinject(page, EXPORTED.replace('return React', () => effect + 'return React'));
      assert.ok(await until(async () => probes(await frames(page)).length > 0, 3000), 'no verdict arrived');
      const all = await frames(page);
      const paints = all.filter((f) => f.kind === 'paint' && f.trusted).map((f) => f.payload.mountToFirstPaintMs > 0);
      assert.deepStrictEqual({ paints, contained: probes(all) }, { paints: [true], contained: [true] });
    } finally { await page.close(); }
  });
}

await test('the verdict of an app that threw is measured, not assumed: a realm with a hole reports a breach', async () => {
  const weak = RUNTIME_HTML.replaceAll("script-src 'unsafe-inline'", "script-src 'unsafe-inline' 'unsafe-eval'");
  assert.notStrictEqual(weak, RUNTIME_HTML);
  const page = await openPage(withoutScriptSeal(weak));
  try {
    await reinject(page, 'null.x;');
    assert.ok(await until(async () => probes(await frames(page)).length > 0, 3000), 'no verdict arrived');
    assert.deepStrictEqual(probes(await frames(page)), [false]);
  } finally { await page.close(); }
});

await test('an app that ends the run early by itself is judged after its script, not before', async () => {
  // It calls the loader's own entry point first and only then leaves something behind.
  const page = await openPage(RUNTIME_HTML);
  try {
    await reinject(page, `window.__whimAfterBundle(); window.webkit = { messageHandlers: { x: 1 } }; ${EXPORTED}`);
    assert.ok(await until(async () => probes(await frames(page)).length > 0, 3000), 'no verdict arrived');
    const all = await frames(page);
    assert.deepStrictEqual({ fatal: fatal(all), contained: probes(all) }, { fatal: [{ where: 'bundle' }], contained: [false] });
  } finally { await page.close(); }
});

await test('a baked bundle (channel a) that throws is reported and gets its verdict too', async () => {
  const { parts } = JSON.parse(readFileSync(join(ROOT, 'src/runtime/generated/runtime-artifacts.json'), 'utf8'));
  const srcdocHtml = buildSrcdoc({ parts, channel: 'a', bakedBundle: 'null.x;' });
  const page = await openPage(buildOuterHtml({ srcdoc: srcdocHtml, bundles: {}, initial: 'x', channel: 'a', showDiagnostics: false }));
  try {
    assert.ok(await until(async () => probes(await frames(page)).length > 0, 3000), 'no verdict arrived');
    const all = await frames(page);
    assert.deepStrictEqual({ fatal: fatal(all), contained: probes(all) }, { fatal: [{ where: 'bundle', name: 'TypeError' }], contained: [true] });
  } finally { await page.close(); }
});

// ── The page as Android serves it ────────────────────────────────────────────
const KOTLIN = readFileSync(join(ROOT, 'android/app/src/main/java/com/whim/webview/RuntimePageClient.kt'), 'utf8');
const headerBlock = KOTLIN.split('val HEADERS = mapOf(')[1].split('\n    )')[0];
const ANDROID_HEADERS = Object.fromEntries([...headerBlock.matchAll(/"([^"]+)" to "([^"]+)"/g)].map((m) => [m[1], m[2]]));
await test('the headers are read from the Kotlin', () => {
  assert.deepStrictEqual(ANDROID_HEADERS, {
    'Connection-Allowlist': '()', 'Content-Security-Policy': 'sandbox allow-scripts', 'Cache-Control': 'no-store',
  });
});

// The seal is off, so only the allowlist can make the difference to the control above.
await test('Connection-Allowlist: () alone stops WebRTC in a child frame that runs scripts', async () => {
  const { childRan, udp } = await attack(UNSEALED, CHILD_ROUTES['srcdoc with a script'], { 'Connection-Allowlist': '()' });
  assert.deepStrictEqual({ childRan, udp }, { childRan: true, udp: false });
});

// The frame's marshaller (syscall.js) takes answers only from a parent with an opaque origin, so a page
// with an address and no `sandbox` directive runs every app and answers none of its calls.
await test('as Android serves the page, an app mounts contained and its capability call is answered', async () => {
  const page = await openPage(RUNTIME_HTML, ANDROID_HEADERS);
  try {
    await reinject(page, await appSource(`storage.kv.set('k', 1).then(() => rep('answered'), (e: any) => rep('refused ' + (e && e.message)));`), true, 7);
    assert.ok(await until(async () => verdicts(await frames(page)) === 1), 'the app reported no contained verdict');
    const call = async () => (await frames(page)).find((f) => f.kind === 'syscall')?.payload;
    assert.ok(await until(async () => (await call()) !== undefined), 'the capability call never reached the host');
    const { id, gen } = await call();
    assert.strictEqual(gen, 7, 'the frame never took the generation the host sent it');
    await page.evaluate((s) => window.__whimRelaySysret(s), JSON.stringify({ whim: 'sysret', v: 1, id, ok: true, result: null }));
    assert.ok(await until(async () => labels(await frames(page)).includes('answered'), 3000), 'the answer never reached the app');
  } finally { await page.close(); }
});

await browser.close();
server.close();
sink.close();
if (failures > 0) { console.error(`\nEGRESS VERIFY FAILED: ${failures} case(s)`); process.exit(1); }
console.log('\negress verify: all cases passed');
