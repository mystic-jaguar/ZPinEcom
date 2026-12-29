import assert from 'node:assert';
import { forget, peek, remember } from './seenProducts';

const p = (id: string, price: unknown = 1) => ({ productId: id, productName: `P ${id}`, price });

remember([p('a', '499'), { productId: 'no-name' }, null]);
assert.equal(peek('a')!.price, 499);
assert.equal(peek('no-name'), undefined);
remember(undefined); // an answer without a product list
remember([p('a', 599)]);
assert.equal(peek('a')!.price, 599, 'the newest copy wins');
forget('a');
assert.equal(peek('a'), undefined, 'gone from the shop: never shown again');

remember(Array.from({ length: 301 }, (_, i) => p(`n${i}`)));
assert.equal(peek('n0'), undefined, 'oldest is dropped');
assert.ok(peek('n300'));
console.log('seenProducts: ok');
