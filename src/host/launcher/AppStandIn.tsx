/**
 * AppStandIn — what an app's area shows while the app itself isn't live: its icon on its `bg`, never an
 * empty surface (system.md §4.4 M2). The one stand-in, for every such state: an app coming out of its
 * tile before it has painted, one opened with no tile (a link, History, Ready), Reload, and the last of
 * the way back into the tile.
 *
 * To change the look, change what this draws; no caller knows what it is. It fills the stage and is cut
 * and scaled with the page (`AppClip`). Two things hold for any look: it is opaque, because it is what
 * keeps an unpainted page unseen, and on the tile (`shape.grown` 0) it looks like the tile, because the
 * two change places there.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { SPACE } from '../../design/tokens';
import { TilePlate } from '../ui/AppTile';
import { Text } from '../ui/Text';
import type { ShellTokens } from '../ui/tokens-pure';
import type { AppShape } from './AppClip';
import type { InstalledApp } from './app-index';
import { iconIn, STAND_IN_SIDE } from './app-shape';
import { COPY } from './copy';
import { tileOf } from './tile-identity';

interface AppStandInProps {
  app: InstalledApp;
  /** The tokens the app's frame is held to. */
  tokens: ShellTokens;
  shape: AppShape;
  reduceMotion: boolean;
  /** The wait has become long: say so, until the stand-in has gone. */
  opening: boolean;
}

export function AppStandIn({ app, tokens, shape: { grown, tileAt }, reduceMotion, opening }: Readonly<AppStandInProps>) {
  const { tint, icon } = tileOf(app);
  const place = useAnimatedStyle(() => {
    const i = iconIn(grown.value, tileAt.value, reduceMotion);
    return { transform: [{ translateX: i.x }, { translateY: i.y }, { scale: i.scale }] };
  });
  return (
    <View style={[styles.root, { backgroundColor: tokens.colors.bg }]}>
      {/* One view for the icon and the words under it, centred on the icon: they move and scale together. */}
      <Animated.View style={[styles.root, place]}>
        <TilePlate size="hero" state="ready" tint={tint} glyph={icon} tokens={tokens} />
        {opening ? (
          <View style={styles.label}>
            <Text tokens={tokens} type="callout" color="text-2" style={styles.centred}>{COPY.appBootLabel}</Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center' },
  // Under the centred icon without moving it: the words come late, and the icon must not jump.
  label: { position: 'absolute', top: '50%', left: SPACE[6], right: SPACE[6], marginTop: STAND_IN_SIDE / 2 + SPACE[3] },
  centred: { textAlign: 'center' },
});
