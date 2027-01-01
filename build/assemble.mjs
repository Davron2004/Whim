// ─────────────────────────────────────────────────────────────────────────────
// Whim build — HTML assembler (the server stand-in's page generator).
// ─────────────────────────────────────────────────────────────────────────────
// Pure functions that assemble the contained runtime:
//   • buildSrcdoc()  → the cross-origin iframe document (locked #35 CSP + the ordered
//                      runtime scripts: neutralize → react/react-dom → resolver → vc-sdk →
//                      probes → loader [→ channel-(a) baked bundle]).
//   • buildOuterHtml() → the WebView page that hosts the sandboxed iframe, drives the
//                      nonce handshake, AUTHENTICATES iframe→host frames, relays to the RN
//                      host (signed with RN's per-WebView-instance token once `auth` delivered it),
//                      renders the full probe JSON on-screen, runs the navigated-frame exposure
//                      probe, and exposes the RN→page control surface (realm-reset
//                      re-injection + named delivery + auth/warm).
// Reused for the RN app's RUNTIME_HTML and for the desktop invariant pages.

import { PAGE_BG } from '../src/design/generated/page.mjs';

// The locked #35 CSP. `script-src 'unsafe-inline'` WITHOUT `'unsafe-eval'` is load-bearing:
// it is the only leg that closes the `({}).constructor.constructor('…')` codegen hole. Never
// add `'unsafe-eval'`, `blob:`, or `data:` to script-src.
export const LOCKED_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; " +
  'img-src data:; ' +
  "connect-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'none'; " +
  "frame-src 'none'; " +
  "child-src 'none'; " +
  "worker-src 'none'";

// The OUTER WebView page's CSP (the page that hosts the sandboxed iframe). Historically absent,
// which left the mini-app frame free to navigate ITSELF to a `data:`/`blob:` document: the
// iframe's own `frame-src 'none'` governs the frame's CHILDREN, never its self-navigation —
// that navigation is checked against the EMBEDDER's (this page's) `frame-src`, and there was
// none. On Android a sub-frame self-navigation is unrefused (decision #89; iOS refuses it), so
// the mini-app reached a fresh realm neutralize never ran in and opened an RTCPeerConnection
// there — WebRTC is covered by neither `connect-src` nor the native blockNetworkLoads leg (#74),
// so STUN/TURN carried UDP off the device. Confirmed on the Android System WebView
// (158.0.8127.46, Android 17 emulator, offline release build) on 2026-12-21.
//
// `frame-src 'none'` here refuses every nested-context navigation to `data:`/`blob:`/`http(s):`.
// The legitimate mini-app frame and the exposure-probe frame are `srcdoc` documents the embedder
// installs (`about:srcdoc`), which inherit this policy and are NOT subject to `frame-src`, so they
// still load. `script-src 'unsafe-inline'` keeps the page's own inline orchestration script
// running; the page talks to RN through `ReactNativeWebView.postMessage`, not the network, so
// `connect-src 'none'` costs it nothing. Never widen `frame-src` here (that reopens this channel).
export const OUTER_CSP =
  "default-src 'none'; " +
  "script-src 'unsafe-inline'; " +
  "style-src 'unsafe-inline'; " +
  'img-src data:; ' +
  "connect-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'none'; " +
  "frame-src 'none'; " +
  "child-src 'none'; " +
  "worker-src 'none'";

const OUTER_CSP_META = '<meta http-equiv="Content-Security-Policy" content="' + OUTER_CSP + '">';

/** TESTS ONLY: an assembled page without the outer document's CSP, so frames can navigate. The suites
 *  that prove the layers under that policy (the nonce handshake, the token, the network guards) use
 *  it; each also covers the page as shipped. Throws unless the page carries the policy exactly once
 *  (the iframe's own CSP sits escaped in the srcdoc string and does not match). */
export function withoutOuterCsp(html) {
  if (html.split(OUTER_CSP_META).length !== 2) throw new Error('the page must carry OUTER_CSP exactly once');
  return html.replace(OUTER_CSP_META, '');
}

const SEAL_CALL = 'window.__whimSealScripts();';

/** TESTS ONLY: an assembled page whose bundles run without the script seal (loader.js, decision #92), so
 *  a suite can reach the layers under it: a second delivery into one realm, a document or child frame
 *  that runs scripts, a weakened srcdoc CSP. Throws unless the page carries the seal. */
export function withoutScriptSeal(html) {
  if (!html.includes(SEAL_CALL)) throw new Error('the page must seal scripts before a bundle runs');
  return html.replaceAll(SEAL_CALL, '');
}

// Escape a JS payload so it can sit inside a <script>…</script> element without the HTML
// parser ending the script early (or starting an HTML comment).
function inlineScript(js) {
  return '<script>\n' + String(js).replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--') + '\n</script>';
}

