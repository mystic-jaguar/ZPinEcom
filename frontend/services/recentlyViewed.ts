import AsyncStorage from '@react-native-async-storage/async-storage';
import { RecentProduct, refreshRecent } from '../utils/refreshRecent';
import { dropGone, onGone } from '../utils/seenProducts';
import apiClient from './api';

export type { RecentProduct };

// ponytail: device-local history, no server table — sync across devices would need one.
const KEY = 'zpin.recentlyViewed';
const MAX = 12;
const CHECK_EVERY_MS = 5 * 60 * 1000;

const save = async (list: RecentProduct[]) => {
    try { await AsyncStorage.setItem(KEY, JSON.stringify(list)); } catch { /* history is best-effort */ }
};

// list() leaves the gone ones out; saving that takes them off the phone for good.
onGone(async () => save(await recentlyViewed.list()));

let lastCheck = { at: 0, done: Promise.resolve() };

export const recentlyViewed = {
    async list(): Promise<RecentProduct[]> {
        try { return dropGone(JSON.parse((await AsyncStorage.getItem(KEY)) || '[]')); } catch { return []; }
    },
    /** Most recent first, deduped by id. */
    async add(p: RecentProduct) {
        if (!p.id) return;
        await save([p, ...(await this.list()).filter(x => x.id !== p.id)].slice(0, MAX));
    },
    /** The list to show: saved copies are checked against the shop first, at most every 5 minutes unless forced. */
    // ponytail: one GET per saved product (max 12); add an ids filter to GET /products if that gets heavy.
    async refresh(force = false): Promise<RecentProduct[]> {
        if (force || Date.now() - lastCheck.at > CHECK_EVERY_MS) {
            lastCheck = {
                at: Date.now(),
                done: (async () => {
                    const update = await refreshRecent(await this.list(), async (id) => {
                        const { data } = await apiClient.get<any>(`products/${id}`, { timeout: 10000 });
                        return data?.data || data;
                    });
                    await save(update(await this.list()));
                })(),
            };
        }
        await lastCheck.done;
        return this.list();
    },
};
