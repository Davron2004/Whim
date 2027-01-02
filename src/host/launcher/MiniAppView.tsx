// ─────────────────────────────────────────────────────────────────────────────
// MiniAppView — a full-screen mini-app, launched from a host record (launcher-shell / #5).
// ─────────────────────────────────────────────────────────────────────────────
// One WebView == one realm == one app (#41 D2). The bundle is delivered BY SOURCE from the
// installed record's active version-store snapshot (#5 D3) — the iframe-side contract is
// byte-identical to the baked path. The orb opens the Whim sheet, whose Back to your apps (drawn by
// the launcher, `WhimSheet.tsx`) and Android system back (D4) both exit to the launcher; the realm
// can reach neither.
//
// LauncherRoot keeps the container, `MiniAppStage`, mounted, hidden while no app is open, so it can
// hold one WebView warm (design-system-v1 task 18.4, `webview-pool.ts`): the runtime page loaded and
// nothing else. Each launch is a `MiniAppView` of its own (keyed by the launch, so a fresh host,
// realm and opening state every time); it takes the waiting WebView, or a cold one, and that WebView
// is destroyed when the launch ends or fails. No WebView ever hosts a second launch. A
// fresh WebView starts waiting, unseen, once the launch has painted, so the next is warm too.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { findNodeHandle, Platform, StyleSheet, View } from 'react-native';
import type { ViewInstance } from 'react-native';
import Animated, { cancelAnimation, makeMutable, ReduceMotion, useAnimatedReaction, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { scheduleOnRN, type FixedSynchronizable } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from '../webview';
import WhimWebView from '../../native/NativeWhimWebView';
import type { AppRecord } from '../bridge';
import { RUNTIME_HTML } from '../../runtime/generated/runtime-html';
import { LAYOUT, SPACE } from '../../design/tokens';
import { timing } from '../ui/motion';
import { appAnchor, placeIn, useAnchorEntry, usePlace, type PlaceRef } from '../ui/SheetAnchor';
import { Button } from '../ui/Button';
import { Text } from '../ui/Text';
import { DRAG_SLOP } from '../ui/Sheet';
import { useTokens } from '../ui/tokens';
import { springConfig, type ShellTokens } from '../ui/tokens-pure';
import { themeFrame } from './theme-frame';
import { tileOf } from './tile-identity';
import { log } from '../logging';
import { CHANNELS } from '../logging/channels';
import { loadEndAction } from './realm-delivery';
import { logWebViewError } from './webview-error';
import { useMiniAppHost } from './useMiniAppHost';
import { useSystemBack } from './use-system-back';
import { useKeyboardInset } from './KeyboardShell';
import { padsWebViewForKeyboard } from './keyboard-shell';
import { COPY } from './copy';
import { miniAppSurface, OPENING_LABEL_AFTER_MS } from './boot-state';
import { AppClip, type AppShape } from './AppClip';
import { AppStandIn } from './AppStandIn';
import { HomeDim } from './HomeDim';
import { closeLanded, closeWithin, handOver, openWithin, shapeOf, withStrip, type TileAt } from './app-shape';
import {
  EMPTY_POOL,
  launchFailed,
  launchOpened,
  launchSlot,
  openApp,
  pageAnswered,
  pageGone,
  pageLoaded,
  waitingSlot,
  WARM_ANSWER,
  WARM_PROBE_JS,
  type PoolSlot,
  type WebViewPool,
} from './webview-pool';
import Orb, { type OrbProps } from './Orb';
import { chromeInsetBottom } from './orb-geometry';
import type { InstalledApp } from './app-index';
import { AppCrashed } from './AppCrashed';
import { crashAttachment } from './crash-report';
import { createRuntimeChannel } from './runtime-channel';
import type { RuntimeChannel } from './runtime-message-auth';

/** One open of one app: what the launcher hands the container while the app is open. */
export interface MiniAppLaunch {
  record: AppRecord;
  bundleSource: string;
  /** The runtime engine appId (the launcher id, #5 D8) — a fork's own user data. */
  engineAppId: string;
  /** When the user tapped to open this app (`Date.now()`): the near end of the tap-to-first-paint
   *  record this launch logs at its first accepted paint. With the app's id it names the opening:
   *  another tap (Reload included) is another launch, in a fresh WebView and realm. */
  tappedAt: number;
  onExit: () => void;
  /** The orb's tap: the launcher opens the Whim sheet over this app. */
  onOpenSheet: () => void;
  /** A launcher sheet (the Whim sheet, or a change's pages grown from it) is over this app: Android
   *  back closes it (`onCloseSheet`) before it reaches the app (mini-app-back-navigation "A host
   *  sheet takes back first"). */
  sheetOpen: boolean;
  onCloseSheet: () => void;
  /** The installed-apps entry for this running app: its tile, its name, the orb's remembered corner.
   *  Another id is another launch. */
  installedApp: InstalledApp;
  /** What the orb shows of a change to this app (`app-launcher` "Changing an app keeps it running
   *  and offers Reload"): being made, with its stream's activity; landed; failed; or nothing. */
  orb: Required<Pick<OrbProps, 'state' | 'activity'>> & Pick<OrbProps, 'flicker' | 'stuck'>;
  /** The crash screen's Reload: the launcher opens the app again in place, a new launch. */
  onReload: () => void;
  /** The crash screen's "Ask Whim to fix it", with the error to attach (`crashAttachment`, plain
   *  text): the launcher opens the Whim sheet over the app with the request prefilled. */
  onAskFix: (attachment: string) => void;
  /** A newer version of the app than this launch runs is current: the crash screen leads with Reload
   *  and offers no fix of an error from code no longer current. */
  behind: boolean;
  /** How the app comes out of its tile on Home and goes back into it (M2, M3); none, and it shows and
   *  goes at once. */
  morph?: AppMorph;
}

/**
 * Opening and closing between Home and the screen (system.md §4.4 M2, M3). What moves shows its content
 * the whole way (§4.3 rule 4): the app's page itself, at its full layout, scaled evenly and cut to a
 * rounded shape (`AppClip`) that grows out of the app's tile (`appAnchor`, measured on the UI thread) on
 * `morph` and goes back into it on `smooth`. Until the page has painted, the stand-in (`AppStandIn`)
 * shows over it, and it comes back over the last of the way into the tile. The page is never covered,
 * reset or resized on the way out, and its realm ends only once it is in its tile (`onClosed`). An app
 * that dies on the way leaves an empty page: its stand-in goes on in its place. The launcher draws Home
 * under the app while either runs (`homeUnder`), and takes it away once the app covers the screen. Home is
 * dimmed under it as far as it is out of the tile (`HomeDim`), which is what shows its edge; for that the
 * app covers the status-bar strip as well.
 * Meanwhile the app takes every touch inside its shape and Home only those outside it (§4.3 rule 2): one
 * inside it does nothing while the app comes out, until the page takes it (`TOUCH_TURNS_OVER`), and turns
 * it back out while it goes back in.
 * Under Reduce Motion the app keeps the screen's size and cross-fades over Home instead.
 */
export interface AppMorph {
  /** The person tapped its tile: it grows out of it. Else it is on the screen from the start. */
  fromTile: boolean;
  /** Home is drawn under the app. */
  homeUnder: boolean;
  /** The person is leaving the app: back into its tile, from wherever it has got to. False again
   *  (its tile tapped mid-way) reopens it from there. */
  leaving: boolean;
  /** Positive while Home is where it stays (`HomePlace`): the app sets out for its tile only then. */
  homeInPlace: FixedSynchronizable<number>;
  /** The app covers the screen: Home under it can go. */
  onCovered: () => void;
  /** Leaving, the app is back in its tile (or has faded, with no tile to go into): the launch ends. */
  onClosed: () => void;
  /** Leaving, a tap on the app: it turns back out from where it is (M3 "Reopening retargets"). */
  onReopen: () => void;
}

export interface MiniAppStageProps {
  /** The open app, or `null` while none is: the container is then hidden, one WebView waiting. */
  launch: MiniAppLaunch | null;
  /** The tokens the open app's frame is held to (those captured at its delivery), or `null` while
   *  nothing is delivered: the shell's status-bar strip and status bar follow them over the app. */
  onFrame: (pinned: ShellTokens | null) => void;
  /** A full screen of the launcher's covers the open app: a screen reader reads that one only. */
  covered?: boolean;
  /** The screen the launcher shows, drawn under the WebViews, so Home can sit under an app growing out
   *  of it or shrinking back into it (`AppMorph`). */
  children?: React.ReactNode;
}

/** The current launch's end of its WebView's events. Frames and load events reach a launch only
 *  from the WebView bound to it, by key: never from the waiting one, nor from a WebView a previous
 *  launch had, whatever is still queued on the bridge for it. */
interface LaunchOutlet {
  key: number | null;
  onMessage: (data: string) => void;
  onLoadEnd: () => void;
  /** The WebView failed to load its page or lost its web content process. */
  onGone: () => void;
}

const RUNTIME_PAGE = { html: RUNTIME_HTML };
const ORIGINS = ['*'];

/** Which opening of which app `launch` is: its app and the tap that opened it. */
function openingOf(launch: MiniAppLaunch | null): string | null {
  return launch === null ? null : `${launch.installedApp.id}@${launch.tappedAt}`;
}

/** Where a launch's app is as it mounts: on its tile, or the whole stage. Made here and not in its
 *  `MiniAppView`, for the WebView's slot moves with it. */
const shapeFor = (fromTile: boolean): AppShape => ({ grown: makeMutable(fromTile ? 0 : 1), tileAt: makeMutable<TileAt | null>(null), revealed: makeMutable(false) });

/** The container: the launcher's screen, the pool's WebViews over it, and the open app's `MiniAppView`
 *  over its own. */
export function MiniAppStage({ launch, onFrame, covered = false, children }: Readonly<MiniAppStageProps>) {
  const tokens = useTokens();
  // An open app's area keeps the settings it was delivered with (app-launcher "Settings changed
  // while an app runs apply next time"; system.md: no live theme frame); before its delivery, and
  // with no app open, the container follows the phone.
  const [pinned, setPinned] = useState<ShellTokens | null>(null);
  const onPinned = useCallback((next: ShellTokens | null) => {
    setPinned(next);
    onFrame(next);
  }, [onFrame]);
  const bg = (pinned ?? tokens).colors.bg;
  const opening = openingOf(launch);
  const [pool, setPool] = useState<WebViewPool>(() => openApp(EMPTY_POOL, opening));
  // A different opening (another app, the same app opened again by Reload, or none) is a new launch:
  // the pool moves before anything renders for it, so no frame shows the container closed between.
  const switching = pool.opening !== opening;
  if (switching) setPool((p) => openApp(p, opening));
  const poolRef = useRef(pool);
  poolRef.current = pool;
  const natives = useRef(new Map<number, WebView>());
  // Each WebView's provenance channel (`runtime-message-auth`), for its whole life: its token, the
  // verifier its every message goes through, its drop count. A recreated slot is a new WebView with
  // a new key, so a new channel and a new token.
  const channels = useRef(new Map<number, RuntimeChannel>());
  const channelFor = (key: number) => {
    let channel = channels.current.get(key);
    if (!channel) {
      channel = createRuntimeChannel('pool');
      channels.current.set(key, channel);
    }
    return channel;
  };
  // One ref callback per WebView, kept for its life, so a re-render never detaches it.
  const attach = useRef(new Map<number, (web: WebView | null) => void>());
  const refFor = (key: number) => {
    let ref = attach.current.get(key);
    if (!ref) {
      ref = (web: WebView | null) => {
        if (web) {
          natives.current.set(key, web);
          channelFor(key);
        } else {
          natives.current.delete(key);
          attach.current.delete(key);
          const { dropped } = channels.current.get(key)?.snapshot() ?? { dropped: 0 };
          if (dropped > 0) log.info(CHANNELS.app, 'runtime webview dropped unsigned messages', { webKey: key, count: dropped });
          channels.current.delete(key);
        }
      };
      attach.current.set(key, ref);
    }
    return ref;
  };
  const outlet = useRef<LaunchOutlet | null>(null);
  // The keyboard (beta-1 D3): the page ends at its top edge on Android, where no window resizes for
  // it, so the page's viewport shrinks and the runtime scrolls the focused field into view
  // (`loader.js`). iOS's WebView avoids the keyboard itself (`padsWebViewForKeyboard`).
  const frame = useRef<ViewInstance>(null);
  const keyboard = useKeyboardInset(frame, launch !== null && padsWebViewForKeyboard(Platform.OS));
  // The same view, for what the app's opening and closing measure on the UI thread.
  const place = usePlace();
  const setFrame = useCallback((view: ViewInstance | null) => {
    frame.current = view;
    place.attach(view);
  }, [place]);
  // Home under an app sits where it sits on its own, at the window's top: the app's frame starts below
  // the status-bar strip, Home's above it.
  const top = useSafeAreaInsets().top;
  const onFailed = useCallback(() => setPool(launchFailed), []);
  const onOpened = useCallback(() => setPool(launchOpened), []);

  // Every WebView gets a token of its own (webview-bridge-provenance D1), minted at its first load end
  // and handed to its page at every load end, before anything else is sent to it: the bound launch's
  // delivery, or the waiting page's warm probe. Its load starts are not an input.
  const onSlotLoadEnd = (key: number) => {
    const web = natives.current.get(key);
    const authorized = channels.current.get(key)?.deliver((js) => web?.injectJavaScript(js)) ?? false;
    const bound = outlet.current;
    if (bound !== null && bound.key === key) {
      bound.onLoadEnd();
      return;
    }
    if (waitingSlot(poolRef.current)?.key !== key) return;
    setPool((p) => pageLoaded(p, key));
    if (authorized) web?.injectJavaScript(WARM_PROBE_JS);
  };
  // The launch's frames go to its host, whose head is the same verifier over this WebView's channel;
  // every other WebView's go through the verifier here, before anything but a signed warm answer is
  // dropped.
  const onSlotMessage = (key: number, data: string) => {
    const bound = outlet.current;
    if (bound !== null && bound.key === key) {
      bound.onMessage(data);
      return;
    }
    const body = channels.current.get(key)?.receive(data) ?? null;
    if (body === WARM_ANSWER) setPool((p) => pageAnswered(p, key));
  };
  const onSlotGone = (key: number) => {
    const bound = outlet.current;
    if (bound !== null && bound.key === key) bound.onGone();
    else setPool((p) => pageGone(p, key));
  };

  const open = launch !== null && !switching && pool.launch !== null;
  const homeUnder = open && launch.morph?.homeUnder === true;
  const leaving = open && launch.morph?.leaving === true;
  const fromTile = launch?.morph?.fromTile === true;
  // One shape per launch, for its whole life.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shape = useMemo(() => shapeFor(fromTile), [pool.launch]);
  // The page keeps its height while it goes back into its tile, though the keyboard goes meanwhile.
  const bottom = useRef(keyboard);
  if (!leaving) bottom.current = keyboard;
  return (
    <View
      ref={setFrame}
      collapsable={false}
      style={open ? [styles.root, { backgroundColor: bg }] : styles.root}
      accessibilityElementsHidden={covered}
      importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'}
    >
      {/* Always under the WebViews, in one place: an app comes out of Home and goes back into it over it,
          and no native view ever changes its place among its siblings for that. With no app open only
          the waiting WebView is above, unseen and untouchable. */}
      <View style={homeUnder ? [styles.layer, { top: -top }] : styles.layer} pointerEvents="box-none">
        {children}
      </View>
      {homeUnder ? <HomeDim shape={shape} reduceMotion={(pinned ?? tokens).reduceMotion} /> : null}
      {/* Every WebView, waiting or bound, is this one element: the same page, the same settings, the
          same native view manager (whose network refusal, decision #74, every instance gets). Its
          slot, a native view for the WebView's whole life, carries its place, visibility, touch and
          accessibility: react-native-webview wraps the WebView in a `flex: 1` View of its own and
          hands `style` and `pointerEvents` to the native view only, which ignores `pointerEvents` on
          Android. The waiting slot is drawn under the launch's, out of the layout, unseen,
          untouchable, unfocusable and out of the accessibility tree; a handover only restyles its slot. */}
      {pool.slots.map((slot) => {
        const waiting = slot.launch === null;
        return (
          <SlotView
            key={slot.key}
            waiting={waiting}
            shape={waiting ? null : shape}
            leaving={!waiting && leaving}
            reduceMotion={(pinned ?? tokens).reduceMotion}
            bottom={waiting ? 0 : bottom.current}
            background={bg}
          >
            <WebView
              ref={refFor(slot.key)}
              style={{ backgroundColor: bg }}
              originWhitelist={ORIGINS}
              source={RUNTIME_PAGE}
              onMessage={(e) => onSlotMessage(slot.key, e.nativeEvent.data)}
              onLoadEnd={() => onSlotLoadEnd(slot.key)}
              javaScriptEnabled
              domStorageEnabled={false}
              setSupportMultipleWindows={false}
              // Android's WebView zooms text by the system font scale on its own; the SDK already
              // sizes text by the theme's `fontScale` (system.md §6), so text is scaled once. iOS
              // has no such zoom and ignores the prop.
              textZoom={100}
              // The app's own page does the scrolling, inside this view. The view itself never moves
              // past its content: bouncing, it dragged an app that fits the phone and took a tall one's
              // drag for itself (#342). It still pans a zoomed page. iOS, then Android.
              bounces={false}
              overScrollMode="never"
              onError={(ev) => {
                logWebViewError(log, ev.nativeEvent, waiting ? { surface: 'waiting' } : { appId: launch?.record.appId });
                onSlotGone(slot.key);
              }}
              onContentProcessDidTerminate={() => onSlotGone(slot.key)}
              onRenderProcessGone={() => onSlotGone(slot.key)}
            />
          </SlotView>
        );
      })}
      {open ? (
        <MiniAppView
          key={pool.launch}
          {...launch}
          frame={place}
          shape={shape}
          slot={launchSlot(pool)}
          outlet={outlet}
          natives={natives}
          channels={channels}
          onFailed={onFailed}
          onOpened={onOpened}
          onPinned={onPinned}
        />
      ) : null}
    </View>
  );
}

interface SlotViewProps {
  waiting: boolean;
  /** Where the launch's app is; `null` while the WebView waits. */
  shape: AppShape | null;
  /** The app is going back into its tile: Home is what is read. */
  leaving: boolean;
  reduceMotion: boolean;
  /** What the keyboard covers of the page. */
  bottom: number;
  background: string;
  children: React.ReactNode;
}

/** The native view around one WebView, for that WebView's whole life, cut and moved with the app's shape
 *  once a launch has it (`AppClip`). While it waits it is unseen, takes no touch, is out of the
 *  accessibility tree and, on Android, takes no focus from a hardware keyboard or D-pad, which stops at
 *  any visible or invisible view (#198). */
function SlotView({ waiting, shape, leaving, reduceMotion, bottom, background, children }: Readonly<SlotViewProps>) {
  const view = useRef<ViewInstance>(null);
  useLayoutEffect(() => {
    const tag = waiting ? findNodeHandle(view.current) : null;
    if (tag == null) return undefined;
    WhimWebView?.setFocusBlocked(tag, true);
    return () => WhimWebView?.setFocusBlocked(tag, false);
  }, [waiting]);
  const strip = useSafeAreaInsets().top;
  const unread = waiting || leaving;
  return (
    <View
      ref={view}
      collapsable={false}
      style={waiting ? styles.waitingSlot : styles.layer}
      // It spans the stage over Home: a touch beside the app goes on to Home, one on the app to
      // `ShapeTouches` over it while that is there, else to the page.
      pointerEvents={unread ? 'none' : 'box-none'}
      accessibilityElementsHidden={unread}
      importantForAccessibility={unread ? 'no-hide-descendants' : 'auto'}
    >
      <AppClip page shape={shape} reduceMotion={reduceMotion}>
        <View style={[styles.page, { backgroundColor: background, paddingTop: strip, paddingBottom: bottom }]} collapsable={false}>{children}</View>
      </AppClip>
    </View>
  );
}

/** One launch's view, over the WebView `MiniAppStage` bound to it. */
interface MiniAppViewProps extends MiniAppLaunch {
  /** The stage's own view, which the opening and closing measure from. */
  frame: PlaceRef;
  /** Where the app is, which its WebView's slot moves with too. */
  shape: AppShape;
  /** The WebView bound to this launch; none on a failure surface. */
  slot: PoolSlot | undefined;
  outlet: React.MutableRefObject<LaunchOutlet | null>;
  natives: React.MutableRefObject<Map<number, WebView>>;
  /** Each WebView's provenance channel, by key. */
  channels: React.MutableRefObject<Map<number, RuntimeChannel>>;
  /** The launch reached a failure surface: its WebView goes. */
  onFailed: () => void;
  /** The launch painted: the next WebView may start warming beside it. */
  onOpened: () => void;
  /** The tokens this launch's frame is held to now, `null` while it follows the phone. */
  onPinned: (pinned: ShellTokens | null) => void;
}

// Spring configs as module constants: a worklet never calls `springConfig` (motion.ts).
const MORPH = springConfig('morph');
const SMOOTH = springConfig('smooth');
const FADE = timing('fadeIn');
const REDUCED_FADE = timing('fadeIn', true);

/** How long an app waits for its tile to be found before it fades instead: closing, for Home to have
 *  laid it out and scrolled to it; opening, for the first frame that can measure it. A wait, no motion: it
 *  lasts as long under Reduce Motion. */
const TILE_WAIT_MS = 400;
const TILE_WAIT = { duration: TILE_WAIT_MS, reduceMotion: ReduceMotion.Never };

/** What the app is doing about its tile: nothing (it is out of it), waiting for its place to come out of
 *  it (`coming`) or to go back into it (`waiting`), or on its way back, into the tile or, with none to go
 *  into, fading where it is. */
type Close = 'none' | 'coming' | 'waiting' | 'into' | 'fading';

interface MorphInputs {
  morph: AppMorph | undefined;
  appId: string;
  frame: PlaceRef;
  shape: AppShape;
  reduceMotion: boolean;
  /** This launch has not painted, nor failed. */
  booting: boolean;
  failed: boolean;
  /** It failed on its way back into its tile: what it drew is gone, and the stand-in goes on in its place. */
  lost: boolean;
}

/** M2 and M3 (`AppMorph`) over the opening state (task 18.3): drives the app's `shape`, which its page
 *  and the stand-in over it are drawn in, how much of the stand-in shows (`standInStyle`), and the orb,
 *  which comes and goes with the app. */
function useAppMorph({ morph, appId, frame, shape, reduceMotion, booting, failed, lost }: MorphInputs) {
  const fromTile = morph?.fromTile === true;
  const leaving = morph?.leaving === true;
  const homeUnder = morph?.homeUnder === true;
  const homeInPlace = morph?.homeInPlace;
  const latest = useRef(morph);
  latest.current = morph;
  const lostNow = useRef(lost);
  lostNow.current = lost;
  // The stage reaches up over the status-bar strip; `frame` is the app's area under it.
  const strip = useSafeAreaInsets().top;
  const tile = useAnchorEntry(morph === undefined ? undefined : appAnchor(appId))?.ref ?? null;
  const { grown, tileAt, revealed } = shape;
  useEffect(() => () => cancelAnimation(grown), [grown]);
  // 1 until this launch has painted: the stand-in covers the page. `uncovered` once it has faded.
  const unpainted = useSharedValue(1);
  const [uncovered, setUncovered] = useState(false);
  // The orb comes in once the app covers the screen and goes as it leaves.
  const orbShown = useSharedValue(fromTile ? 0 : 1);
  const close = useSharedValue<Close>('none');
  // How much of `TILE_WAIT` the app has waited; moving, it has the tile looked for on every frame.
  const waited = useSharedValue(0);
  const [covered, setCovered] = useState(!fromTile);
  // It has covered the screen once.
  const [arrived, setArrived] = useState(!fromTile);

  const coveredNow = useCallback(() => {
    setCovered(true);
    setArrived(true);
    latest.current?.onCovered();
  }, []);
  // The close waits for a finger that is on the app (`ShapeTouches`): a view that goes away under one
  // never hears it lift, and React Native then gives the next tap, wherever it lands, to no one. Lifting,
  // it turns the app back out like any other tap there, unless the app has died meanwhile; a touch the
  // system takes away lets the close end.
  const [touch] = useState(() => ({ down: false, closeDue: false }));
  const closed = useCallback(() => {
    if (touch.down) touch.closeDue = true;
    else latest.current?.onClosed();
  }, [touch]);
  const onTouch = useCallback((phase: ShapeTouch) => {
    touch.down = phase === 'down';
    if (touch.down) return;
    const due = touch.closeDue;
    touch.closeDue = false;
    if (phase === 'tapped' && latest.current?.leaving === true && !lostNow.current) latest.current.onReopen();
    else if (due) latest.current?.onClosed();
  }, [touch]);

  // Where the tile is: measured once as the app comes out of it, kept once Home has gone (every view a
  // frame moves is a commit of its own, and the page paints its first frame meanwhile); on every frame it
  // goes back into it. Out and in, the app sets out on the frame its tile is first found: moving before
  // that, it was seen for a frame where an app with no tile fades in, its icon faint mid-screen. Going in,
  // it is also whole until Home, drawn afresh under it, is where it stays (`homeInPlace`): its first frames
  // can lay the tile out higher than it ends up (108 pt on an iOS 27 simulator, 117 dp on an Android
  // emulator), and a tile out of view is found at its old place until Home's scroll to it has come through.
  // The app flew there, off the screen, and turned round, and Home was seen to jump.
  useAnimatedReaction(
    () => {
      const wanted = tile !== null && close.value !== 'fading' && (close.value !== 'none' || tileAt.value === null);
      const at = Number.isFinite(grown.value) && wanted ? placeIn(frame, tile) : null;
      return { at: at === null ? null : withStrip(at, strip), over: waited.value >= 1, still: homeInPlace === undefined || homeInPlace.getDirty() > 0 };
    },
    ({ at, over, still }) => {
      if (close.value === 'waiting' && !still && !over) return;
      if (at !== null) tileAt.value = at;
      if (close.value === 'coming' && (at !== null || over)) {
        close.value = 'none';
        grown.value = withSpring(1, MORPH);
      }
      if (close.value !== 'waiting' || (at === null && !over && !reduceMotion)) return;
      const done = (finished?: boolean) => {
        'worklet';
        if (finished) scheduleOnRN(closed);
      };
      if (at !== null && !reduceMotion) {
        close.value = 'into';
        grown.value = withSpring(0, SMOOTH, done);
        return;
      }
      close.value = 'fading';
      tileAt.value = null;
      grown.value = withTiming(0, reduceMotion ? REDUCED_FADE : FADE, done);
    },
  );
  useAnimatedReaction(
    () => grown.value >= 1 && !leaving,
    (now, before) => {
      if (now && before !== true) scheduleOnRN(coveredNow);
    },
  );

  // Android back while it comes out of its tile turns it round, never asking the app (`back-policy`);
  // while it goes back in, back has nothing more to do.
  const moving = morph !== undefined && (!covered || leaving);

  // Out of the tile from the first frame the app is drawn: once, as the launch mounts.
  useLayoutEffect(() => {
    if (!fromTile) return;
    if (reduceMotion) {
      grown.value = withTiming(1, timing('fadeIn', true));
      return;
    }
    close.value = 'coming';
    waited.value = withTiming(1, TILE_WAIT);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A lost app's page is empty: its icon takes the page's place, wherever the app has got to, and goes on.
  useEffect(() => {
    if (lost) unpainted.value = withTiming(1, timing('fadeIn', reduceMotion));
  }, [lost, unpainted, reduceMotion]);

  // A failure surface replaces the opening at once, over the whole screen; leaving it goes at once.
  useEffect(() => {
    if (!failed) return;
    // No tile to go into any more, and none is looked for: nothing of the shape, nor of Home's dim over
    // the strip, is left beside it.
    close.value = 'fading';
    tileAt.value = null;
    grown.value = 1;
    if (leaving) closed();
  }, [failed, leaving, grown, tileAt, close, closed]);

  // The page shows from its own paint on, wherever the app has got to (under Reduce Motion, one fade
  // after the other: first the stand-in over Home, then the page); one that paints while it goes back in
  // stays under the stand-in, unless it is turned back out.
  const covering = booting || (reduceMotion && !arrived);
  useEffect(() => {
    if (leaving || covering) return;
    revealed.value = true;
    unpainted.value = withTiming(0, timing('fadeIn', reduceMotion), (finished?: boolean) => {
      'worklet';
      if (finished) scheduleOnRN(setUncovered, true);
    });
  }, [unpainted, revealed, covering, leaving, reduceMotion]);
  useEffect(() => {
    const shown = covered && !leaving ? 1 : 0;
    if (orbShown.value !== shown) orbShown.value = withTiming(shown, timing(shown === 1 ? 'fadeIn' : 'fadeOut', reduceMotion));
  }, [orbShown, covered, leaving, reduceMotion]);

  // Leaving: once Home is under it, back into the tile from wherever it is, the page still live. A tap on
  // it mid-way (`leaving` false again) turns it back out from there.
  const left = useRef(false);
  useEffect(() => {
    if (failed) return;
    if (!leaving) {
      if (!left.current) return;
      left.current = false;
      close.value = 'none';
      grown.value = reduceMotion ? withTiming(1, timing('fadeIn', true)) : withSpring(1, MORPH);
      return;
    }
    if (!homeUnder) return;
    left.current = true;
    setCovered(false);
    close.value = 'waiting';
    waited.value = 0;
    waited.value = withTiming(1, TILE_WAIT);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving, homeUnder, failed]);
  // The close ends on the frame it is seen to land: Reanimated 4.6 ends `smooth` at 6e-9 of its
  // starting energy, ~0.35 s after the app is within half a point of the tile, and until the close
  // ends Android back is held (`BackWhileMoving`) and a Reload refused. The animation's end stays the
  // fallback (`onClosed` ends only the launch still leaving).
  useAnimatedReaction(
    () => leaving && homeUnder && !failed && closeLanded(grown.value, tileAt.value, reduceMotion),
    (landed, before) => {
      if (landed && before !== true) scheduleOnRN(closed);
    },
  );

  const standInStyle = useAnimatedStyle(() => ({ opacity: Math.max(unpainted.value, handOver(grown.value, tileAt.value, reduceMotion)) }));
  const orbStyle = useAnimatedStyle(() => ({ opacity: orbShown.value }));
  // Fading out or faded, the orb takes no touch and is out of the accessibility tree.
  const orbOn = covered && !leaving;
  return { onTouch, standInStyle, uncovered, orbStyle, orbOn, moving };
}

/** A layer that takes touches where it draws something and is read, or, `on` false, neither. */
const reachOf = (on: boolean) =>
  on
    ? { pointerEvents: 'box-none' as const, accessibilityElementsHidden: false, importantForAccessibility: 'auto' as const }
    : { pointerEvents: 'none' as const, accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants' as const };

/** A finger on the moving app (`ShapeTouches`): put down, lifted as a tap, or gone without one (it
 *  lifted after a swipe, the system took the touch, or the view went). */
type ShapeTouch = 'down' | 'tapped' | 'lost';

/** How far from the end of its way the moving app gives up the touches inside it, in points on its
 *  farthest side, or in opacity under Reduce Motion: closing, to Home, ~0.15 s before the close ends;
 *  opening, to its painted page, ~0.1 s before it covers the screen. Less than a tap's slop, so the page
 *  never slides out from under a tap. */
const TOUCH_TURNS_OVER = { points: 8, opacity: 0.1 };

/** Farther than any screen is wide. */
const OFF_STAGE = 100_000;

interface ShapeTouchesProps {
  shape: AppShape;
  reduceMotion: boolean;
  on: boolean;
  leaving: boolean;
  onTouch: (phase: ShapeTouch) => void;
}

/** What takes the touches inside the app's shape while Home is drawn under it (`AppMorph`): one view,
 *  untinted, moved and scaled over the stage as the shape is, so a touch lands on it wherever the app is
 *  drawn on that frame and on Home everywhere else. Its corners are square: the app's rounded ones
 *  are at most a tile's. It stays until a finger on it has lifted, though Home has gone from under it
 *  (`on` false): see `closed` in `useAppMorph`. It steps aside on the UI thread: for the page, once that
 *  shows and the app all but covers the screen (`TOUCH_TURNS_OVER`), without waiting for Home to go; and a
 *  close all but over leaves the touches to Home: the tile does the same with a tap (`openFromHome`), and is still there after the
 *  close has ended, when a touch on its way to this view would find it gone. A finger that moved past the
 *  drag slop from where it was put down is a swipe, no tap, but it is still waited for. */
function ShapeTouches({ shape: { grown, tileAt, revealed }, reduceMotion, on, leaving, onTouch }: Readonly<ShapeTouchesProps>) {
  const place = useAnimatedStyle(() => {
    const { points, opacity } = TOUCH_TURNS_OVER;
    const over = leaving ? closeWithin(grown.value, tileAt.value, reduceMotion, points, opacity) : revealed.value && openWithin(grown.value, tileAt.value, reduceMotion, points, opacity);
    if (over) return { transform: [{ translateX: OFF_STAGE }, { translateY: 0 }, { scaleX: 1 }, { scaleY: 1 }] };
    const s = shapeOf(grown.value, tileAt.value, reduceMotion);
    return { transform: [{ translateX: s.x }, { translateY: s.y }, { scaleX: s.w / s.fw }, { scaleY: s.h / s.fh }] };
  });
  const strip = useSafeAreaInsets().top;
  const [down, setDown] = useState(false);
  // Where the finger was put down, while what it does can still be a tap.
  const tapFrom = useRef<{ x: number; y: number } | null>(null);
  const touched = (phase: ShapeTouch) => {
    setDown(phase === 'down');
    onTouch(phase);
  };
  useEffect(() => () => onTouch('lost'), [onTouch]);
  if (!on && !down) return null;
  return (
    <Animated.View
      style={[styles.shapeTouches, { top: -strip }, place]}
      onStartShouldSetResponder={() => true}
      onResponderGrant={({ nativeEvent: { pageX, pageY } }) => {
        tapFrom.current = { x: pageX, y: pageY };
        touched('down');
      }}
      onResponderMove={({ nativeEvent: { pageX, pageY } }) => {
        const from = tapFrom.current;
        if (from !== null && Math.hypot(pageX - from.x, pageY - from.y) > DRAG_SLOP) tapFrom.current = null;
      }}
      onResponderRelease={() => touched(tapFrom.current === null ? 'lost' : 'tapped')}
      onResponderTerminate={() => touched('lost')}
      accessible={false}
      importantForAccessibility="no"
    />
  );
}

/** System back while the app moves between its tile and the screen (`useAppMorph`): mounted only then,
 *  after the app's own listener, so it is asked first. */
function BackWhileMoving({ onBack }: Readonly<{ onBack: () => void }>) {
  useSystemBack(onBack);
  return null;
}

export default function MiniAppView({
  record, bundleSource, engineAppId, tappedAt, onExit, onOpenSheet, sheetOpen, onCloseSheet, installedApp, orb,
  onReload, onAskFix, behind, morph, frame, shape, slot, outlet, natives, channels, onFailed, onOpened, onPinned,
}: Readonly<MiniAppViewProps>) {
  const slotKey = slot?.key ?? null;
  // The WebView this launch's host controls is looked up when used: the one bound to the launch
  // now, and none once it is gone, so a late result of this launch never reaches another WebView.
  const boundKey = useRef<number | null>(null);
  const [webRef] = useState(() => ({
    get current(): WebView | null {
      return boundKey.current === null ? null : natives.current.get(boundKey.current) ?? null;
    },
  }));
  // That WebView's provenance channel, which the host's `onMessage` verifies every frame against.
  const [channelRef] = useState(() => ({
    get current(): RuntimeChannel | null {
      return boundKey.current === null ? null : channels.current.get(boundKey.current) ?? null;
    },
  }));
  // The launcher's sheet over the running realm (the Whim sheet, design D14): while it is open,
  // back-policy's `overlayOpen` input closes it instead of forwarding the press into the app or
  // exiting (mini-app-back-navigation delta "A host sheet takes back first").
  const host = useMiniAppHost({ onExit, overlayOpen: sheetOpen, onCloseOverlay: onCloseSheet, webRef, channel: channelRef, leaving: morph?.leaving === true });

  // Deliver once the bound WebView's page has loaded, so injectJavaScript is not silently dropped
  // (#5 B1): at once for a WebView handed over already loaded, else at its `onLoadEnd` -- exactly
  // ONCE per WebView. Android's WebView does NOT promise one onPageFinished (RN's onLoadEnd) per
  // page load, and a second delivery would bind a new host generation and reinject into the live
  // page, tearing down the realm the user is already looking at; `deliveredKey` drops the repeat.
  // The delivery resets the page's realm (`reinject({ reset: true })`): the waiting page's idle
  // iframe is replaced by a fresh one with a new nonce and this launch's generation (spike2 §5).
  // The theme is built at each real delivery from the phone's settings at that moment and the
  // app's tint (design-system-v1 D3): a running realm never re-themes live, and a settings change
  // applies at the next open or Reload. It carries how much of the app's bottom edge the orb covers
  // (beta-1 D5), computed from this delivery's bottom safe-area inset; the loader keeps that out
  // of the bundle-visible theme.
  const tokens = useTokens();
  const { tint } = tileOf(installedApp);
  const theme = useMemo(() => themeFrame(tokens, tint), [tokens, tint]);
  const bottomInset = useSafeAreaInsets().bottom;
  const deliveredKey = useRef<number | null>(null);
  // The WebView the theme was delivered into, and the phone's settings it was built from.
  const [delivered, setDelivered] = useState<{ key: number; tokens: ShellTokens } | null>(null);
  const deliverInto = (key: number) => {
    if (loadEndAction(deliveredKey.current, key) === 'duplicate') {
      log.debug(CHANNELS.app, 'duplicate onLoadEnd for a delivered realm, not delivering again', {
        appId: record.appId,
        webKey: key,
      });
      return;
    }
    deliveredKey.current = key;
    setDelivered({ key, tokens });
    host.deliverBySource(record, bundleSource, engineAppId, { ...theme, chromeInsetBottom: chromeInsetBottom(bottomInset) });
  };
  const deliver = useRef(deliverInto);
  deliver.current = deliverInto;
  const loadedWhenBound = slot !== undefined && slot.page !== 'loading';
  useLayoutEffect(() => {
    boundKey.current = slotKey;
    outlet.current = {
      key: slotKey,
      onMessage: host.onMessage,
      onLoadEnd: () => { if (slotKey !== null) deliver.current(slotKey); },
      // The realm went with its WebView: nothing it sends any more (Android follows a load error with
      // a load end) reaches the launch, and the launch fails at once rather than waiting out its
      // startup deadline.
      onGone: () => {
        log.error(CHANNELS.app, 'mini-app webview gone', { appId: engineAppId, webKey: slotKey });
        boundKey.current = null;
        outlet.current = null;
        host.webViewGone();
      },
    };
    if (slotKey !== null) {
      if (loadedWhenBound) deliver.current(slotKey);
      else host.awaitPage(engineAppId);
    }
    return () => {
      boundKey.current = null;
      outlet.current = null;
    };
    // `loadedWhenBound` is read for the WebView as it was handed over; it never changes after.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slotKey, host.onMessage, host.webViewGone, outlet]);

  // The frame (design-system-v1 18g): everything drawn in the app's area -- container, stand-in,
  // "Opening…", the failure screens -- and the shell's status-bar strip keep the settings the realm
  // was delivered with, as the page does (app-launcher "Settings changed while an app runs apply next
  // time"; system.md: one `bg`, no live theme frame). Before the delivery they follow the phone. A
  // failure surface keeps the frame its realm had; a Reload is a new launch, which follows the phone
  // until its own delivery captures anew. The host overlays above the app (orb, Whim sheet) follow
  // the phone.
  const pinned = delivered !== null && (delivered.key === slotKey || slotKey === null) ? delivered.tokens : null;
  const frameTokens = pinned ?? tokens;
  const c = frameTokens.colors;
  const bg = c.bg;
  useLayoutEffect(() => onPinned(pinned), [pinned, onPinned]);
  useLayoutEffect(() => () => onPinned(null), [onPinned]);

  // Which of the four container surfaces this render belongs to. The precedence (both failure
  // surfaces above the boot state) is decided by the pure `miniAppSurface` -- a launch that fails
  // before any paint is unpainted too, so an implicit "unpainted means booting" would park the
  // user in a permanent opening screen instead of the honest failure copy. A failure surface
  // destroys the launch's WebView; Reload is a new launch in a fresh one.
  const surface = miniAppSurface(host.state);
  const ended = surface === 'launch-failed' || surface === 'app-error';
  // An app that fails on its way back into its tile goes on into it as its icon, and no failure screen is
  // ever drawn over Home; one turned back out shows it then, and keeps it when it is left. Its WebView
  // stays under the icon until the close ends: taken away by itself, it went a frame or more apart from
  // what was over it, and an empty card covered the tile.
  const leaving = morph?.leaving === true;
  const [failureShown, setFailureShown] = useState(false);
  if (ended && !leaving && !failureShown) setFailureShown(true);
  const lost = ended && leaving && !failureShown;
  const failed = ended && !lost;
  useEffect(() => {
    if (failed) onFailed();
  }, [failed, onFailed]);

  // The opening state (M2, design-system-v1 task 18.3). The WebView stays mounted and drawn from the
  // start, under the opaque stand-in, so the page keeps loading and its double-rAF `paint` is never
  // throttled by a hidden view; the stand-in fades out over `fade-in` once this launch's signal
  // (`paintMs`, generation-fenced) arrives, and only then: an unpainted page is empty, and with no paint
  // the startup deadline fails the launch. "Opening…" joins it 1.5 s after the bind, by a timer keyed by
  // the bound WebView. Under Reduce Motion the fade is itself the replacement (§4.5), so it is played,
  // not skipped.
  const [labelFor, setLabelFor] = useState<number | null>(null);
  useEffect(() => {
    if (slotKey === null) return undefined;
    const label = setTimeout(() => setLabelFor(slotKey), OPENING_LABEL_AFTER_MS);
    return () => clearTimeout(label);
  }, [slotKey]);
  const booting = surface === 'boot';
  const reduceMotion = frameTokens.reduceMotion;
  const { onTouch, standInStyle, uncovered, orbStyle, orbOn, moving } = useAppMorph({
    morph,
    appId: installedApp.id,
    frame,
    shape,
    reduceMotion,
    booting,
    failed,
    lost,
  });

  // Tap to first paint (task 18.4): logged once per launch, at the first accepted paint of its realm
  // (a launch has one: Reload is a launch of its own), beside that realm's own mount-to-paint time and
  // how the launch got its WebView.
  const handedOut = slot?.handedOut ?? null;
  const timed = useRef(false);
  const { paintedAt, paintMs } = host.state;
  useEffect(() => {
    if (timed.current || paintedAt === null) return;
    timed.current = true;
    log.info(CHANNELS.app, 'tap to first paint', { tapToPaintMs: paintedAt - tappedAt, paintMs, webView: handedOut });
  }, [paintedAt, paintMs, tappedAt, handedOut]);
  useEffect(() => {
    if (paintedAt !== null) onOpened();
  }, [paintedAt, onOpened]);
  // A launch refused at its delivery (#41 D7, structured `launchApp` failure) never runs a bundle --
  // show honest product copy instead of a blank realm, with a way back to Home. The refusal came at
  // the delivery, which already pinned the frame, so the `Button` takes the frame's tokens like the
  // text: on the phone's live ones it would follow a scheme change the frame keeps out.
  if (failed && surface === 'launch-failed') {
    return (
      <View style={[styles.layer, styles.errorRoot, { backgroundColor: bg }]}>
        <Text tokens={frameTokens} type="title2" style={styles.errorTitle}>{COPY.launchFailedTitle}</Text>
        <Text tokens={frameTokens} color="text-2" style={styles.errorBody}>{COPY.launchFailedBody}</Text>
        <View style={styles.errorAction}>
          <Button tokens={frameTokens} label={COPY.launchFailedBack} variant="ink" onPress={onExit} />
        </View>
      </View>
    );
  }

  // A running app that failed after its delivery -- a fatal error frame (a render error no boundary in
  // the app caught, a mount or bundle failure), a delivered app that never paints (the watchdog in
  // useMiniAppHost), or its WebView gone (a page that failed to load, a web content process that died)
  // -- is the crash screen (`app-launcher` "A crashed app keeps the orb and offers a way forward"), in
  // the app's place, with the orb over it. Its Reload is a new launch of the app in place: a fresh
  // WebView and realm (a realm reset is a RECREATE, never a re-inject, spike2 §5). "Ask Whim to fix
  // it" hands the launcher the error as plain, capped text for the request it prefills; a host fault
  // (no bridge token) is not the app's error, so it offers Reload only.
  if (failed) {
    const crash = host.state.crash;
    return (
      <>
        <AppCrashed
          name={installedApp.name}
          tokens={frameTokens}
          bottomClearance={chromeInsetBottom(bottomInset)}
          onReload={onReload}
          behind={behind}
          fixable={crash?.hostFault !== true}
          onAskFix={() => onAskFix(crash === null ? '' : crashAttachment(crash))}
          onExit={onExit}
        />
        <Orb appId={installedApp.id} {...orb} onOpen={onOpenSheet} />
      </>
    );
  }

  return (
    <>
      {/* The stand-in, drawn OVER a WebView that stays mounted and keeps loading -- a realm reset is a
          recreate, never a re-inject (spike2 §5), so it must never gate the mount -- and in the same
          shape. It takes no touch, so the orb's guaranteed exit stays reachable throughout the wait. */}
      <View style={styles.layer} pointerEvents="none">
        <AppClip shape={shape} reduceMotion={reduceMotion}>
          <Animated.View
            style={[styles.layer, standInStyle]}
            needsOffscreenAlphaCompositing
            accessibilityRole={booting ? 'progressbar' : undefined}
            accessibilityLabel={booting ? COPY.appBootA11yLabel : undefined}
            accessibilityElementsHidden={!booting}
            importantForAccessibility={booting ? 'auto' : 'no-hide-descendants'}
          >
            <AppStandIn app={installedApp} tokens={frameTokens} shape={shape} reduceMotion={reduceMotion} opening={!uncovered && slotKey !== null && labelFor === slotKey} />
          </Animated.View>
        </AppClip>
      </View>
      <ShapeTouches shape={shape} reduceMotion={reduceMotion} on={morph?.homeUnder === true} leaving={leaving} onTouch={onTouch} />
      <Animated.View style={[styles.layer, orbStyle]} {...reachOf(orbOn)}>
        <Orb appId={installedApp.id} {...orb} onOpen={onOpenSheet} />
      </Animated.View>
      {moving ? <BackWhileMoving onBack={onExit} /> : null}
    </>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  page: { flex: 1 },
  waitingSlot: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, opacity: 0 },
  errorRoot: { alignItems: 'center', justifyContent: 'center', paddingHorizontal: LAYOUT.gutter },
  errorTitle: { textAlign: 'center', marginBottom: SPACE[3] },
  errorBody: { textAlign: 'center', marginBottom: LAYOUT.gapTitleToContent },
  // The one action, the full width.
  errorAction: { alignSelf: 'stretch' },
  layer: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  // Laid out over the whole stage, moved and scaled from its top-left (`ShapeTouches`).
  shapeTouches: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, transformOrigin: 'left top' },
});