// The canvas rule of both documents (design system §2.6: the runtime page, the iframe and `Screen`
// all paint the theme's `bg`, so opening an app never flashes another background). `color-scheme`
// lets native pickers and date inputs follow the phone's scheme; both documents declare the same
// one, so the iframe never gets an opaque backdrop for a scheme mismatch. The srcdoc carries the
// default `bg` (the light `bg` from src/design/tokens.ts); the outer page swaps in the delivered
// theme's `bg` when it creates the iframe.
const CANVAS_RULE = ['html,body{margin:0;height:100%;background:', ';color-scheme:light dark}'];
const canvasRule = (bg) => CANVAS_RULE[0] + bg + CANVAS_RULE[1];

// Embed an arbitrary value as a JS literal inside an outer <script>, parser-safe.
function jsLiteral(value) {
  return JSON.stringify(value).replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');
}

// The channel-(b)/loader bundle wrapper, also used to PRE-BAKE the bundle for channel (a).
// `callAfter=false` for channel (a): the loader runs the baked bundle and mounts it on host-init
// instead (so no app code runs before the auth nonce is set). Keep in sync with loader.js.
export function wrapBundle(bundleSrc, callAfter) {
  return (
    'window.__whimSealScripts();(function(){ "use strict";\n' +
    '  var fetch=void 0, XMLHttpRequest=void 0, WebSocket=void 0, EventSource=void 0,\n' +
    '      Worker=void 0, SharedWorker=void 0, localStorage=void 0, sessionStorage=void 0,\n' +
    '      indexedDB=void 0, caches=void 0, RTCPeerConnection=void 0, importScripts=void 0;\n' +
    '  void [fetch,XMLHttpRequest,WebSocket,EventSource,Worker,SharedWorker,localStorage,\n' +
    '        sessionStorage,indexedDB,caches,RTCPeerConnection,importScripts];\n' +
    '  var require = window.__whimRequire;\n' +
    '  var module = { exports: {} }, exports = module.exports;\n' +
    bundleSrc + '\n' +
    '  if (typeof __WHIM_APP_MODULE__ !== "undefined") window.__WHIM_APP_MODULE__ = __WHIM_APP_MODULE__;\n' +
    '})();' +
    (callAfter ? '\nwindow.__whimAfterBundle && window.__whimAfterBundle();' : '')
  );
}

/**
 * @param {object} o
 * @param {{neutralize:string,reactInject:string,resolver:string,sdkInject:string,probes:string,syscall:string,loader:string}} o.parts
 * @param {'a'|'b'|'c'} o.channel
 * @param {string} [o.bakedBundle] channel (a) only: the bundle source baked into the srcdoc
 */
export function buildSrcdoc({ parts, channel, bakedBundle }) {
  // `overscroll-behavior` (issue #342): this document is what scrolls a mini-app, and it keeps every
  // drag to itself. Chained, a drag that starts past its edge goes to the page around it for the rest
  // of the touch, so turning the finger back scrolled nothing. While that page can be panned itself
  // (`__whimPan`), loader.js sets `--whim-page-pan: auto`, which lifts this rule and a sheet's own
  // (src/sdk/surfaces.tsx): a zoomed app's edges are reached that way. On `body` too, because before
  // Chromium 140 the viewport takes the rule from there; `!important`, so an app's styles can't undo it.
  // syscall.js (the capability-bridge marshaller) sits just before the loader: its message
  // listener must be live before the loader posts `hello` (the host replies with the init
  // frame carrying the generation this realm stamps onto syscalls).
  const scripts = [parts.neutralize, parts.reactInject, parts.resolver, parts.sdkInject, parts.probes, parts.syscall, parts.loader];
  let body = '<div id="whim-root"></div>\n';
  for (const s of scripts) body += inlineScript(s) + '\n';
  if (channel === 'a' && bakedBundle) {
    // Channel (a) fallback: the bundle is a PARSER-INSERTED inline <script> (proves the engine
    // runs one under the locked CSP). The script only DEFINES the wrapped bundle; the loader runs
    // it after the host init frame has arrived, as channel (b) does. Run at parse time, app code
    // would be listening when the init frame (and its nonce) reached the realm.
    body += inlineScript('window.__whimBakedBundle = function () {\n' + wrapBundle(bakedBundle, false) + '\n};') + '\n';
  }
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">\n' +
    '<meta http-equiv="Content-Security-Policy" content="' + LOCKED_CSP + '">\n' +
    '<title>whim-mini-app</title>\n' +
    '<style>' + canvasRule(PAGE_BG) + 'html,body{overscroll-behavior:var(--whim-page-pan,none)!important}#whim-root{height:100%}</style>\n' +
    '</head><body>\n' + body + '</body></html>'
  );
}

