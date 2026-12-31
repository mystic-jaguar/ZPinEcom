import React, { useEffect, useRef, useState } from 'react';
import { AppState, BackHandler, Linking, Modal, Platform, ScrollView, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import * as Updates from 'expo-updates';
import { Download } from 'lucide-react-native';
import { colors, createStyles, fonts, palette } from '../../constants/theme';
import apiClient from '../../services/api';
import { isOlder } from '../../utils/isOlder';
import { ZButton } from '../ui';
import { Text } from '../ui/ScaledText';

const STORE = 'com.zpin.ecom';
const EVERY_MS = 10 * 60 * 1000;

/**
 * Covers the app with "Please update" when this install is older than the minimum
 * version set on the server (`platform_settings.min_app_version_customer`).
 * Any failure (offline, server down, odd answer) blocks nobody.
 * ponytail: Android only, the app is not on the App Store yet; add its link here when it is.
 */
export function UpdateGate() {
  const [blocked, setBlocked] = useState(false);
  const last = useRef(0);
  const blockedRef = useRef(false);

  useEffect(() => {
    const check = async () => {
      // The runtime is the version in app.json, i.e. of the installed Play build.
      const mine = Updates.runtimeVersion;
      if (__DEV__ || Platform.OS !== 'android' || !mine) return;
      // While blocked, ask on every return, so lowering the minimum frees people at once.
      if (!blockedRef.current && Date.now() - last.current < EVERY_MS) return;
      last.current = Date.now();
      try {
        const { minVersion } = await (await fetch(`${apiClient.defaults.baseURL}min-version`)).json();
        if (minVersion !== null && typeof minVersion !== 'string') return; // e.g. a rate-limit answer
        blockedRef.current = !!minVersion && isOlder(mine, minVersion);
        setBlocked(blockedRef.current);
      } catch { /* offline: carry on */ }
    };
    check();
    const sub = AppState.addEventListener('change', (state) => { if (state === 'active') check(); });
    return () => sub.remove();
  }, []);

  const openStore = () =>
    Linking.openURL(`market://details?id=${STORE}`)
      .catch(() => Linking.openURL(`https://play.google.com/store/apps/details?id=${STORE}`))
      .catch(() => {});

  return (
    <Modal visible={blocked} animationType="fade" onRequestClose={() => BackHandler.exitApp()}>
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <SafeAreaView style={styles.screen}>
          <ScrollView contentContainerStyle={styles.body}>
            <View style={styles.icon}><Download size={42} color={palette.ink} /></View>
            <Text style={styles.title} accessibilityRole="header">Please update ZPIN</Text>
            <Text style={styles.message}>
              This version no longer works. Get the latest one from the Play Store to continue. Your cart and orders are safe.
            </Text>
            <ZButton label="Update now" iconLeft={Download} style={styles.button} onPress={openStore} />
          </ScrollView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = createStyles({
  screen: { flex: 1, backgroundColor: palette.paperWarm },
  body: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28, paddingVertical: 32 },
  icon: { width: 92, height: 92, borderRadius: 46, backgroundColor: palette.yellow500, alignItems: 'center', justifyContent: 'center', marginBottom: 28 },
  title: { fontFamily: fonts.displayBold, fontSize: 26, lineHeight: 30, letterSpacing: -0.5, color: colors.textStrong, textAlign: 'center' },
  message: { fontFamily: fonts.bodyRegular, fontSize: 14, lineHeight: 21, color: colors.textMuted, textAlign: 'center', marginTop: 10 },
  button: { marginTop: 26, alignSelf: 'stretch' },
});
