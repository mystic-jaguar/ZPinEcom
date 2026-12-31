import { useEffect } from 'react';
import { AppState } from 'react-native';
import apiClient from '../services/api';
import { recentlyViewed } from '../services/recentlyViewed';
import { forget, seenIds } from '../utils/seenProducts';

const CHECK_MS = 60 * 1000;

/**
 * Asks the shop every minute, and when the app comes back to the front, which of the
 * products this phone holds were deleted or hidden since. The app stays open for days,
 * so without this they stayed on screen until it was restarted.
 */
export function useGoneCheck() {
    useEffect(() => {
        const check = async () => {
            if (AppState.currentState !== 'active') return;
            const recent = (await recentlyViewed.list()).map((p) => p.id);
            // Only real ids: the server refuses the whole list for one bad one.
            const ids = [...new Set([...recent, ...seenIds()])].filter((id) => id?.length === 36);
            if (!ids.length) return;
            try {
                const { data } = await apiClient.post('products/gone', { ids });
                if (data?.gone?.length) forget(...data.gone);
            } catch { /* offline or busy: the next minute asks again */ }
        };
        const timer = setInterval(check, CHECK_MS);
        const sub = AppState.addEventListener('change', (s) => { if (s === 'active') check(); });
        return () => { clearInterval(timer); sub.remove(); };
    }, []);
}
