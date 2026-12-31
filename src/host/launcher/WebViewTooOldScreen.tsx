/**
 * WebViewTooOldScreen — what opening an app shows on an Android phone whose WebView is below the floor
 * (`webview-floor.ts`; spec app-launcher "Below the oldest supported WebView no app runs"). It names
 * what to update, opens its Google Play page, and leaves for Home by its button or system back. The
 * launcher asks again when the person comes back to Whim, and opens the app once the update is in.
 */
import React from 'react';
import { Linking, ScrollView, View } from 'react-native';
import { Button } from '../ui/Button';
import { Text } from '../ui/Text';
import { useTokens } from '../ui/tokens';
import { COPY, webViewTooOldBody } from './copy';
import { fullScreenStyles } from './full-screen-styles';
import { openStoreListing } from './update-gate';
import { useSystemBack } from './use-system-back';
import type { WebViewComponent } from './webview-floor';

export interface WebViewTooOldScreenProps {
  /** What this phone takes its WebView from. */
  update: WebViewComponent;
  /** `Back to your apps` and system back both call this. */
  onBackToApps: () => void;
}

export default function WebViewTooOldScreen({ update, onBackToApps }: Readonly<WebViewTooOldScreenProps>) {
  const s = fullScreenStyles(useTokens());
  useSystemBack(onBackToApps);

  return (
    <View style={s.root}>
      <ScrollView contentContainerStyle={s.content}>
        <Text type="title1">{COPY.webViewTooOldTitle}</Text>
        <Text type="callout" color="text-2">{webViewTooOldBody(update.name)}</Text>
      </ScrollView>
      <View style={s.footer}>
        <Button label={COPY.webViewTooOldAction} variant="ink" onPress={() => openStoreListing(update.listing, (url) => Linking.openURL(url))} />
        <Button label={COPY.webViewTooOldBack} variant="plain" onPress={onBackToApps} />
      </View>
    </View>
  );
}