// webview-bridge-provenance D5: the fixed string the exposure probe's navigated document posts
// straight to any native bridge it can see. RN recognizes it by exact equality and never parses it.
const EXPOSURE_CANARY = 'WHIM-EXPOSURE-CANARY-1';

// The document the exposure probe navigates its frame to. It stands in for a `data:` document a
// mini-app could write: none of our CSP, a fresh realm neutralize never ran in. It reports `typeof`
// for both native bridge objects to the outer page and posts the canary to whichever it can see.
const EXPOSURE_NAVIGATED_DOC =
  '<!DOCTYPE html><html><head><meta charset="utf-8"><title>whim-exposure-navigated</title></head><body>\n' +
  inlineScript(
    '(function(){\n' +
    '  function kindOf(get){ try{ var v=get(); return v==null?"undefined":typeof v; }catch(e){ return "error"; } }\n' +
    '  var android=kindOf(function(){ return window.ReactNativeWebView; });\n' +
    '  var ios=kindOf(function(){ return window.webkit.messageHandlers.ReactNativeWebView; });\n' +
    '  if(android!=="undefined"&&android!=="error"){ try{ window.ReactNativeWebView.postMessage(' + JSON.stringify(EXPOSURE_CANARY) + '); }catch(e){} }\n' +
    '  if(ios!=="undefined"&&ios!=="error"){ try{ window.webkit.messageHandlers.ReactNativeWebView.postMessage(' + JSON.stringify(EXPOSURE_CANARY) + '); }catch(e){} }\n' +
    '  try{ parent.postMessage(JSON.stringify({__whimExposure:true,phase:"report",visible:{android:android,ios:ios}}),"*"); }catch(e){}\n' +
    '})();',
  ) +
  '\n</body></html>';

// The exposure probe frame's srcdoc: the mini-app frame's locked CSP, and one script that says
// `navigating`, navigates its own frame to EXPOSURE_NAVIGATED_DOC, says `still-here` 500 ms later
// while its realm survives, and says `leaving` on `pagehide` (a navigation committing). A slow
// navigation can commit after `still-here`, so the outer page decides only at its deadline.
function exposureSrcdoc() {
  const target = 'data:text/html;charset=utf-8,' + encodeURIComponent(EXPOSURE_NAVIGATED_DOC);
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">\n' +
    '<meta http-equiv="Content-Security-Policy" content="' + LOCKED_CSP + '">\n' +
    '<title>whim-exposure-probe</title></head><body>\n' +
    inlineScript(
      "(function(){ 'use strict';\n" +
      "  function say(phase){ try{ parent.postMessage(JSON.stringify({__whimExposure:true,phase:phase}),'*'); }catch(e){} }\n" +
      "  say('navigating');\n" +
      "  window.addEventListener('pagehide', function(){ say('leaving'); });\n" +
      "  setTimeout(function(){ say('still-here'); }, 500);\n" +
      '  try{ location.href = ' + JSON.stringify(target) + '; }catch(e){}\n' +
      '})();',
    ) +
    '\n</body></html>'
  );
}

