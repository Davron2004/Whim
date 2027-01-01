// ─────────────────────────────────────────────────────────────────────────────
// useMiniAppHost — the reusable mini-app realm loop (launcher-shell / #5 D6).
// ─────────────────────────────────────────────────────────────────────────────
// The realm loop that used to live inline in WebViewHost, extracted so BOTH the product
// MiniAppView (launch by host record + bundle source) and the DevProbeScreen (launch baked
// fixtures by name) drive the identical machinery. NOTHING about realm/dispatcher binding
// changes — the cap-intruder lesson (ALWAYS bind a realm + dispatcher, even for a zero-capability
// app) is preserved by construction because the loop moved verbatim (D6).
//
// It also owns the HOST half of the back-navigation seam (#5 D4): it tracks relayed nav-depth
// HINTS (never authority), forwards a nav-back request on a `forward` verdict, arms the
// unhandled-press window, and exits to the launcher on an `exit` verdict — all through the pure
// back-policy. The guaranteed-exit invariant lives here and in the floating affordance.
import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler } from 'react-native';
import type { WebView } from '../webview';
import { RUNTIME_HTML } from '../../runtime/generated/runtime-html';
import {
  createDefaultRegistry,
  Dispatcher,
  launchApp,
  tearDownRealm,
  type AppRecord,
  type RealmRecord,
} from '../bridge';
import { createStorageEngine } from '../storage-engine';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { BackPolicy, UNHANDLED_PRESS_WINDOW_MS } from './back-policy';
import { createStartupDeadline, type StartupDeadline } from './boot-state';
import type { AppCrash } from './crash-report';
import { deliverBySourceJs } from './deliver';
import { createCueBackend } from '../cue-backend';
import { tearDownLiveRealm } from './teardown';
import type { RuntimeChannel } from './runtime-message-auth';

// The append-only capability table (storage + diag + cues), built once for the host (#41 D5). The
// cue backend (the WhimHaptics and WhimTone native modules) is injected here — the only
// place RN cue APIs meet the bridge; the rows themselves stay RN-free (effects-and-cues D5).
const REGISTRY = createDefaultRegistry({ cueBackend: createCueBackend() });

// The last realm generation bound, for the whole process rather than per host: each launch mounts
// a host of its own, and a generation that restarted with it would let a frame from an earlier
// launch's realm (a paint, a syscall) carry the very stamp the next launch is fenced on.
let lastGeneration = 1;

// The `error` frame's `where` values a bundle can never recover a paint from (loader.js: no
// AppSpec export, a mount throw, the delivery wrapper itself throwing before any script even
// runs, or a render error no boundary in the app caught, which unmounts the app before or after
// its first paint) -- distinct from post-paint diagnostics (e.g. `where: 'probes'`), which stay
// diagnostic-only and never escalate into the product's full-screen recovery surface.
function isFatalErrorWhere(where: unknown): where is 'bundle' | 'mount' | 'deliver' | 'render' {
  return where === 'bundle' || where === 'mount' || where === 'deliver' || where === 'render';
}

/** Uncaught errors the loader reports from inside the running realm (a handler or timer throw,
 *  an unhandled rejection). Not fatal -- the app keeps its WebView -- but each one is a failure. */
function isRealmErrorWhere(where: unknown): boolean {
  return where === 'runtime' || where === 'rejection';
}

/** The error's class name from a loader `error` frame. Frames never carry message or stack; a
 *  frame without a name (loader.js's missing-AppSpec case) is a plain `Error`. */
function frameErrorClass(payload: any): string {
  return typeof payload?.name === 'string' && payload.name ? payload.name : 'Error';
}

/** An accepted delivery restarts a deadline still running, so a normally delayed loader still receives
 *  the established full six-second paint allowance. A refused delivery has its fatal `error` frame. */
function handleDeliveryFrame(payload: any, startupDeadline: StartupDeadline): void {
  if (payload?.accepted === true) startupDeadline.extend();
}

/** A `paint` frame ends the container's boot state (`boot-state.ts`) and disarms the watchdog --
 *  but only when it is nonce-authenticated, the same trust check `probes` applies, AND stamped with
 *  the live realm's bind generation (`paintAccepted`): a previous launch's late paint opens nothing.
 *  `generation` on HostState is owned by the `probes` branch alone. */
