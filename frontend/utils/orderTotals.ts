// What an order costs. Cart, summary and payment all use this, so they cannot show
// different totals. Must match backend/src/routes/orders.ts, which is what charges.
export const FREE_DELIVERY_MIN = 999;
export const TRIAL_FEE = 50;

export function orderTotals({ subtotal, instant, discount = 0 }: { subtotal: number; instant: boolean; discount?: number }) {
    // An empty selection costs nothing.
    if (subtotal <= 0) return { shipping: 0, gst: 0, trialFee: 0, total: 0 };
    // Delivery and GST are worked out before the coupon, like the server does.
    const shipping = subtotal > FREE_DELIVERY_MIN ? 0 : 49;
    const gst = Math.round(subtotal * 0.18);
    const trialFee = instant ? TRIAL_FEE : 0;
    return { shipping, gst, trialFee, total: Math.max(0, subtotal + shipping + gst + trialFee - discount) };
}
