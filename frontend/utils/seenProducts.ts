import type { ProductObject } from '../types/types';

// Products this phone has already received in a list, so a product page can open at once and refresh itself.
// ponytail: memory only, the newest 300; it is empty again when the app restarts.
const MAX = 300;
const seen = new Map<string, ProductObject>();

// Products the shop answered 404 for. The server keeps its lists for a minute, so one can
// still carry a product deleted just now; after GONE_MS the lists are right by themselves.
const GONE_MS = 10 * 60 * 1000;
const gone = new Map<string, number>();
export const isGone = (id: string) => Date.now() - (gone.get(id) ?? 0) < GONE_MS;

/** The list without products that are gone from the shop; the same list when there are none. */
export function dropGone<T>(list: T[]): T[] {
    const left = list.filter((p: any) => !isGone(p.productId ?? p.id));
    return left.length === list.length ? list : left;
}

export function remember(list: unknown) {
    if (!Array.isArray(list)) return;
    for (const p of list) {
        const id = p?.productId;
        if (!id || !p.productName || isGone(id)) continue;
        seen.delete(id);
        seen.set(id, { ...p, price: Number(p.price) || 0, categoryPath: p.categoryPath || 'All' });
        if (seen.size > MAX) seen.delete(seen.keys().next().value!);
    }
}

export const peek = (id: string): ProductObject | undefined => seen.get(id);
export function forget(...ids: string[]) {
    for (const id of ids) { seen.delete(id); gone.set(id, Date.now()); }
    listeners.forEach((fn) => fn());
}
const listeners = new Set<() => void>();
/** Runs `fn` each time products turn out to be gone; returns the function that stops it. */
export const onGone = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export const seenIds = () => [...seen.keys()];
/** Its own page answered: it is in the shop (again). */
export const stillThere = (id: string) => { gone.delete(id); };
