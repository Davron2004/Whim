/**
 * ChangingLine — what a change's pages say they are changing (system.md §9 Describe, Plan): the app's
 * 24 pt tile beside the first line of "Changing <name>", or "Changing a copy of <name>" once the change is to go onto one.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { SPACE } from '../../design/tokens';
import { TilePlate } from '../ui/AppTile';
import { TILE_SIDE } from '../ui/AppTile-geometry';
import { Text } from '../ui/Text';
import { useTokens } from '../ui/tokens';
import { besideFirstLine } from '../ui/tokens-pure';
import type { InstalledApp } from './app-index';
import { copyOfName, editingEyebrow } from './copy';
import { tileOf } from './tile-identity';

const styles = StyleSheet.create({ line: { flexDirection: 'row', alignItems: 'flex-start', gap: SPACE[2] }, words: { flexShrink: 1 } });

export function ChangingLine({ app, copy = false }: Readonly<{ app: InstalledApp; copy?: boolean }>) {
  const t = useTokens();
  const tile = tileOf(app);
  const beside = besideFirstLine(t, 'callout', TILE_SIDE.inline);
  return (
    <View style={styles.line}>
      <View style={beside.mark}>
        <TilePlate size="inline" state="ready" tint={tile.tint} glyph={tile.icon} />
      </View>
      <Text type="callout" color="text-2" style={[styles.words, beside.words]}>
        {editingEyebrow(copy ? copyOfName(app.name) : app.name)}
      </Text>
    </View>
  );
}