function handlePaintFrame(
  frame: any,
  boundGeneration: number | null,
  startupDeadline: StartupDeadline,
  setS: (fn: (p: HostState) => HostState) => void,
  expiredAway: { current: boolean },
): void {
  if (!startupDeadline.acceptPaint(frame, boundGeneration)) return;
  // A paint after a deadline that ended while the app was leaving still opens it.
  expiredAway.current = false;
  const paintedAt = Date.now();
  setS((p) => ({ ...p, paintMs: frame.payload?.mountToFirstPaintMs ?? null, paintedAt }));
}

/** An `error` frame only escalates to the recoverable-error surface for fatal `where`s -- a
 *  non-fatal diagnostic (e.g. a post-paint probes failure) never triggers a full-screen takeover
 *  on an otherwise-healthy running app. Fatal frames and uncaught realm errors (`runtime`,
 *  `rejection`) each emit an `error` record; `appId` stays on the device (the allowlist drops it). */
function handleErrorFrame(
  frame: any,
  appId: string | null,
  fail: FailLaunch,
): void {
  // Only the outer page's nonce-authenticated forward counts (F4): an unauthenticated frame is
  // neither a failure screen nor an error record.
  if (frame.trusted !== true) return;
  const payload = frame.payload;
  if (isRealmErrorWhere(payload?.where)) {
    log.error(CHANNELS.page, 'mini-app error', { where: payload.where, errorClass: frameErrorClass(payload), appId });
    return;
  }
  if (!isFatalErrorWhere(payload?.where)) {
    // Record-don't-swallow (the same convention this file uses elsewhere): a non-fatal frame
    // never escalates to the product surface, but it must not vanish either -- DevProbeScreen's
    // own diagnostic display reads state.lastError, so a purely-dropped frame here would silently
    // stop showing up anywhere.
    log.debug(CHANNELS.page, 'non-fatal error frame from the realm', { where: payload?.where, detail: payload?.message ?? payload?.name });
    return;
  }
  const errorClass = frameErrorClass(payload);
  log.error(CHANNELS.page, 'mini-app failed', { where: payload.where, errorClass, appId });
  fail({ lastError: payload?.message || payload?.name || 'error', crash: { where: payload.where, errorClass } });
}

/** Whether each native bridge object was in the mini-app frame when its runtime started, and was
 *  removed (the verdict's `bridge` side field, `null` when the loader had no valid record). */
export interface BridgeRecord {
  android: { present: boolean; removed: boolean };
  ios: { present: boolean; removed: boolean };
}

/** The verdict's `bridge` field as the loader copies it, or `null` for anything else. */
function bridgeRecordOf(v: any): BridgeRecord | null {
  const side = (o: any) => (o && typeof o === 'object' ? { present: o.present === true, removed: o.removed === true } : null);
  const android = side(v?.android);
  const ios = side(v?.ios);
  return android && ios ? { android, ios } : null;
}

export interface HostState {
  contained: boolean | null;
  probesFrac: string;
  /** Mount→first-paint for the CURRENTLY bound realm, or null when this realm has not painted yet
   *  (`bind()` resets it). Non-null is the "has painted" signal `boot-state.ts` derives from — the
   *  container's boot state needs no bridge message of its own. */
  paintMs: number | null;
  /** When (`Date.now()`) the host accepted that paint; null with `paintMs`. The far end of the
   *  tap-to-first-paint record. */
  paintedAt: number | null;
  generation: number | null;
  lastTap: string | null;
  rejectedForgeries: number;
  t7AnyPoison: boolean | null;
  /** The latest verdict's `bridge` side field (not counted in `contained`). */
  bridge: BridgeRecord | null;
  lastError: string | null;
  /** The bound launch's failure after its delivery, set with `lastError` (not for a launch refused
   *  before it): what the crash screen's "Ask Whim to fix it" attaches. */
  crash: AppCrash | null;
  /** True exactly when the most recent bind() attempt was refused pre-delivery by launchApp
   *  (a structured launch failure, #41 D7) -- distinct from a later deliver/bundle error, so the
   *  product surface can show honest copy for this one case without misreading other errors. */
  launchFailed: boolean;
  currentApp: string;
  syscalls: number;
  lastSyscall: string | null;
  navDepth: number;
}

const INITIAL: HostState = {
  contained: null, probesFrac: '—', paintMs: null, paintedAt: null, generation: null,
  lastTap: null, rejectedForgeries: 0, t7AnyPoison: null, bridge: null, lastError: null, crash: null, launchFailed: false,
  currentApp: '—', syscalls: 0, lastSyscall: null, navDepth: 0,
};

