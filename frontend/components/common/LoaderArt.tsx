import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from 'react-native';
import { SvgXml } from 'react-native-svg';

/** Times (0..1 of the loop) and the value at each one; straight lines in between. */
type Track = [number[], number[]];
export type Layer = {
  /** transform-origin */
  o?: [string, string, number];
  a?: { ms: number; x?: Track; y?: Track; r?: Track; sx?: Track; sy?: Track; op?: Track };
  /** Window [left, top, width, height] as fractions of the stage; children keep stage size. */
  clip?: [number, number, number, number];
  xml?: string;
  kids?: Layer[];
};
/** `still` is the moment (ms) shown when the phone asks for reduced motion. */
export type Art = { w: number; h: number; still: number; layers: Layer[] };

/**
 * Plays a loader: stacked full-size SVG layers that only move, turn, scale or fade,
 * so the native driver runs them and they stay smooth while JS is busy starting up.
 * Same file in the customer, seller and delivery apps; only the art file differs.
 * `onPlayed` fires once, when the whole animation has been shown (at once with reduced motion).
 */
export function LoaderArt({ art, width, onPlayed }: { art: Art; width: number; onPlayed?: () => void }) {
  const W = Math.round(width);
  const H = Math.round((width * art.h) / art.w);

  // One clock per loop length.
  const clocks = useMemo(() => {
    const m = new Map<number, Animated.Value>();
    const visit = (l: Layer) => {
      if (l.a && !m.has(l.a.ms)) m.set(l.a.ms, new Animated.Value((art.still % l.a.ms) / l.a.ms));
      l.kids?.forEach(visit);
    };
    art.layers.forEach(visit);
    return m;
  }, [art]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loops: Animated.CompositeAnimation[] = [];
    AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((reduced) => {
        if (!alive) return;
        if (reduced) {
          onPlayed?.();
          return;
        }
        clocks.forEach((clock, ms) => {
          clock.setValue(0);
          const loop = Animated.loop(
            Animated.timing(clock, { toValue: 1, duration: ms, easing: Easing.linear, useNativeDriver: true, isInteraction: false }),
          );
          loops.push(loop);
          loop.start();
        });
        if (onPlayed) {
          // Counted by the animation itself, so a slow phone never cuts the end off. The timer is only a safety net.
          const ms = Math.max(...clocks.keys());
          Animated.timing(new Animated.Value(0), { toValue: 1, duration: ms, easing: Easing.linear, useNativeDriver: true, isInteraction: false })
            .start(({ finished }) => { if (finished && alive) onPlayed(); });
          timer = setTimeout(onPlayed, ms * 2);
        }
      });
    return () => {
      alive = false;
      clearTimeout(timer);
      loops.forEach((l) => l.stop());
    };
  }, [clocks, onPlayed]);

  const full = { position: 'absolute' as const, left: 0, top: 0, width: W, height: H };

  const draw = (l: Layer, key: number): React.ReactElement => {
    const inner = l.xml ? <SvgXml xml={l.xml} width={W} height={H} /> : l.kids?.map(draw);
    if (l.clip) {
      const [x, y, w, h] = l.clip;
      return (
        <View key={key} style={{ position: 'absolute', overflow: 'hidden', left: x * W, top: y * H, width: w * W, height: h * H }}>
          <View style={{ ...full, left: -x * W, top: -y * H }}>{inner}</View>
        </View>
      );
    }
    if (!l.a) return <View key={key} style={full}>{inner}</View>;
    const { ms, x, y, r, sx, sy, op } = l.a;
    const at = (t: Track, map: (v: number) => number = (v) => v) =>
      clocks.get(ms)!.interpolate({ inputRange: t[0], outputRange: t[1].map(map) });
    return (
      <Animated.View
        key={key}
        style={[
          full,
          {
            transformOrigin: l.o,
            opacity: op ? at(op) : 1,
            transform: [
              { translateX: x ? at(x, (v) => v * W) : 0 },
              { translateY: y ? at(y, (v) => v * H) : 0 },
              { rotate: r ? clocks.get(ms)!.interpolate({ inputRange: r[0], outputRange: r[1].map((v) => `${v}deg`) }) : '0deg' },
              { scaleX: sx ? at(sx) : 1 },
              { scaleY: sy ? at(sy) : 1 },
            ],
          },
        ]}
      >
        {inner}
      </Animated.View>
    );
  };

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading"
      pointerEvents="none"
      style={{ width: W, height: H }}
    >
      {art.layers.map(draw)}
    </View>
  );
}

/** False for the first moment: a page loader that waits for this never flashes when the data comes quickly. */
export function useLate(ms = 400) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), ms);
    return () => clearTimeout(t);
  }, [ms]);
  return late;
}

const Played = createContext(true);
/**
 * False while the opening animation is still on its first play. A big first screen starts loading its data at
 * once but draws nothing until this is true: drawing it blocks the UI thread and would freeze the animation.
 */
export const useOpeningPlayed = () => useContext(Played);

/**
 * Wraps the app. The opening screen lies on top until its animation has played through once
 * AND the app is ready; meanwhile `children` start up and load underneath.
 * Render it without children while there is nothing to show yet: same component, so it keeps playing.
 */
export function Opening({ screen: Screen, ready = false, children }: {
  screen: React.ComponentType<{ onPlayed?: () => void }>;
  ready?: boolean;
  children?: React.ReactNode;
}) {
  const [played, setPlayed] = useState(false);
  const [gone, setGone] = useState(false);
  const opacity = useRef(new Animated.Value(1)).current;
  const onPlayed = useCallback(() => setPlayed(true), []);

  useEffect(() => {
    if (!ready || !played) return;
    Animated.timing(opacity, { toValue: 0, duration: 200, useNativeDriver: true, isInteraction: false }).start(() => setGone(true));
  }, [ready, played, opacity]);

  return (
    <View style={{ flex: 1 }}>
      <Played.Provider value={played}>{children}</Played.Provider>
      {!gone && (
        <Animated.View style={[StyleSheet.absoluteFill, { opacity }]}>
          <Screen onPlayed={onPlayed} />
        </Animated.View>
      )}
    </View>
  );
}
