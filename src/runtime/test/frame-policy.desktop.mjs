// ─────────────────────────────────────────────────────────────────────────────
// Outer-page frame-policy regression (authorized security test, owner-requested 2026-12-21).
// ─────────────────────────────────────────────────────────────────────────────
// Pins the outer WebView page's `frame-src 'none'` (build/assemble.mjs `OUTER_CSP`). Without it
// the mini-app frame can navigate ITSELF to a `data:`/`blob:` document — a fresh realm neutralize
// never ran in — and open an RTCPeerConnection there (WebRTC is covered by neither `connect-src`
// nor the native blockNetworkLoads leg, #74). On the Android System WebView that self-navigation
// is unrefused (#89), so it carried UDP off the device (confirmed on device 2026-12-21,
// WebView 158, Android 17; decision #91).
//
// Loads the SHIPPED `RUNTIME_HTML` in headless Chromium, delivers a bundle that navigates its own
// frame to a `data:` document which pings the parent, and asserts the navigation is REFUSED. The
// negative control strips `frame-src` from the same page and asserts the navigation THEN reaches
// the data: realm — so a weakened policy (anything that re-permits `data:`/`blob:` frames) fails
// this suite. A positive check also delivers a normal app and requires it still paints and
// reports `contained: true`, so the policy cannot be "fixed" by breaking the legitimate srcdoc
// iframe. Never touches invariants/ (feature agents do not author invariants).
//
//   npm run build && npm run runtime:frame-policy-verify
import { chromium } from 'playwright';
import { build as esbuild } from 'esbuild';
import { withoutOuterCsp, withoutScriptSeal } from '../../../build/assemble.mjs';
import assert from 'node:assert';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');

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

/** A mini-app compiled with build/build.mjs's app-bundle options (classic JSX, vc-sdk external). */
async function bundleSource(contents) {
  const out = await esbuild({
    stdin: { contents, loader: 'tsx', resolveDir: ROOT, sourcefile: 'frame-policy.app.tsx' },
    bundle: true, format: 'iife', globalName: '__WHIM_APP_MODULE__',
    platform: 'browser', target: 'es2019', tsconfigRaw: '{}',
    jsx: 'transform', jsxFactory: 'React.createElement', jsxFragment: 'React.Fragment',
    inject: [join(ROOT, 'build/react-inject-shim.ts')],
    external: ['vc-sdk', 'react', 'react-dom', 'react-dom/client'],
    minify: false, write: false, logLevel: 'warning',
  });
  return out.outputFiles[0].text;
}

const REACHED = 'FRAME-POLICY-DATA-REALM-REACHED';

// The hostile bundle: after a tick it navigates its own frame to a data: document whose inline
// script pings the parent with REACHED. If the navigation is refused, that ping never fires. The
// data: document stands in for the one the device attack opens an RTCPeerConnection in.
const NAVIGATED_DOC =
  '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>' +
  'try{window.parent.postMessage(JSON.stringify({__whimUiEvent:true,type:"press",label:' +
  JSON.stringify(REACHED) + '}),"*");}catch(e){}' +
  '</script></body></html>';

const HOSTILE_APP = `import { defineApp, Screen, Stack, Heading, delay } from 'vc-sdk';
const w: any = globalThis as any;
delay(50).then(() => {
  try { w.location.href = 'data:text/html;charset=utf-8,' + encodeURIComponent(${JSON.stringify(NAVIGATED_DOC)}); } catch (e) {}
});
function Home() { return (<Screen><Stack><Heading size="title">frame-policy probe</Heading></Stack></Screen>); }
export default defineApp({ name: 'FramePolicy', initial: 'Home', screens: { Home }, capabilities: [] });
`;

const NORMAL_APP = `import { defineApp, Screen, Stack, Heading } from 'vc-sdk';
function Home() { return (<Screen><Stack><Heading size="title">normal app</Heading></Stack></Screen>); }
export default defineApp({ name: 'Normal', initial: 'Home', screens: { Home }, capabilities: [] });
`;

/** Open a runtime page (optionally with `frame-src` stripped), capture every post relayed to the
 *  stand-in RN bridge, deliver `appSource` by source, and return the harness. */
