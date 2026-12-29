export type RecentProduct = { id: string; name: string; price: number; image: string; inStock?: boolean };

/** The few fields kept on the phone, taken from a product as the API returns it. */
export const toRecent = (p: any): RecentProduct => ({
    id: p.productId,
    name: p.productName,
    price: Number(p.dealPrice ?? p.price) || 0,
    image: p.images?.[0] || '',
    inStock: p.inStock !== false,
});

/**
 * Looks each saved product up in the shop and returns a function that brings a
 * saved list up to date: deleted or hidden products (404) go, the rest get their
 * current name, price, photo and stock. Any other failure (offline, 500) keeps
 * the saved copy, so a bad connection never empties the list.
 */
export async function refreshRecent(saved: RecentProduct[], fetchProduct: (id: string) => Promise<any>) {
    const checked = new Map<string, RecentProduct | null>();
    await Promise.all(saved.map(async ({ id }) => {
        try { checked.set(id, toRecent({ ...(await fetchProduct(id)), productId: id })); }
        catch (e: any) { if (e?.response?.status === 404) checked.set(id, null); }
    }));
    return (list: RecentProduct[]) =>
        list.map(p => (checked.has(p.id) ? checked.get(p.id)! : p)).filter(Boolean);
}
