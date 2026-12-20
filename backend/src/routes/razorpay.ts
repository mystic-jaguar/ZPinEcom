import crypto from 'crypto';
import { Response, Router } from 'express';
import { pool } from '../db';
import { authenticate, AuthRequest } from '../middleware/auth';
import { amountToCharge } from '../utils/collect';
import { afterSettle, getRazorpay, settleGroupPayment } from '../utils/settlePayment';
import { safeIdentifier } from '../utils/sql';
import { logger } from '../utils/logger';
import { recordOrderStatus } from '../utils/orderHistory';
import { raiseRefundClaim } from '../utils/refundClaim';

const router = Router();
const ORDERS = safeIdentifier('orders');

const NOT_PAYABLE_REFUNDED = 'This order was cancelled before your payment arrived. The full amount is being refunded to your original payment method.';
const NOT_PAYABLE_MANUAL = 'This order was cancelled before your payment arrived. Our team will refund you — please contact support.';

// Give back a genuine capture that no live checkout can take (audit E-N6, same
// rule as the website's W2 fix). Never throws: false means "a human must pay it".
async function refundCapture(paymentId: string, amountPaise: number): Promise<boolean> {
  try {
    await getRazorpay().payments.refund(paymentId, { amount: amountPaise, speed: 'normal' } as any);
    return true;
  } catch (err: any) {
    logger.error('razorpay.orphan_refund_failed', { paymentId, amountPaise, error: err?.message ?? String(err) });
    return false;
  }
}


// POST /api/v1/razorpay/create-order
// Creates a Razorpay order for the given app order ID
router.post('/create-order', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const { orderId } = req.body;

  if (!orderId) {
    res.status(400).json({ success: false, message: 'orderId is required' });
    return;
  }

  try {
    // Fetch the order and verify ownership
    const result = await pool.query(
      `SELECT id, group_id, status, final_amount, payment_status, payment_method, delivery_type, delivery_fee, is_trial
         FROM ${ORDERS} WHERE id = $1 AND user_id = $2`,
      [orderId, req.userId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    const order = result.rows[0];

    // Multi-seller: a checkout is split into one order row per seller sharing a
    // group_id. Charge the whole group once (sum of the sub-order finals). Legacy
    // orders have a NULL group_id → group of one (just this row).
    // An instant+COD order only prepays its delivery fee, so the group charge is
    // summed per row through amountToCharge rather than straight from final_amount.
    let groupRows: any[] = [order];
    if (order.group_id) {
      groupRows = (await pool.query(
        `SELECT id, status, final_amount, payment_status, payment_method, delivery_type, delivery_fee, is_trial
           FROM ${ORDERS} WHERE group_id = $1 AND user_id = $2`,
        [order.group_id, req.userId]
      )).rows;
    }
    const chargeAmount = groupRows.reduce((s, r) => s + amountToCharge(r), 0);
    const anyPaid = groupRows.some((r) => r.payment_status === 'paid' || r.payment_status === 'partial');

    if (anyPaid) {
      res.status(400).json({ success: false, message: 'Order is already paid' });
      return;
    }
    // A cancelled (already restocked) or advanced checkout must never be charged
    // (audit E-N6) — opening a payment for it only creates money with no order.
    if (groupRows.some((r) => r.status !== 'pending')) {
      res.status(409).json({ success: false, message: 'This order can no longer be paid' });
      return;
    }
    if (chargeAmount <= 0) {
      res.status(400).json({ success: false, message: 'Nothing to pay for this order' });
      return;
    }

    // Razorpay amount is in paise (1 INR = 100 paise)
    const amountInPaise = Math.round(chargeAmount * 100);

    const rzpOrder = await getRazorpay().orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: orderId,
      notes: {
        app_order_id: orderId,
        user_id: req.userId!,
      },
    });

    res.json({
      success: true,
      data: {
        razorpayOrderId: rzpOrder.id,
        amount: amountInPaise,
        currency: 'INR',
        keyId: process.env.RAZORPAY_KEY_ID,
        appOrderId: orderId,
      },
    });
  } catch (err: any) {
    logger.error('razorpay.createorder_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Failed to create Razorpay order' });
  }
});

