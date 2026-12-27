// Crash and unhandled-error reporting for the app.
//
// React Native ships the `promise` polyfill and wires its rejection tracker in
// __DEV__ only — in a release build an unawaited `api.x()` that throws vanishes
// silently, which is exactly the class of bug that leaves a screen stuck on a
// spinner with nothing in the logs. This re-enables the tracker, catches errors
// that would close the app, and sends both to this app's own backend, which
// writes them to the server log as `client.error`. No new dependency.
//
// ponytail: JavaScript errors only. Native crashes show in Play Console > Android
// vitals; add a crash SDK if those ever need the same detail.

import { Platform } from 'react-native';
import * as Updates from 'expo-updates';
import apiClient from '../services/api';

const MAX_REPORTS = 5; // per app start: a render loop must not flood the server
let sent = 0;
let installed = false;

export async function reportError(error: any, where: string, extraStack = '') {
    const message = String(error?.message ?? error);
    // A failed request is already in the server log, and offline is not a bug.
    if (__DEV__ || sent >= MAX_REPORTS || error?.isAxiosError || /network|timed? ?out|abort/i.test(message)) return;
    sent++;
    try {
        await fetch(`${apiClient.defaults.baseURL}client-log`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                app: 'customer-app',
                version: `${Updates.runtimeVersion ?? ''} ${Updates.updateId ?? 'store'}`,
                platform: `${Platform.OS} ${Platform.Version}`,
                where,
                message: message.slice(0, 500),
                stack: `${error?.stack ?? ''}${extraStack}`.slice(0, 4000),
            }),
        });
    } catch { /* reporting must never cause a second error */ }
}

export function installRejectionHandler() {
    if (installed) return;
    installed = true;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('promise/setimmediate/rejection-tracking').enable({
            allRejections: true,
            onUnhandled: (_id: number, error: any) => {
                console.error('[UnhandledRejection]', error?.stack || error?.message || String(error));
                reportError(error, 'unhandled promise');
            },
            onHandled: () => { /* handled late — not worth logging */ },
        });
    } catch (e) {
        console.warn('Could not install rejection tracking', e);
    }

    // React Native's own handler closes the app on a fatal error, so give the
    // report up to 1.5 s to leave the phone first.
    const errorUtils = (globalThis as any).ErrorUtils;
    const previous = errorUtils?.getGlobalHandler?.();
    errorUtils?.setGlobalHandler?.(async (error: any, isFatal?: boolean) => {
        await Promise.race([
            reportError(error, isFatal ? 'fatal' : 'error'),
            new Promise((resolve) => setTimeout(resolve, 1500)),
        ]);
        previous?.(error, isFatal);
    });
}
