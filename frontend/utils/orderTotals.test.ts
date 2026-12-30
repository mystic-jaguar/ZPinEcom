import assert from 'node:assert';
import { orderTotals } from './orderTotals';

assert.deepEqual(orderTotals({ subtotal: 999, instant: false }), { shipping: 49, gst: 180, trialFee: 0, total: 1228 });
assert.equal(orderTotals({ subtotal: 1000, instant: false }).shipping, 0, 'free only above 999');
assert.equal(orderTotals({ subtotal: 2998, instant: true }).total, 2998 + 540 + 50);
// A coupon lowers the total, not the GST or the free-delivery bar.
assert.deepEqual(orderTotals({ subtotal: 1100, instant: false, discount: 200 }), { shipping: 0, gst: 198, trialFee: 0, total: 1098 });
assert.equal(orderTotals({ subtotal: 0, instant: true }).total, 0, 'nothing ticked costs nothing');
console.log('orderTotals ok');
