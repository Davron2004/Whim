/**
 * LineRuler — measures how tall the phone draws one line of each type-scale size (`ShellTokens.lines`).
 * Android 14 and later enlarges text non-linearly: at 200% a 12 sp size doubles and a 24 sp one does
 * not, line heights with it, by tables of its own that no React Native API reads. So the shell, once
 * per text size, lays out an unseen line of every size and reads its height as the layout commits,
 * before the frame is drawn. Everything that makes room for text, or puts a mark beside a line, reads
 * the result through `useTokens`. iOS and older Androids enlarge every size alike (`textAt`); where
 * the ruler finds the same, nothing changes.
 */
import React, { useLayoutEffect, useRef } from 'react';
import { StyleSheet, Text, useWindowDimensions, View, type TextInstance } from 'react-native';
import { TYPE_SCALE, type TypeToken } from '../../design/tokens';
import { drawnLines, useTokens } from './tokens';
import { MAX_FONT_SCALE, typeStyle, type LineHeights } from './tokens-pure';

const TYPES = Object.keys(TYPE_SCALE) as TypeToken[];

/** The shell's one ruler, at its root. Renders nothing where there is nothing to find out: on iOS, at
 *  the default text size or a smaller one, and once this text size has been measured. */
export function LineRuler() {
  const { platform } = useTokens();
  const { fontScale } = useWindowDimensions();
  if (platform !== 'android' || fontScale <= 1 || drawnLines.at(fontScale) !== undefined) return null;
  return <Ruler key={fontScale} fontScale={fontScale} />;
}

function Ruler({ fontScale }: Readonly<{ fontScale: number }>) {
  const t = useTokens();
  const views = useRef(new Map<TypeToken, TextInstance>());
  useLayoutEffect(() => {
    const heights: Partial<Record<TypeToken, number>> = {};
    for (const [type, view] of views.current) {
      view.measure((_x, _y, _width, height) => {
        if (height > 0) heights[type] = height;
      });
    }
    if (TYPES.every((type) => heights[type] !== undefined)) drawnLines.set(fontScale, heights as LineHeights);
  }, [fontScale]);
  return (
    <View style={styles.unseen} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {TYPES.map((type) => (
        <Text
          key={type}
          ref={(view) => {
            if (view) views.current.set(type, view);
            else views.current.delete(type);
          }}
          style={typeStyle(t, type)}
          maxFontSizeMultiplier={MAX_FONT_SCALE}
        >
          {'x'}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  // Each line is as wide as it needs, so none wraps.
  unseen: { position: 'absolute', top: 0, left: 0, alignItems: 'flex-start', opacity: 0 },
});
