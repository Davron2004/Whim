/**
 * ChangingLine — what a change's pages say they are changing (system.md §9 Describe, Plan): the app's
 * 24 pt tile and "Changing <name>", or "Changing a copy of <name>" once the change is to go onto one.
 */
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { SPACE } from '../../design/tokens';
import { TilePlate } from '../ui/AppTile';
import { Text } from '../ui/Text';
import type { InstalledApp } from './app-index';
import { copyOfName, editingEyebrow } from './copy';
import { tileOf } from './tile-identity';

const styles = StyleSheet.create({ line: { flexDirection: 'row', alignItems: 'center', gap: SPACE[2] } });

export function ChangingLine({ app, copy = false }: Readonly<{ app: InstalledApp; copy?: boolean }>) {
  const tile = tileOf(app);
  return (
    <View style={styles.line}>
      <TilePlate size="inline" state="ready" tint={tile.tint} glyph={tile.icon} />
      <Text type="callout" color="text-2">
        {editingEyebrow(copy ? copyOfName(app.name) : app.name)}
      </Text>
    </View>
  );
}
