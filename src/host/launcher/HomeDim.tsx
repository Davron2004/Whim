/**
 * HomeDim — Home dims under an app that is out of its tile, by the sheets' own `scrim`, so the app reads
 * as a card lifted off Home and not as part of it: the two share one `bg` (system.md §4.4 M2, M3). Its
 * opacity follows the app's shape and nothing else, so whatever turns the app round turns it too, and
 * with the app in its tile nothing of it is left. Drawn between Home and the app, over the status-bar
 * strip as well; it takes no touch.
 */
import React from 'react';
import { StyleSheet } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTokens } from '../ui/tokens';
import type { AppShape } from './AppClip';
import { homeDim } from './app-shape';

interface HomeDimProps {
  shape: AppShape;
  reduceMotion: boolean;
}

export function HomeDim({ shape: { grown, tileAt }, reduceMotion }: Readonly<HomeDimProps>) {
  const { scrim } = useTokens().colors;
  const top = -useSafeAreaInsets().top;
  const dim = useAnimatedStyle(() => ({ opacity: homeDim(grown.value, tileAt.value, reduceMotion) }));
  return <Animated.View pointerEvents="none" style={[styles.dim, { top, backgroundColor: scrim }, dim]} />;
}

const styles = StyleSheet.create({
  dim: { position: 'absolute', right: 0, bottom: 0, left: 0 },
});