/** Ends the launch on a failure, with what its surface shows. */
type FailLaunch = (failure: Partial<HostState> & Pick<HostState, 'lastError'>) => void;

/** The live bridge realm the host is serving (one at a time — one WebView == one realm). */
interface LiveRealm {
  app: string;
  realm: RealmRecord;
  dispatcher: Dispatcher;
}

export interface UseMiniAppHostOptions {
  /** Called when the guaranteed-exit policy (or the floating affordance) decides to leave. */
  onExit?: () => void;
  /** True while a host-layer sheet (the report sheet) covers this realm — a back press then
   *  resolves to `close-overlay` instead of forwarding into the realm or counting toward the
   *  guaranteed-exit policy (mini-app-back-navigation delta, design D14). */
  overlayOpen?: boolean;
  /** Called when a back press resolves to `close-overlay` — the caller closes its own sheet. */
  onCloseOverlay?: () => void;
  /** The WebView this host controls, when the caller renders it elsewhere (`MiniAppView`'s pool);
   *  it must keep its identity across renders. Absent: the host's own ref, for the caller to attach. */
  webRef?: React.RefObject<WebView | null>;
  /** The provenance channel (`runtime-message-auth`) of the WebView this host controls, looked up
   *  when used: every frame is verified against it, and nothing is delivered before its token. */
  channel: { readonly current: RuntimeChannel | null };
  /** The person is leaving the app, which still runs while it goes back into its tile (M3) and may be
   *  turned back out. A startup deadline that ends meanwhile fails the launch only if it does come
   *  back out, at once: the realm's boot clock never stopped. */
  leaving?: boolean;
}

export interface MiniAppHost {
  runtimeHtml: string;
  webRef: React.RefObject<WebView | null>;
  state: HostState;
  /** Every message from the WebView, as the bridge carries it: verified against the WebView's
   *  token before anything reads it. */
  onMessage: (data: string) => void;
  /** The WebView's `onLoadEnd`, for a caller that renders it with the host: the WebView's token,
   *  handed to its page at every load end (its load starts are never an input). */
  onLoadEnd: () => void;
  /** The launch of `engineAppId` has its WebView, whose page still loads: the startup deadline runs from
   *  now, and again from the delivery, so a page that neither loads nor fails ends the wait too. */
  awaitPage: (engineAppId: string) => void;
  /** Launch a host record by bundle SOURCE (#5 D3) — the product path, and (review fix F3) the
   *  dev probe's fixture buttons too, both reading the same real bundle text rather than a
   *  page-side deliver-by-name lookup. */
  deliverBySource: (record: AppRecord, source: string, engineAppId?: string, theme?: object) => void;
  /** The host→realm control surface (injectJavaScript into the OUTER page only). */
  control: (js: string) => void;
  /** Tap the floating affordance / explicit leave (bypasses the realm entirely). */
  exit: () => void;
  /** The WebView the realm lives in is gone (its page failed to load, or its web content process
   *  died): the launch fails now, to the crash screen, whose Reload is a new launch in a fresh WebView. */
  webViewGone: () => void;
}

