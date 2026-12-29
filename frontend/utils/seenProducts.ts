import type { ProductObject } from '../types/types';

// Products this phone has already received in a list, so a product page can open at once and refresh itself.
// ponytail: memory only, the newest 300; it is empty again when the app restarts.
const MAX = 300;
const seen = new Map<string, ProductObject>();

export function remember(list: unknown) {
    if (!Array.isArray(list)) return;
    for (const p of list) {
        const id = p?.productId;
        if (!id || !p.productName) continue;
        seen.delete(id);
        seen.set(id, { ...p, price: Number(p.price) || 0, categoryPath: p.categoryPath || 'All' });
        if (seen.size > MAX) seen.delete(seen.keys().next().value!);
    }
}

export const peek = (id: string): ProductObject | undefined => seen.get(id);
export const forget = (id: string) => { seen.delete(id); };