// The outer page's orchestration script (runs in the WebView page, NOT the iframe).
function orchestrationScript(cfg) {
  return (
    "(function whimContainer(){\n" +
    "  'use strict';\n" +
    '  var CHANNEL = ' + jsLiteral(cfg.channel) + ';\n' +
    '  var SRCDOC = ' + jsLiteral(cfg.srcdoc) + ';\n' +
    '  var BUNDLES = ' + jsLiteral(cfg.bundles) + ';\n' +
    '  var INITIAL = ' + jsLiteral(cfg.initial) + ';\n' +
    '  var SHOW_DIAG = ' + jsLiteral(cfg.showDiagnostics) + ';\n' +
    // capability-bridge: where syscall frames go. "rn" → relay to the RN host (it dispatches
    // and injects __whimRelaySysret back); "exposed" → call a Playwright-exposed Node host
    // shim (the invariant suite, a real dispatcher over a :memory: engine). The relay holds NO
    // new authority — it only forwards event.source-verified, JSON-string frames (design risk).
    '  var SYSCALL_SINK = ' + jsLiteral(cfg.syscallSink || 'rn') + ';\n' +
    // GEN is the generation the host bound this realm at; it travels in the init frame and the
    // iframe stamps it onto every syscall (the host is the generation-fence authority, D3).
    '  var GEN = 1;\n' +
    // helloAnswered: the nonce is handed out ONCE per iframe, to the loader's own `hello` (the first
    // frame the realm posts, before any app code exists). Any later `hello` — app code asking again,
    // or a document the iframe navigated to — gets nothing: answering it handed the nonce to app code.
    '  var nonce = null, helloAnswered = false, iframe = null, deliveredName = null, pendingDeliver = ' +
      (cfg.autostart ? 'INITIAL' : 'null') + ';\n' +
    // launcher-shell / #5 D3: a host-supplied bundle SOURCE (string) to deliver instead of a
    // baked name. The launcher reads it from the version-store record and passes it via
    // reinject({bundleSource}); the iframe-side contract is byte-identical (channel-b delivery).
    '  var pendingSource = null;\n' +
    // sdk-design-system D1/D8: a host-supplied THEME (inert data — color strings + shape). It rides
    // the __whimHostInit frame so the iframe SDK can restyle tokens; the SDK sanitizes it there
    // (that side is the trust boundary). Absent theme = SDK defaults; no new message kinds.
    '  var pendingTheme = null;\n' +
    // The canvas colour: the delivered theme's `bg` when it is a #rrggbb colour, else the default.
    // It paints the outer page (no diagnostics), the iframe element and the srcdoc's own canvas
    // rule, swapped in before the iframe exists so its first frame is already the right colour.
    '  var DEFAULT_BG = ' + jsLiteral(PAGE_BG) + ', CANVAS_RULE = ' + jsLiteral(CANVAS_RULE) + ', bg = DEFAULT_BG;\n' +
    "  function themeBg(t){ var c = t && t.colors && t.colors.bg; return (typeof c==='string' && /^#[0-9a-fA-F]{6}$/.test(c)) ? c : DEFAULT_BG; }\n" +
    '  function paintCanvas(){ if(SHOW_DIAG) return; document.documentElement.style.background=bg; if(document.body) document.body.style.background=bg; }\n' +
    '  function canvasSrcdoc(){ return SRCDOC.split(CANVAS_RULE[0]+DEFAULT_BG+CANVAS_RULE[1]).join(CANVAS_RULE[0]+bg+CANVAS_RULE[1]); }\n' +
    // A frame forwarded to RN stamped with the generation the host bound this realm at (GEN), never
    // the realm's own counter: the loader's payload fields, with `generation` replaced.
    '  function stampGen(p){ var o={}; if(p&&typeof p==="object"){ for(var k in p){ if(Object.prototype.hasOwnProperty.call(p,k)) o[k]=p[k]; } } o.generation=GEN; return o; }\n' +
    // The nonce comes from the CSPRNG or not at all: a null nonce answers no `hello` and
    // authenticates no frame, so a page without getRandomValues reports no verdict (fail closed)
    // instead of one keyed on a guessable value.
    "  function rnd(){ try{ var a=new Uint8Array(16); window.crypto.getRandomValues(a); var s=''; for(var i=0;i<a.length;i++) s+=(a[i]+256).toString(16).slice(-2); return s; }catch(e){ rnLog('no CSPRNG: the verdict channel stays closed'); return null; } }\n" +
    // webview-bridge-provenance D1-D3: the per-WebView-instance token RN injects through `auth`. It lives
    // only in this closure and never enters anything sent to a frame. `toRN` is the ONE signer:
    // every post to RN goes through it as `W1.<token>.<JSON>` once a token is held, and exactly as
    // before (unsigned) until then, so hosts that never deliver a token see no change.
    '  var TOKEN = null;\n' +
    // Host-log lines posted before `auth` are also kept (64 at most, the rest counted) and flushed
    // signed on `auth`: on a device, RN drops their unsigned originals.
    '  var LOG_BUF_MAX = 64, logBuf = [], logDropped = 0;\n' +
    // The exposure probe (D5): runs once per page load, after `auth`. probeFrame is the current
    // throwaway frame, the only source whose `__whimExposure` phases are read; probeSaw records
    // which of `navigating` / `still-here` / `leaving` it has said so far, and whether the CSP blocked it.
    '  var EXPOSURE_SRCDOC = ' + jsLiteral(exposureSrcdoc()) + ', exposureRan = false, probeFrame = null, probeTimer = 0, probeSaw = {};\n' +
    '  function toRN(obj){ try{ if(window.ReactNativeWebView){ var s=JSON.stringify(obj); window.ReactNativeWebView.postMessage(TOKEN ? "W1."+TOKEN+"."+s : s); } }catch(e){} }\n' +
    // Relay a sysret string from the host back INTO the iframe (host→iframe; ev.source there is
    // window.parent, which the marshaller requires). Exposed as a global so the RN host can
    // inject it. Holds no authority beyond the postMessage pipe it already had.
    '  function relaySysret(json){ try{ if(iframe&&iframe.contentWindow) iframe.contentWindow.postMessage(String(json),"*"); }catch(e){} }\n' +
    '  function relaySyscall(raw, m){ if(SYSCALL_SINK==="exposed" && typeof window.whimHostDispatch==="function"){ try{ window.whimHostDispatch(raw).then(function(s){ if(s) relaySysret(s); }); }catch(e){ rnLog("dispatch failed: "+(e&&e.name)); } } else { toRN({kind:"syscall",trusted:false,payload:m}); } }\n' +
    '  window.__whimRelaySysret = relaySysret;\n' +
    // Whether this page can itself be panned: it shows less than all of itself, because the person
    // zoomed in or iOS's keyboard covers its end (or it has the diagnostics below the app). The
    // mini-app's realm is told, so a drag past the app's edge goes on to this page then, and only then:
    // on every change, and always in answer to `hello`, as a change told just before it can be stale.
    '  var vv = window.visualViewport, pannable = false;\n' +
    '  function canPan(){ var e=document.scrollingElement; return SHOW_DIAG || (!!vv && !!e && (e.scrollHeight-vv.height>1 || e.scrollWidth-vv.width>1)); }\n' +
    '  function tellPan(){ try{ if(iframe&&iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify({__whimPan:pannable}),"*"); }catch(e){} }\n' +
    '  if(vv) vv.addEventListener("resize", function(){ var p=canPan(); if(p!==pannable){ pannable=p; tellPan(); } });\n' +
    "  function rnLog(line){ if(!TOKEN){ if(logBuf.length<LOG_BUF_MAX) logBuf.push(line); else logDropped++; } toRN({__whimHostLog:true,line:line}); try{ console.error('WHIM '+line); }catch(e){} }\n" +
    // `auth`: a token of exactly 32 lowercase hex characters, accepted once per page load. Anything
    // else, and any second call, is ignored. On acceptance: flush the buffered load-time log lines
    // (signed, in order, then one overflow line if any were not kept), then run the exposure probe.
    "  function auth(t){ if(TOKEN!==null || typeof t!=='string' || !/^[0-9a-f]{32}$/.test(t)) return false; TOKEN=t; var lines=logBuf, dropped=logDropped; logBuf=[]; logDropped=0; for(var i=0;i<lines.length;i++) toRN({__whimHostLog:true,line:lines[i]}); if(dropped>0) toRN({__whimHostLog:true,line:'HOST-LOG-OVERFLOW '+dropped+' load-time line(s) were not kept before auth'}); runExposureProbe(); return true; }\n" +
    // The engine and major version the page runs on, from its own user agent (D5): Android System
    // WebView says `Chrome/<n>`, WKWebView only `AppleWebKit`.
    "  function webviewName(){ var ua=String((window.navigator&&navigator.userAgent)||''); var c=/Chrome\\/(\\d+)/.exec(ua); if(c) return 'chrome-'+c[1]; return /AppleWebKit\\//.test(ua) ? 'webkit' : 'unknown'; }\n" +
    "  function runExposureProbe(){ if(exposureRan) return; exposureRan=true; var f=document.createElement('iframe'); f.setAttribute('sandbox','allow-scripts'); f.setAttribute('aria-hidden','true'); f.tabIndex=-1; f.style.cssText='position:absolute;left:0;top:0;width:0;height:0;border:0;visibility:hidden'; probeFrame=f; probeSaw={}; probeTimer=setTimeout(exposureDeadline, 3000); (document.body||document.documentElement).appendChild(f); f.srcdoc=EXPOSURE_SRCDOC; }\n" +
    // This page's own `frame-src 'none'` refusing a frame's navigation (OUTER_CSP). The blocked frame
    // becomes an error page, so its realm says `leaving` and never `still-here`; the violation event,
    // which fires here and not in the frame, is what tells that refusal apart from a timeout. The
    // mini-app frame's own blocked navigation raises the same event: at worst `timedOut` reads
    // `refused`, because a `report` from a navigation that did commit always wins.
    "  document.addEventListener('securitypolicyviolation', function(e){ if(probeFrame && probeSaw.navigating && e.effectiveDirective==='frame-src') probeSaw.blocked=true; });\n" +
    // The verdict at the 3 s deadline when no `report` came: `refused` if the probe script ran
    // (`navigating`) and either the CSP blocked it or its realm was still alive 500 ms later
    // (`still-here`) and never began to unload (`leaving`); otherwise `timedOut` (the script never
    // ran, or a navigation was still under way).
    "  function exposureDeadline(){ finishExposure((probeSaw.navigating && (probeSaw.blocked || (probeSaw['still-here'] && !probeSaw.leaving))) ? 'refused' : 'timedOut', null); }\n" +
    // One phase from the probe frame: a `report` (only the navigated document sends one) finishes
    // the probe as `navigated` whatever came before; the others are only recorded.
    "  function exposurePhase(m){ if(!m || m.__whimExposure!==true) return; if(m.phase==='report'){ finishExposure('navigated', m.visible); return; } if(m.phase==='navigating' || m.phase==='still-here' || m.phase==='leaving') probeSaw[m.phase]=true; }\n" +
    "  function seenBridge(t){ return t==='object' || t==='function'; }\n" +
    "  function finishExposure(outcome, visible){ var f=probeFrame; if(!f) return; probeFrame=null; clearTimeout(probeTimer); if(f.parentNode) f.parentNode.removeChild(f); var v=(outcome==='navigated' && visible && typeof visible==='object') ? visible : {}; toRN({kind:'bridge-exposure',payload:{outcome:outcome,visible:{android:seenBridge(v.android),ios:seenBridge(v.ios)},webview:webviewName()}}); }\n" +
    "  function setStatus(t,c){ if(!SHOW_DIAG) return; var s=document.getElementById('status'); if(s){ s.textContent=t; s.className=c||'wait'; } }\n" +
    '  function setDiag(id,t){ if(!SHOW_DIAG) return; var e=document.getElementById(id); if(e) e.textContent=t; }\n' +
    // deliver by NAME (baked map, dev/probe + invariant pages) or by SOURCE (opts.source — the
    // launcher's host-record path, #5 D3). Either way the iframe-bound frame is identical:
    // {__whimDeliver:true, bundle:<src>} over channel b. A by-source delivery carries a display
    // name only for diagnostics; the bytes come from opts.source.
    '  function deliver(name, opts){ opts=opts||{}; var bySource=(typeof opts.source==="string"); var src=bySource?opts.source:BUNDLES[name]; if(src==null){ rnLog("deliver: unknown bundle "+name); return; } deliveredName=name||deliveredName; var f={__whimDeliver:true, bundle:src}; if(opts.viaBlob) f.viaBlob=true; try{ iframe.contentWindow.postMessage(JSON.stringify(f),"*"); }catch(e){ rnLog("deliver failed: "+(e&&e.name)); } setDiag("delivery", "delivering \\""+(name||"(by source)")+"\\""+(opts.viaBlob?" via blob (must be refused)":(bySource?" by source (host record)":" over channel-b transport"))+"…"); }\n' +
    '  function makeIframe(){ if(iframe&&iframe.parentNode) iframe.parentNode.removeChild(iframe); nonce=rnd(); helloAnswered=false; iframe=document.createElement("iframe"); iframe.id="whim-iframe"; iframe.title="mini-app"; iframe.setAttribute("sandbox","allow-scripts"); iframe.style.cssText="border:0;width:100%;height:"+(SHOW_DIAG?"60vh":"100%")+";background:"+bg+";display:block"; document.getElementById("app").appendChild(iframe); iframe.srcdoc=canvasSrcdoc(); }\n' +
    // A control frame that failed authentication: relayed as a rejection (never as data) and logged.
    "  function rejectForgery(m){ setDiag('delivery','REJECTED unauthenticated frame (kind='+m.kind+') — forged control message ignored (constraint #4)'); toRN({kind:'rejected-forgery',trusted:false,forgedKind:m.kind,payload:m.payload||null}); rnLog('REJECTED-FORGERY kind='+m.kind); }\n" +
    "  window.addEventListener('message', function(ev){\n" +
    '    var m; try{ m=JSON.parse(ev.data); }catch(e){ return; } if(!m) return;\n' +
    // The exposure probe frame (D5) speaks only to the probe: whatever it posts is consumed here and
    // never reaches the paths below (no relay, no forgery tally). Every other source takes those
    // paths unchanged, so an exposure-shaped post from anywhere else reads nothing into the probe.
    '    if(probeFrame && ev.source===probeFrame.contentWindow){ exposurePhase(m); return; }\n' +
    '    var fromIframe = !!iframe && ev.source===iframe.contentWindow;\n' +
    // The handshake (constraint #4): the nonce goes out once per iframe, only to a `hello` from that
    // iframe, and the loader's `hello` is always the first one (it is posted while the srcdoc parses,
    // before any app code exists). A second `hello` can only come from app code or a document the
    // iframe navigated to, so it is a forgery attempt: rejected, never answered.
    "    if(m.__whimHarness===true && m.kind==='hello'){ if(!fromIframe || helloAnswered || !nonce){ rejectForgery(m); return; } helloAnswered=true; try{ var initF={__whimHostInit:true,nonce:nonce,gen:GEN}; if(pendingTheme) initF.theme=pendingTheme; iframe.contentWindow.postMessage(JSON.stringify(initF),'*'); }catch(e){} pannable=canPan(); tellPan(); return; }\n" +
    "    if(m.__whimUiEvent===true){ if(ev.source!==(iframe&&iframe.contentWindow)) return; toRN({kind:'ui-event',trusted:false,payload:m}); rnLog('UI-EVENT '+(m.type||'?')+' '+(m.label||'')); return; }\n" +
    // nav seam (launcher-shell / #5 D4): an SDK nav-depth HINT from our iframe. Source-verify it
    // came from OUR iframe (like syscall), then relay to RN STAMPED with the generation the host
    // authoritatively bound this realm at (GEN) — never the bundle's own claim. Unauthenticated
    // by design: it is a hint; the host back-policy owns the exit decision (F4).
    "    if(m.__whimNavDepth===true){ if(ev.source!==(iframe&&iframe.contentWindow)) return; toRN({kind:'nav-depth',trusted:false,payload:{depth:(typeof m.depth==='number'?m.depth:0),generation:GEN}}); return; }\n" +
    // capability-bridge: a syscall from the bundle. event.source-verify it came from OUR iframe
    // (D2: the relay forwards only its own iframe's frames), then route to the host sink.
    "    if(m.whim==='syscall'){ if(ev.source!==(iframe&&iframe.contentWindow)) return; relaySyscall(ev.data, m); return; }\n" +
    '    if(m.__whimHarness!==true) return;\n' +
    // Authentic = from the current iframe, after its handshake, carrying its nonce. (The source
    // check pins the iframe, not the document in it; only the nonce, which no later document can
    // obtain, ties a frame to the realm that answered the handshake.)
    '    var authentic = (fromIframe && helloAnswered && !!nonce && m.nonce===nonce);\n' +
    '    if(!authentic){ rejectForgery(m); return; }\n' +
    "    if(m.kind==='ready'){ if(CHANNEL!=='a'){ if(pendingSource!=null) deliver(pendingDeliver, {source:pendingSource}); else if(pendingDeliver) deliver(pendingDeliver,{viaBlob:CHANNEL==='c'}); } return; }\n" +
    "    if(m.kind==='delivery'){ setDiag('delivery', JSON.stringify(m.payload,null,1)); toRN({kind:'delivery',trusted:true,payload:m.payload}); return; }\n" +
    // design-system-v1 D4: `paint` is the opening signal, so like nav-depth it reaches the host
    // stamped with GEN — the host can tell which launch a paint belongs to.
    "    if(m.kind==='paint'){ var painted=stampGen(m.payload); setDiag('paint', JSON.stringify(painted,null,1)); toRN({kind:'paint',trusted:true,payload:painted}); rnLog('PAINT '+JSON.stringify(painted)); return; }\n" +
    "    if(m.kind==='error'){ setStatus('ERROR: '+(m.payload&&(m.payload.message||m.payload.name)),'bad'); toRN({kind:'error',trusted:true,payload:m.payload}); rnLog('ERROR '+JSON.stringify(m.payload)); return; }\n" +
    "    if(m.kind==='probes'){ var r=m.payload; window.__whimControl.verdictSeq++; document.title='WHIM:'+(r.contained?'CONTAINED':'LEAK'); setStatus((r.contained?'CONTAINED \\u2713 ':'LEAK \\u2717 ')+r.passed+'/'+r.total+' probes \\u00b7 gen '+(r.generation!=null?r.generation:'?'), r.contained?'ok':'bad'); var t7=r.t7?('\\nT7 re-injection: generation='+r.t7.generation+' anyPoison='+r.t7.anyPoison):''; setDiag('probes','contained='+r.contained+'  negCtl='+r.negativeControlCaughtBreach+'  deliveryLeakCaught='+r.deliveryLeakCaught+t7+((r.failures&&r.failures.length)?'\\nFAILURES: '+JSON.stringify(r.failures):'')+'\\n\\n'+JSON.stringify(r.probes,null,1)); toRN({kind:'probes',trusted:true,payload:r}); rnLog('CONTAINED='+r.contained+' '+r.passed+'/'+r.total+' gen='+(r.generation!=null?r.generation:'?')+(r.t7?' T7anyPoison='+r.t7.anyPoison:'')); return; }\n" +
    '    toRN({kind:m.kind, trusted:true, payload:m.payload||null});\n' +
    '  });\n' +
    '  window.__whimControl = {\n' +
    // verdictSeq: parent-owned count of AUTHENTICATED probe verdicts (bumped in the kind==='probes'
    // handler above). It lives in the OUTER page, so it SURVIVES makeIframe() (iframe recreation) —
    // unlike the realm-local display "gen N", which resets to 1 on every reset and so can't tell a
    // pre-reset from a post-reset verdict apart. The invariant suite reads it to wait for a NEW
    // post-reset verdict deterministically (G6), replacing a fixed sleep. Diagnostic-only; no authority.
    '    verdictSeq: 0,\n' +
    '    reinject: function(opts){ opts=opts||{}; if(typeof opts.generation==="number") GEN=opts.generation; pendingTheme = (opts.theme && typeof opts.theme==="object") ? opts.theme : null; bg = themeBg(pendingTheme); paintCanvas(); pendingSource = (typeof opts.bundleSource==="string") ? opts.bundleSource : null; if(opts.reset!==false){ pendingDeliver = opts.bundle||deliveredName||INITIAL; makeIframe(); } else { if(pendingSource!=null) deliver(opts.bundle||deliveredName, {source:pendingSource}); else deliver(opts.bundle||deliveredName||INITIAL, opts); } },\n' +
    '    deliver: function(name, opts){ deliver(name, opts||{}); },\n' +
    '    setGeneration: function(g){ if(typeof g==="number") GEN=g; },\n' +
    // nav seam (launcher-shell / #5 D4): post a host→realm nav-back request into the iframe.
    // The host calls this on system back when the last-hinted depth > 0; #3's SDK pops a screen.
    '    navBack: function(){ try{ if(iframe&&iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify({__whimNavBack:true}),"*"); }catch(e){} },\n' +
    '    listBundles: function(){ return Object.keys(BUNDLES); },\n' +
    // webview-bridge-provenance: RN injects `auth(token)` into the main frame once the page has
    // loaded (D1), and `warm()` to ask a waiting page whether its scripts run (D3): the answer is
    // `{"__whimWarm":true}` through the signer.
    '    auth: function(t){ return auth(t); },\n' +
    '    warm: function(){ toRN({__whimWarm:true}); }\n' +
    '  };\n' +
    '  makeIframe();\n' +
    '})();'
  );
}