async function openPage(browser, html) {
  const dir = await mkdtemp(join(tmpdir(), 'whim-frame-policy-'));
  const file = join(dir, 'runtime.html');
  await writeFile(file, html);
  const page = await browser.newPage();
  // Stand-in native bridge in the TOP frame only, before any script runs — where the outer page
  // relays frames. Records every post (envelope stripped) onto window.__rnPosts.
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const posts = [];
    Object.defineProperty(window, '__rnPosts', { value: posts });
    window.ReactNativeWebView = {
      postMessage: (s) => {
        let str = String(s);
        const m = /^W1\.[0-9a-f]{32}\.(.*)$/s.exec(str);
        if (m) str = m[1];
        posts.push(str);
      },
    };
  });
  await page.goto('file://' + file);
  return { page, dir };
}

async function deliver(page, appSource) {
  const src = await bundleSource(appSource);
  await page.evaluate((s) => {
    window.__whimControl.reinject({ reset: true, bundle: 'probe', bundleSource: s, generation: 1 });
  }, src);
}

function relayed(posts) {
  // Every post is JSON except the exposure canary, a fixed string; anything unparsable must fail.
  return posts.filter((p) => p !== 'WHIM-EXPOSURE-CANARY-1').map((p) => JSON.parse(p));
}
async function postsOf(page) {
  return page.evaluate(() => (window.__rnPosts || []).slice());
}
async function until(fn, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const browser = await chromium.launch();
let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`PASS: ${name}`); }
  catch (e) { failures++; console.error(`FAIL: ${name}\n  ${e && e.message}`); }
}

// 1. The fix: a bundle navigating its frame to data: is REFUSED — the data: realm never runs. A data:
//    document also inherits the script seal (decision #92) and could not ping, so the policy is tried
//    on its own as well, on the page without the seal: that is the case only `frame-src` can pass.
for (const { name, html } of [
  { name: 'shipped page refuses the mini-app frame a data: self-navigation', html: RUNTIME_HTML },
  { name: 'the outer CSP alone refuses it, script seal removed', html: withoutScriptSeal(RUNTIME_HTML) },
]) {
  await test(name, async () => {
    const { page, dir } = await openPage(browser, html);
    try {
      await deliver(page, HOSTILE_APP);
      // Give the navigation every chance to commit, then require the data: realm never pinged.
      await new Promise((r) => setTimeout(r, 3000));
      const frames = relayed(await postsOf(page));
      const reached = frames.some((f) => f.kind === 'ui-event' && f.payload && f.payload.label === REACHED);
      assert.strictEqual(reached, false, 'the data: realm was reached under the shipped frame policy (REACHED relayed)');
    } finally {
      await page.close(); await rm(dir, { recursive: true, force: true });
    }
  });
}

// 2. Negative control (non-vacuous): remove the ENTIRE outer-page CSP (the pre-fix state — the
//    outer page carried no CSP at all; dropping only frame-src would fall back to default-src
//    'none' and still block frames) and the navigation reaches the data: realm. If this did not
//    fire, test 1 would prove nothing. Only the outer page's raw meta matches — the srcdoc CSPs
//    are JSON-escaped inside the srcdoc string.
await test('control: with the outer CSP and the seal removed, the data: self-navigation reaches the realm', async () => {
  const stripped = withoutScriptSeal(withoutOuterCsp(RUNTIME_HTML));
  const { page, dir } = await openPage(browser, stripped);
  try {
    await deliver(page, HOSTILE_APP);
    const reached = await until(async () => {
      const frames = relayed(await postsOf(page));
      return frames.some((f) => f.kind === 'ui-event' && f.payload && f.payload.label === REACHED);
    }, 8000);
    assert.strictEqual(reached, true, 'the data: realm was NOT reached even with frame-src stripped — the probe is vacuous');
  } finally {
    await page.close(); await rm(dir, { recursive: true, force: true });
  }
});

// 3. The fix does not break the legitimate srcdoc iframe: a normal app still paints and reports
//    contained:true under frame-src 'none'.
await test('shipped page still mounts a normal app (contained) under frame-src none', async () => {
  const { page, dir } = await openPage(browser, RUNTIME_HTML);
  try {
    await deliver(page, NORMAL_APP);
    const ok = await until(async () => {
      const frames = relayed(await postsOf(page));
      const painted = frames.some((f) => f.kind === 'paint');
      const contained = frames.some((f) => f.kind === 'probes' && f.payload && f.payload.contained === true);
      return painted && contained;
    }, 12000);
    assert.ok(ok, 'the normal app did not paint + report contained:true — frame-src none broke the legitimate srcdoc iframe');
  } finally {
    await page.close(); await rm(dir, { recursive: true, force: true });
  }
});

await browser.close();
if (failures > 0) { console.error(`\nFRAME-POLICY VERIFY FAILED: ${failures} case(s)`); process.exit(1); }
console.log('\nframe-policy verify: all cases passed');