export function useMiniAppHost(opts: UseMiniAppHostOptions): MiniAppHost {
  const ownWebRef = useRef<WebView | null>(null);
  const webRef = opts.webRef ?? ownWebRef;
  const channel = opts.channel;
  const [s, setS] = useState<HostState>(INITIAL);
  // Refs (not state) so onMessage / the back handler always see the current values w/o re-binding.
  const live = useRef<LiveRealm | null>(null);
  const policy = useRef(new BackPolicy());
  const popTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The runtime engine appId for the live realm (the launcher id, #5 D8 — a fork's own data).
  const engineId = useRef<string | null>(null);
  const leaving = opts.leaving ?? false;
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;
  // The deadline ended while the app was leaving: it fails when the app is turned back out.
  const expiredAway = useRef(false);
  // The cancel of a launch asked for before the WebView's page loaded, waiting for the page's token
  // (`deliverBySource`); at most one, the latest.
  const waitingLaunch = useRef<(() => void) | null>(null);
  const [dropWaitingLaunch] = useState(() => () => {
    waitingLaunch.current?.();
    waitingLaunch.current = null;
  });
  // Nothing of the launch is waited for any more. Every way one ends comes through here (`fail`, its
  // WebView gone, a newer bind, the unmount), so none leaves the deadline to fail it a second time.
  const [stopWaiting] = useState(() => () => {
    dropWaitingLaunch();
    startupDeadline.current.cancel();
    expiredAway.current = false;
  });
  const [fail] = useState((): FailLaunch => (failure) => {
    stopWaiting();
    setS((p) => ({ ...p, ...failure }));
  });
  const [neverVisible] = useState(() => () => {
    log.error(CHANNELS.page, 'mini-app failed', { where: 'paint-timeout', errorClass: 'StartupDeadline', appId: engineId.current });
    fail({ lastError: 'app never became visible', crash: { where: 'paint-timeout', errorClass: 'StartupDeadline' } });
  });
  const startupDeadline = useRef(createStartupDeadline(() => {
    // A launch still waiting for its page never became visible either: it is over, not sent later.
    dropWaitingLaunch();
    if (leavingRef.current) expiredAway.current = true;
    else neverVisible();
  }));
  useEffect(() => {
    if (!leaving && expiredAway.current) neverVisible();
  }, [leaving, neverVisible]);
  const onExitRef = useRef<(() => void) | undefined>(opts.onExit);
  onExitRef.current = opts.onExit;
  // Read fresh on every render (never re-subscribes the BackHandler listener below) — the same
  // ref idiom onExitRef uses.
  const overlayOpenRef = useRef(opts.overlayOpen ?? false);
  overlayOpenRef.current = opts.overlayOpen ?? false;
  const onCloseOverlayRef = useRef<(() => void) | undefined>(opts.onCloseOverlay);
  onCloseOverlayRef.current = opts.onCloseOverlay;

  // The host→page control surface (#41 seam + F4 negative control + sysret relay + nav-back).
  // injectJavaScript runs in the OUTER page only; it cannot reach into the cross-origin iframe.
  const control = useCallback((js: string) => {
    webRef.current?.injectJavaScript(`try{${js}}catch(e){};true;`);
  }, [webRef]);

  // Bind a fresh realm + dispatcher at a NEW generation, then reset the iframe and deliver. The
  // engine appId is the LAUNCHER id (#5 D8) so a fork gets its own user data even when it shares
  // a version-store repo; `record` carries the manifest + schema the gate enforces (#41 D4).
  const bind = useCallback(
    (record: AppRecord, displayName: string, engineAppId: string): RealmRecord | null => {
      if (live.current) {
        tearDownRealm(live.current.realm); // fence the old realm's late results
        // Best effort: the old realm is already fenced, so a failed close costs the user nothing
        // — but it is a real defect (a leaked handle) and is recorded rather than swallowed.
        try {
          live.current.realm.engine?.close();
        } catch (e) {
          log.warn(CHANNELS.app, 'storage engine close failed', {
            operation: 'rebind',
            errorClass: e instanceof Error ? e.constructor.name : typeof e,
            detail: e instanceof Error ? e.message : String(e),
          });
        }
      }
      live.current = null;
      if (popTimer.current) { clearTimeout(popTimer.current); popTimer.current = null; }
      stopWaiting();
      lastGeneration += 1;
      const generation = lastGeneration;
      engineId.current = engineAppId;
      // paintMs is reset with the rest: it is the "has painted" signal the container's boot state
      // reads (`boot-state.ts`), so a PREVIOUS realm's paint must never make the next launch look
      // already-up and skip the boot state.
      setS((p) => ({ ...p, currentApp: displayName, lastError: null, crash: null, launchFailed: false, navDepth: 0, paintMs: null, paintedAt: null }));

      // ALWAYS bind a realm + dispatcher — even for a zero-capability app — so a bundle that
      // syscalls anyway (the cap-intruder) is DENIED with a structured error, not dropped into a
      // timeout. launchApp opens an engine only if storage is declared. The engine is opened
      // under the LAUNCHER id (engineAppId), not the bundle's appId.
      const launched = launchApp(
        { ...record, appId: engineAppId },
        (appId) => createStorageEngine({ appId, mode: 'persistent' }),
        generation,
      );
      if (!launched.ok) {
        log.error(CHANNELS.page, 'mini-app failed', { where: 'launch', errorClass: launched.error.kind, appId: engineAppId });
        fail({ lastError: `launch ${displayName}: ${launched.error.kind} — ${launched.error.hint}`, launchFailed: true });
        return null;
      }
      live.current = { app: displayName, realm: launched.realm, dispatcher: Dispatcher.forRealm(launched.realm, REGISTRY) };
      // A fresh realm starts at depth 0 — the back-policy fences any stale nav-depth (D4).
      policy.current.reset(generation);
      return launched.realm;
    },
    [fail, stopWaiting],
  );

  // A page that never gets a token could tell RN nothing RN would accept, so its launch fails at
  // once rather than waiting out its startup deadline.
  const failNoBridgeToken = useCallback((record: AppRecord, appId: string) => {
    log.error(CHANNELS.page, 'mini-app failed', { where: 'launch', errorClass: 'NoBridgeToken', appId });
    fail({ currentApp: record.name, lastError: 'no bridge token', crash: { where: 'webview-gone', errorClass: 'NoBridgeToken', hostFault: true } });
  }, [fail]);

  const launchNow = useCallback((record: AppRecord, source: string, id: string, theme?: object) => {
    const realm = bind(record, record.name, id);
    if (!realm) return;
    let js: string;
    try {
      js = deliverBySourceJs({ name: record.name, source, generation: realm.generation, theme });
    } catch (e) {
      const errorClass = e instanceof Error ? e.name : typeof e;
      log.error(CHANNELS.page, 'mini-app failed', { where: 'launch', errorClass, appId: id });
      fail({ lastError: `deliver ${record.name}: ${(e as Error).message}`, crash: { where: 'deliver', errorClass } });
      return;
    }
    // Start before page control: native loader/rule-list failure can suppress every page frame.
    startupDeadline.current.begin();
    control(js);
  }, [bind, control, fail]);

  const awaitPage = useCallback((id: string) => {
    engineId.current = id;
    startupDeadline.current.begin();
  }, []);

  const deliverBySource = useCallback((record: AppRecord, source: string, engineAppId?: string, theme?: object) => {
    const id = engineAppId ?? record.appId;
    // A later launch replaces one still waiting for the page.
    dropWaitingLaunch();
    // Nothing is sent to a page before its token. A WebView whose page loaded without one (no secure
    // source), or no WebView at all, never will have one.
    const ch = channel.current;
    if (ch === null || ch.tokenAbsent) {
      failNoBridgeToken(record, id);
      return;
    }
    if (ch.authorized) {
      launchNow(record, source, id, theme);
      return;
    }
    // The page is still loading: its token goes in at its first load end, and the launch right after
    // it (a launch injected before the page loads would be lost anyway). The startup deadline runs
    // meanwhile, so a page that never loads fails the launch instead of leaving it running forever.
    // Reset as `bind` resets: a paint an earlier realm reported must not make the deadline a no-op.
    setS((p) => ({ ...p, currentApp: record.name, lastError: null, crash: null, launchFailed: false, navDepth: 0, paintMs: null, paintedAt: null }));
    startupDeadline.current.begin();
    waitingLaunch.current = ch.whenSettled((authorized) => {
      waitingLaunch.current = null;
      // The WebView the launch waited for is no longer this host's (it is gone, and so is the launch).
      if (channel.current !== ch) return;
      if (authorized) {
        launchNow(record, source, id, theme);
        return;
      }
      failNoBridgeToken(record, id);
    });
  }, [channel, dropWaitingLaunch, failNoBridgeToken, launchNow]);

  const onMessage = useCallback((raw: string) => {
    // The shared verifier first (webview-bridge-provenance D2): nothing unsigned, or signed for
    // another page load, is parsed. The canary and the exposure report end there too.
    const data = channel.current?.receive(raw) ?? null;
    if (data === null) return;
    // Signed by the outer page, still relaying the realm: parse defensively; never trust a frame by
    // its `kind`.
    let m: any;
    try {
      m = JSON.parse(data);
    } catch (e) {
      // The frame is dropped either way — nothing is acted on — but a page that cannot even
      // produce JSON is a defect worth seeing, so it is recorded at debug rather than returned on.
      log.debug(CHANNELS.page, 'frame from the sandboxed page is not JSON', {
        detail: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    if (!m || typeof m !== 'object') return;

    if (m.__whimHostLog === true) { log.debug(CHANNELS.page, 'relayed page log', { line: m.line }); return; }

    switch (m.kind) {
      case 'syscall': {
        const lr = live.current;
        if (!lr) return;
        lr.dispatcher.handle(m.payload).then((sysret) => {
          if (!sysret) return; // dropped (stale generation / torn-down realm)
          control(`window.__whimRelaySysret(${JSON.stringify(JSON.stringify(sysret))})`);
          setS((p) => ({
            ...p,
            syscalls: p.syscalls + 1,
            lastSyscall: `${m.payload?.method ?? '?'} → ${sysret.ok ? 'ok' : 'err:' + (sysret.error?.kind ?? '?')}`,
          }));
        });
        return;
      }
      case 'nav-depth': {
        // An SDK nav-depth HINT (#5 D4). Already source-checked + generation-stamped by the outer
        // page; the back-policy treats it as a hint and fences stale generations.
        const depth = typeof m.payload?.depth === 'number' ? m.payload.depth : 0;
        const generation = typeof m.payload?.generation === 'number' ? m.payload.generation : -1;
        policy.current.navDepth(depth, generation);
        setS((p) => ({ ...p, navDepth: policy.current.snapshot.depth }));
        return;
      }
      case 'ui-event':
        setS((p) => ({ ...p, lastTap: `${m.payload?.type ?? '?'} "${m.payload?.label ?? ''}"` }));
        return;
      case 'paint':
        handlePaintFrame(m, live.current?.realm.generation ?? null, startupDeadline.current, setS, expiredAway);
        return;
      case 'probes': {
        const r = m.payload || {};
        if (m.trusted !== true) { log.warn(CHANNELS.app, 'ignoring unauthenticated probes frame', {}); return; }
        setS((p) => ({
          ...p,
          contained: !!r.contained,
          probesFrac: (r.passed ?? '?') + '/' + (r.total ?? '?'),
          generation: r.generation ?? p.generation,
          t7AnyPoison: r.t7 ? !!r.t7.anyPoison : p.t7AnyPoison,
          bridge: bridgeRecordOf(r.bridge),
        }));
        return;
      }
      case 'rejected-forgery':
        setS((p) => ({ ...p, rejectedForgeries: p.rejectedForgeries + 1 }));
        return;
      case 'delivery':
        handleDeliveryFrame(m.payload, startupDeadline.current);
        return;
      case 'error':
        handleErrorFrame(m, engineId.current, fail);
        return;
      default:
        return; // unknown kind → ignore (never act on a frame by its tag)
    }
  }, [control, channel, fail]);

  const onLoadEnd = useCallback(() => {
    channel.current?.deliver((js) => webRef.current?.injectJavaScript(js));
  }, [channel, webRef]);

  // Leaving asks the launcher, which takes the app back into its tile first (M3) and unmounts it
  // there, where the realm is torn down: until then the app can still be turned back out, its realm
  // alive and its startup deadline running (`leaving`).
  const exit = useCallback(() => {
    onExitRef.current?.();
  }, []);

  const webViewGone = useCallback(() => {
    stopWaiting();
    setS((p) => (p.launchFailed || p.lastError ? p : { ...p, lastError: 'webview gone', crash: { where: 'webview-gone', errorClass: 'WebViewGone' } }));
  }, [stopWaiting]);

  // ── Android system back (#5 D4 — the guaranteed-exit wiring) ────────────────
  // The pure policy decides; the host acts. `forward` posts a nav-back and arms the unhandled-
  // press window; `exit` leaves to the launcher. No press falls through to the OS, which would leave Whim.
  useEffect(() => {
    const onBack = (): void => {
      const action = policy.current.backPress(overlayOpenRef.current);
      if (action === 'close-overlay') onCloseOverlayRef.current?.();
      else if (action === 'forward') {
        control('window.__whimControl.navBack()');
        if (popTimer.current) clearTimeout(popTimer.current);
        popTimer.current = setTimeout(() => { policy.current.timeout(); }, UNHANDLED_PRESS_WINDOW_MS);
      } else exit();
    };
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { onBack(); return true; });
    return () => {
      sub.remove();
      if (popTimer.current) { clearTimeout(popTimer.current); popTimer.current = null; }
    };
  }, [control, exit]);

  // ── Unmount teardown (E2 — self-enforcing realm cleanup) ─────────────────────
  // Runs ONLY on unmount (its one dependency never changes). Reads `live` and `popTimer` as refs so
  // the closure is never stale. Does NOT call onExit — unmount already means leaving; onExit is the
  // exit()-path caller's responsibility (explicit user-initiated leave only). A launch still waiting
  // for the page is dropped with it.
  useEffect(() => () => { stopWaiting(); tearDownLiveRealm(live, popTimer); }, [stopWaiting]);

  return {
    runtimeHtml: RUNTIME_HTML,
    webRef,
    state: s,
    onMessage,
    onLoadEnd,
    awaitPage,
    deliverBySource,
    control,
    exit,
    webViewGone,
  };
}
