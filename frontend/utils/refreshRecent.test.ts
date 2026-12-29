import assert from 'node:assert';
import { refreshRecent, toRecent } from './refreshRecent';

const saved = (id: string) => ({ id, name: `old ${id}`, price: 1, image: 'old.jpg', inStock: true });

(async () => {
    // Deleted (404) goes; renamed / repriced / sold out is updated; order is kept.
    const shop: Record<string, any> = {
        changed: { productId: 'changed', productName: 'New name', price: '1499', images: ['new.jpg'], inStock: true },
        soldout: { productId: 'soldout', productName: 'Mug', price: 200, dealPrice: 150, images: [], inStock: false },
    };
    const fetchProduct = async (id: string) => {
        if (id === 'offline') throw new Error('Network Error');
        if (id === 'broken') throw { response: { status: 500 } };
        if (!shop[id]) throw { response: { status: 404 } };
        return shop[id];
    };
    const update = await refreshRecent(['deleted', 'changed', 'soldout', 'offline', 'broken'].map(saved), fetchProduct);

    // "justViewed" was added while the check was running: it must survive.
    const after = update(['justViewed', 'deleted', 'changed', 'soldout', 'offline', 'broken'].map(saved));
    assert.deepEqual(after.map(p => p.id), ['justViewed', 'changed', 'soldout', 'offline', 'broken']);
    assert.deepEqual(after[1], { id: 'changed', name: 'New name', price: 1499, image: 'new.jpg', inStock: true });
    assert.equal(after[2].inStock, false);
    assert.equal(after[2].price, 150);
    // No connection or a server error never empties the list.
    assert.equal(after[3].name, 'old offline');
    assert.equal(after[4].name, 'old broken');

    assert.equal(toRecent({ productId: 'x', productName: 'X', price: 5 }).inStock, true);
    console.log('refreshRecent: ok');
})().catch((e) => { console.error(e); process.exit(1); });
