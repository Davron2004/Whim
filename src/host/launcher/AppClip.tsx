/**
 * AppClip — cuts what it holds to the shape an open app has on this frame (`app-shape`): the page, and
 * the stand-in over it, each in a clip of its own over the same two shared values, so they move as one.
 *
 * What it holds is laid out once, at the size of the stage, and is never resized. The stage is the whole
 * screen: the boxes reach up over the status-bar strip, where what they hold draws the app's `bg`. Each
 * box is scaled evenly, so its rounded corners stay round. Both platforms cut a WebView to them: iOS
 * masks the box's layer, Android clips the canvas the WebView draws into (`ReactViewGroup`,
 * `canvas.clipPath`).
 */
import React from 'react';
import { StyleSheet } from 'react-native';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { clipOf, type TileAt } from './app-shape';

/** Where one launch's app is, for everything that moves with it. */
export interface AppShape {
  /** 0 its tile, 1 the screen. Under Reduce Motion, and with no tile to go into, how much of it shows. */
  readonly grown: SharedValue<number>;
  readonly tileAt: SharedValue<TileAt | null>;
  /** The page may be seen: the stand-in over it has begun to go. */
  readonly revealed: SharedValue<boolean>;
}

/** How much of an unpainted page shows while the stand-in over it is see-through: too little to see, yet
 *  the page is drawn, so nothing holds its first paint back. */
const UNSEEN = 0.01;

interface AppClipProps {
  /** `null` draws nothing: the WebView that waits for a launch. The first frame a launch's shape is
   *  read on also shows it, so a WebView handed over is never seen before it is in its place. */
  shape: AppShape | null;
  reduceMotion: boolean;
  /** It holds the page, not the stand-in. */
  page?: boolean;
  children: React.ReactNode;
}

export function AppClip({ shape, reduceMotion, page = false, children }: Readonly<AppClipProps>) {
  const grown = shape?.grown;
  const tileAt = shape?.tileAt;
  const revealed = shape?.revealed;
  const outer = useAnimatedStyle(() => {
    if (grown === undefined || tileAt === undefined || revealed === undefined) return { opacity: 0, borderRadius: 0, transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] };
    const c = clipOf(grown.value, tileAt.value, reduceMotion);
    // Whole and fading, the stand-in lets what is under it through.
    const opacity = page && !revealed.value && c.opacity < 1 ? Math.min(c.opacity, UNSEEN) : c.opacity;
    return { opacity, borderRadius: c.radius, transform: [{ translateX: c.outer.x }, { translateY: c.outer.y }, { scale: c.scale }] };
  });
  const inner = useAnimatedStyle(() => {
    if (grown === undefined || tileAt === undefined) return { borderRadius: 0, transform: [{ translateX: 0 }, { translateY: 0 }] };
    const c = clipOf(grown.value, tileAt.value, reduceMotion);
    return { borderRadius: c.radius, transform: [{ translateX: c.inner.x }, { translateY: c.inner.y }] };
  });
  const overStrip = { top: -useSafeAreaInsets().top };
  // Faded as one picture: on Android each view in it would fade on its own, and a WebView not at all.
  return (
    <Animated.View style={[styles.box, overStrip, outer]} pointerEvents="box-none" collapsable={false} needsOffscreenAlphaCompositing>
      <Animated.View style={[styles.box, styles.inner, inner]} pointerEvents="box-none" collapsable={false}>
        {children}
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box: { position: 'absolute', right: 0, bottom: 0, left: 0, overflow: 'hidden', transformOrigin: 'left top' },
  inner: { top: 0 },
});
