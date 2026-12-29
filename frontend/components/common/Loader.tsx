import React from 'react';
import { StyleSheet, useWindowDimensions, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { LoaderArt, useLate } from './LoaderArt';
import { BAG, WORDMARK } from './loaderArtData';

/** Soft yellow behind the opening screen; same value as #boot in website-customer/index.html. */
const OPENING_BG = '#ffe694';

/** Page loader: things drop into the ZPIN bag. */
export function Loader({ size = 112 }: { size?: number }) {
  return useLate() ? <LoaderArt art={BAG} width={size} /> : <View style={{ width: size, height: size }} />;
}

/** A whole screen is loading: middle of the screen. Put it straight inside the screen's root view, not in a ScrollView. */
export function ScreenLoader() {
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
      <Loader />
    </View>
  );
}

/** Shown while the app starts. */
export function OpeningScreen({ onPlayed }: { onPlayed?: () => void }) {
  const { width, height } = useWindowDimensions();
  const word = width * 0.46;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: OPENING_BG }}>
      <LoaderArt art={BAG} width={width * 0.56} onPlayed={onPlayed} />
      <View style={{ marginTop: height * 0.05 }}>
        <SvgXml xml={WORDMARK} width={word} height={(word * 400) / 930} />
      </View>
    </View>
  );
}
