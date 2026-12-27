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

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import * as Updates from 'expo-updates';
import apiClient from '../services/api';

const MAX_REPORTS = 5; // per app start: a render loop must not flood the server
const UNSENT_KEY = 'zpin_unsent_crashes';
const startedAt = new Date().toISOString();
let count = 0;
let installed = false;

// Every report is saved on the phone first and removed once the server has it, so
// a crash while offline, or an app that closes too fast, is sent on the next start.
type Report = Record<string, string>;
let unsent: Report[] = [];
let loaded: Promise<unknown> = Promise.resolve();
let sending: Promise<unknown> = Promise.resolve();

const save = () => AsyncStorage.setItem(UNSENT_KEY, JSON.stringify(unsent.slice(-MAX_REPORTS))).catch(() => {});

const sendUnsent = () => {
    sending = sending.then(async () => {
        for (const report of [...unsent]) {
            const where = report.at < startedAt ? `sent late, happened ${report.at}: ${report.where}` : report.where;
            const res = await fetch(`${apiClient.defaults.baseURL}client-log`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...report, where }),
            });
            if (res.status >= 500 || res.status === 429) return; // server busy: next start
            unsent = unsent.filter((r) => r !== report);
            await save();
        }
    }).catch(() => { /* offline: still saved */ });
    return sending;
};

export async function reportError(error: any, where: string, extraStack = '') {
    const message = String(error?.message ?? error);
    // A failed request is already in the server log, and offline is not a bug.
    if (__DEV__ || count >= MAX_REPORTS || error?.isAxiosError || /network|timed? ?out|abort/i.test(message)) return;
    count++;
    const report: Report = {
        at: new Date().toISOString(),
        app: 'customer-app',
        version: `${Updates.runtimeVersion ?? ''} ${Updates.updateId ?? 'store'}`,
        platform: `${Platform.OS} ${Platform.Version}`,
        where,
        message: message.slice(0, 500),
        stack: `${error?.stack ?? ''}${extraStack}`.slice(0, 4000),
    };
    await loaded; // never overwrite what the last run left behind
    unsent.push(report);
    await save();
    await sendUnsent();
}

export function installRejectionHandler() {
    if (installed) return;
    installed = true;
    if (!__DEV__) {
        loaded = AsyncStorage.getItem(UNSENT_KEY).then((raw) => {
            const left = JSON.parse(raw ?? '[]');
            if (Array.isArray(left)) unsent = [...left, ...unsent];
        }).catch(() => {});
        loaded.then(sendUnsent);
    }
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
