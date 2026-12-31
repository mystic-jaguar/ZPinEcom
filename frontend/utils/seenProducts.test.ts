import assert from 'node:assert';
import { dropGone, forget, onGone, peek, remember, stillThere } from './seenProducts';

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
// Deleted by the admin while its card is on screen: the card goes, whatever kind of card it is.
let told = 0;
const stop = onGone(() => { told++; });
forget('dead', 'dead2');
stop();
forget('dead2');
assert.equal(told, 1, 'lists on screen hear it once, and not after they are closed');
assert.deepEqual(dropGone([p('dead'), p('n300')]).map(x => x.productId), ['n300']);
assert.deepEqual(dropGone([{ id: 'dead' }, { id: 'n300' }]), [{ id: 'n300' }]);
const clean = [p('n300')];
assert.equal(dropGone(clean), clean, 'nothing gone: same list, so nothing redraws');
// The server keeps lists for a minute, so one of them may still carry it: it must not come back.
remember([p('dead')]);
assert.equal(peek('dead'), undefined);
assert.equal(dropGone([p('dead')]).length, 0);
// Back in the shop: its own page answered again.
stillThere('dead');
assert.equal(dropGone([p('dead')]).length, 1);
// Hidden for a while only: after that the lists themselves are right again.
forget('dead');
const now = Date.now;
Date.now = () => now() + 11 * 60 * 1000;
assert.equal(dropGone([p('dead')]).length, 1);
Date.now = now;
console.log('seenProducts: ok');
