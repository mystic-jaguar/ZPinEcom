import React from 'react';
import { useWindowDimensions, View } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { LoaderArt } from './LoaderArt';
import { BAG, WORDMARK } from './loaderArtData';

/** Soft yellow behind the opening screen; same value as #boot in website-customer/index.html. */
const OPENING_BG = '#ffe694';

/** Page loader: things drop into the ZPIN bag. */
export function Loader({ size = 112 }: { size?: number }) {
  return <LoaderArt art={BAG} width={size} />;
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