// POST /api/v1/razorpay/verify
// Verifies Razorpay payment signature and marks order as paid
router.post('/verify', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const { razorpayOrderId, razorpayPaymentId, razorpaySignature, appOrderId } = req.body;

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !appOrderId) {
    res.status(400).json({ success: false, message: 'razorpayOrderId, razorpayPaymentId, razorpaySignature, and appOrderId are required' });
    return;
  }

  // Verify HMAC signature
  const expectedSignature = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest('hex');

  const given = Buffer.from(String(razorpaySignature || ''));
  const expected = Buffer.from(expectedSignature);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    res.status(400).json({ success: false, message: 'Invalid payment signature' });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify order ownership and current status. FOR UPDATE: a concurrent cancel
    // (or a second verify) must queue behind this transaction and then see the
    // row this one wrote, not race it.
    const orderResult = await client.query(
      `SELECT id, group_id, final_amount, payment_status, status, payment_id, order_number, payment_method, delivery_type, delivery_fee, is_trial
         FROM ${ORDERS} WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [appOrderId, req.userId]
    );

    if (orderResult.rows.length === 0) {
      await client.query('ROLLBACK');
      // The checkout row is gone (abandoned/deleted) but the money may be real.
      // Refund only a capture provably minted for THIS user's checkout and not
      // already settling another order; there is no row to hang a claim on.
      let refunded = false;
      try {
        const rzpOrder: any = await getRazorpay().orders.fetch(razorpayOrderId);
        const ours = rzpOrder?.status === 'paid'
          && String(rzpOrder?.receipt ?? '') === String(appOrderId)
          && String(rzpOrder?.notes?.user_id ?? '') === String(req.userId);
        if (ours) {
          const taken = await pool.query(
            `SELECT 1 FROM ${ORDERS} WHERE payment_id = $1 OR id = $2 LIMIT 1`,
            [razorpayPaymentId, appOrderId]
          );
          if (taken.rows.length === 0) {
            refunded = await refundCapture(razorpayPaymentId, Number(rzpOrder.amount));
            logger.error('razorpay.verify_order_missing', { appOrderId, razorpayPaymentId, refunded });
          }
        }
      } catch (err: any) {
        logger.error('razorpay.verify_order_missing_check_failed', { appOrderId, razorpayPaymentId, error: err?.message ?? String(err) });
      }
      res.status(404).json({
        success: false,
        message: refunded ? 'Order not found. Your payment is being refunded to your original payment method.' : 'Order not found',
      });
      return;
    }

    const order = orderResult.rows[0];

    // Multi-seller: resolve every sub-order of the checkout (group of one for
    // legacy NULL-group orders) so a single payment confirms the whole group.
    const groupRows = order.group_id
      ? (await client.query(
          `SELECT id, final_amount, payment_status, status, payment_id, payment_method, delivery_type, delivery_fee, is_trial
             FROM ${ORDERS} WHERE group_id = $1 AND user_id = $2 ORDER BY id FOR UPDATE`,
          [order.group_id, req.userId]
        )).rows
      : [order];

    // A retried verify for a capture already handled below (checked before the
    // 'already paid' shortcut: a failed-refund row is 'paid' but not a success) (refunded/claimed on
    // this cancelled checkout) must not refund or claim a second time.
    if (groupRows.some((r: any) => r.payment_id === razorpayPaymentId && r.status !== 'pending')) {
      await client.query('ROLLBACK');
      res.status(409).json({ success: false, code: 'ORDER_NOT_PAYABLE', message: NOT_PAYABLE_MANUAL });
      return;
    }

    if (groupRows.every((r: any) => r.payment_status === 'paid' || r.payment_status === 'partial')) {
      await client.query('ROLLBACK');
      res.json({ success: true, message: 'Payment already recorded', data: { orderId: appOrderId } });
      return;
    }

    // Replay attack prevention — ensure this razorpayPaymentId hasn't been used before
    const replayCheck = await client.query(
      `SELECT id FROM ${ORDERS} WHERE payment_id = $1`,
      [razorpayPaymentId]
    );
    if (replayCheck.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(400).json({ success: false, message: 'Payment already used' });
      return;
    }

    // Bind the Razorpay order to THIS app order. The signature only proves the
    // Razorpay order/payment pair is genuine — not that it was minted for this
    // checkout. Without this, a paid ₹1 order's ids verify any unpaid order.
    const expectedPaise = Math.round(groupRows.reduce((s: number, r: any) => s + amountToCharge(r), 0) * 100);
    const rzpOrder: any = await getRazorpay().orders.fetch(razorpayOrderId);
    const rzpReceipt = String(rzpOrder?.receipt ?? rzpOrder?.notes?.app_order_id ?? '');
    const boundToGroup = rzpReceipt === String(appOrderId) || groupRows.some((r: any) => String(r.id) === rzpReceipt);
    if (!boundToGroup || Number(rzpOrder?.amount) !== expectedPaise || rzpOrder?.status !== 'paid') {
      await client.query('ROLLBACK');
      logger.warn('razorpay.verify_mismatch', { appOrderId, razorpayOrderId, rzpReceipt, rzpAmount: rzpOrder?.amount, expectedPaise, rzpStatus: rzpOrder?.status });
      res.status(400).json({ success: false, message: 'Payment does not match this order' });
      return;
    }

    // Genuine payment, bound to this checkout — but the checkout was cancelled
    // (and restocked) before it arrived. Never revive it: refund at the gateway,
    // or if that fails raise the manual claim support settles (audit E-N6, owner
    // decision 12-10). The capture is recorded on the row either way, so a retry
    // can't refund twice and the admin settle (paid -> refunded) has a row to flip.
    // Locks are held across the gateway call so a concurrent verify queues.
    const notPayable = groupRows.filter((r: any) => r.status !== 'pending');
    if (notPayable.length > 0) {
      const capturedPaise = Number(rzpOrder.amount);
      const ok = await refundCapture(razorpayPaymentId, capturedPaise);
      const rupees = (capturedPaise / 100).toFixed(2);
      await client.query(
        `UPDATE ${ORDERS} SET payment_id = $2, payment_status = $3, updated_at = NOW()
          WHERE id = $1 AND payment_id IS NULL`,
        [order.id, razorpayPaymentId, ok ? 'refunded' : 'paid']
      );
      await recordOrderStatus(client, order.id, order.status || 'cancelled', ok
        ? `Payment of ₹${rupees} arrived after the order was closed — refunded to the original payment method`
        : `Payment of ₹${rupees} arrived after the order was closed — gateway refund FAILED, manual refund claim raised`);
      if (!ok) await raiseRefundClaim(client, `order:${order.id}`, req.userId!, capturedPaise / 100);
      await client.query('COMMIT');
      logger.error('razorpay.verify_order_not_pending', {
        appOrderId, razorpayPaymentId, refunded: ok, statuses: notPayable.map((r: any) => `${r.id}:${r.status}`),
      });
      res.status(409).json({ success: false, code: 'ORDER_NOT_PAYABLE', message: ok ? NOT_PAYABLE_REFUNDED : NOT_PAYABLE_MANUAL });
      return;
    }

    const { groupTotal, paidOrderIds } = await settleGroupPayment(
      client, req.userId!, order, groupRows, razorpayPaymentId
    );

    await client.query('COMMIT');

    await afterSettle(client, req.userId!, order, paidOrderIds, groupTotal, razorpayPaymentId);

    res.json({
      success: true,
      message: 'Payment verified successfully',
      data: { orderId: appOrderId, paymentId: razorpayPaymentId },
    });
  } catch (err: any) {
    await client.query('ROLLBACK');
    logger.error('razorpay.verify_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Failed to verify payment' });
  } finally {
    client.release();
  }
});

export default router;