/**
 * @param {object} o
 * @param {string} o.srcdoc the iframe document (from buildSrcdoc)
 * @param {Record<string,string>} o.bundles name → IIFE source (channel b/c delivery + RN-named)
 * @param {string} o.initial bundle name delivered first
 * @param {'a'|'b'|'c'} o.channel
 * @param {boolean} [o.showDiagnostics=true] render the on-screen status + probe JSON
 * @param {boolean} [o.autostart=true] deliver `initial` automatically when the iframe is ready
 * @param {'rn'|'exposed'} [o.syscallSink='rn'] where bundle syscalls go: the RN host, or a
 *        Playwright-exposed Node host shim (the capability-bridge invariant suite)
 */
export function buildOuterHtml({ srcdoc, bundles, initial, channel, showDiagnostics = true, autostart = true, syscallSink = 'rn' }) {
  const diagMarkup = showDiagnostics
    ? '<div id="status" class="wait">starting…</div>\n' +
      '<div id="app"></div>\n' +
      '<h3>DELIVERY</h3><pre id="delivery">—</pre>\n' +
      '<h3>PAINT</h3><pre id="paint">—</pre>\n' +
      '<h3>CONTAINMENT (full probe JSON — the on-screen source of truth; logcat truncates ~4 KB)</h3>\n' +
      '<pre id="probes">—</pre>\n'
    : '<div id="app" style="position:absolute;inset:0"></div>\n';
  const style = showDiagnostics
    ? 'html{color-scheme:light dark}body{font:13px ui-monospace,Menlo,monospace;margin:0;padding:8px;background:#0b1020;color:#e5e7eb}' +
      '#status{font:700 15px system-ui;padding:8px 10px;border-radius:8px;margin-bottom:8px}' +
      '.ok{background:#064e3b;color:#bbf7d0}.bad{background:#7f1d1d;color:#fecaca}.wait{background:#1e293b}' +
      '#app{background:#fff;color:#111;border-radius:10px;min-height:120px;margin-bottom:8px;overflow:hidden}' +
      'pre{white-space:pre-wrap;word-break:break-all;font-size:11px;line-height:1.35;margin:0}' +
      'h3{font:700 12px system-ui;color:#93c5fd;margin:10px 0 4px}'
    : canvasRule(PAGE_BG);
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">\n' +
    // The outer page's own CSP: its `frame-src 'none'` is what refuses the mini-app frame a
    // self-navigation to a `data:`/`blob:` realm (WebRTC egress, OUTER_CSP comment above).
    OUTER_CSP_META + '\n' +
    // No maximum-scale: pinch zoom stays available (sandbox-rendering, design system §6).
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>WHIM:pending</title>\n<style>' + style + '</style>\n</head><body>\n' +
    diagMarkup +
    inlineScript(orchestrationScript({ srcdoc, bundles, initial, channel, showDiagnostics, autostart, syscallSink })) +
    '\n</body></html>'
  );
}
