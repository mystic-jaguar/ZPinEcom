import React from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { LoaderArt, useLate } from './LoaderArt';
import { LOGO, STRIKE } from './loaderArtData';

/** Page loader: the ZPIN bolt strikes. */
export function Loader({ size = 140 }: { size?: number }) {
  return useLate() ? <LoaderArt art={STRIKE} width={size} /> : <View style={{ width: size, height: (size * STRIKE.h) / STRIKE.w }} />;
}

/** A whole screen is loading: middle of the screen. Put it straight inside the screen's root view, not in a ScrollView. */
export function ScreenLoader() {
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
      <Loader />
    </View>
  );
}

/** Shown while the app starts: the logo comes alive. White, same as #boot in website-customer/index.html and the launch picture in app.json. */
export function OpeningScreen({ onPlayed }: { onPlayed?: () => void }) {
  const { width } = useWindowDimensions();
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', backgroundColor: '#ffffff' }}>
      <LoaderArt art={LOGO} width={width * 0.74} onPlayed={onPlayed} />
    </View>
  );
}
