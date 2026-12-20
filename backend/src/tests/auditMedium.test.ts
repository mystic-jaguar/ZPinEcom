/**
 * Audit 2026-12-20 MEDIUM fixes: E-N5, E-N6, E-N7, E-N8, W-N8 (coupon valid_from),
 * W-N7/V-N4 (restock keeps a seller's off switch).
 */
import crypto from 'crypto';
import request from 'supertest';
import app from './setup/app';
import { bearerHeader, makeAccessToken, makeSellerToken } from './setup/helpers';

const rzpFetch = jest.fn();
const rzpRefund = jest.fn();
jest.mock('razorpay', () => jest.fn().mockImplementation(() => ({
  orders: { fetch: rzpFetch, all: jest.fn().mockResolvedValue({ items: [] }) },
  payments: { refund: rzpRefund },
})));

jest.mock('../db', () => {
  const mockQuery = jest.fn();
  const mockClient = { query: mockQuery, release: jest.fn() };
  return {
    pool: { query: mockQuery, connect: jest.fn().mockResolvedValue(mockClient) },
    __mockQuery: mockQuery,
  };
});
jest.mock('../utils/settlePayment', () => ({
  ...jest.requireActual('../utils/settlePayment'),
  findPaidRazorpayPayment: jest.fn().mockResolvedValue(null),
}));
jest.mock('../utils/redis', () => ({
  cacheGet: jest.fn().mockResolvedValue(null),
  cacheSet: jest.fn().mockResolvedValue(undefined),
  cacheDel: jest.fn().mockResolvedValue(undefined),
  cacheDelPattern: jest.fn().mockResolvedValue(undefined),
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock('../utils/mailer', () => ({ sendOTPEmail: jest.fn().mockResolvedValue(undefined) }));

import { findDuplicateCheckout } from '../routes/orders';

const db = () => require('../db').__mockQuery as jest.Mock;
type Call = { sql: string; params: any[] };

/** Answer queries by SQL shape; `rules` is [regex, rows] checked in order. */
function mockSql(rules: Array<[RegExp, any[]]>): Call[] {
  const calls: Call[] = [];
  db().mockImplementation((sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    const hit = rules.find(([re]) => re.test(sql));
    return Promise.resolve({ rows: hit ? hit[1] : [], rowCount: hit ? hit[1].length : 0 });
  });
  return calls;
}

beforeAll(() => {
  process.env.RAZORPAY_KEY_ID = 'k';
  process.env.RAZORPAY_KEY_SECRET = 'test-rzp-secret';
});
beforeEach(() => { db().mockReset(); rzpFetch.mockReset(); rzpRefund.mockReset(); });

const cust = bearerHeader(makeAccessToken('USR0001'));

// ─── E-N5 ───────────────────────────────────────────────────────────────────
describe('seller /delivery-return (E-N5)', () => {
  const order = (delivery_status: string) => ({
    id: 'ORD1', order_number: 'ZP-ORD1', status: 'delivery_failed', delivery_status,
    user_id: 'USR0001', seller_id: 'SLR0001', delivery_type: 'standard',
    payment_status: 'pending', payment_method: 'cod', final_amount: '100', total_amount: '100',
  });

  it('refuses while the partner has not started the return leg', async () => {
    const calls = mockSql([[/FOR UPDATE/, [order('failed')]]]);
    const res = await request(app).patch('/api/v1/orders/ORD1/delivery-return').set(bearerHeader(makeSellerToken('SLR0001')));
    expect(res.status).toBe(409);
    expect(calls.some((c) => /UPDATE products/.test(c.sql))).toBe(false);
  });

  it('confirms once the parcel is on its way back', async () => {
    mockSql([[/FOR UPDATE/, [order('returned')]]]);
    const res = await request(app).patch('/api/v1/orders/ORD1/delivery-return').set(bearerHeader(makeSellerToken('SLR0001')));
    expect(res.status).toBe(200);
  });
});

// ─── W-N7 / V-N4 ────────────────────────────────────────────────────────────
describe('restockLine keeps the seller off switch (W-N7)', () => {
  it('only flips in_stock back on when stock had run out', async () => {
    const calls = mockSql([[/FOR UPDATE/, [{
      id: 'ORD1', order_number: 'ZP-ORD1', status: 'delivery_failed', delivery_status: 'returned',
      user_id: 'USR0001', seller_id: 'SLR0001', payment_status: 'pending', payment_method: 'cod',
    }]], [/FROM "order_items"/, [{ id: 'I1', product_id: 'P1', quantity: 1, variant: null }]]]);
    await request(app).patch('/api/v1/orders/ORD1/delivery-return').set(bearerHeader(makeSellerToken('SLR0001')));
    const restock = calls.find((c) => /UPDATE products/.test(c.sql))!;
    expect(restock.sql).toMatch(/in_stock = CASE WHEN quantity <= 0 THEN true ELSE in_stock END/);
    expect(restock.sql).not.toMatch(/in_stock = true,/);
  });
});

// ─── E-N6 ───────────────────────────────────────────────────────────────────
describe('Razorpay against a closed checkout (E-N6)', () => {
  const sign = (o: string, p: string) =>
    crypto.createHmac('sha256', 'test-rzp-secret').update(`${o}|${p}`).digest('hex');
  const verifyBody = { razorpayOrderId: 'or_1', razorpayPaymentId: 'pay_1', razorpaySignature: sign('or_1', 'pay_1'), appOrderId: 'ORD1' };
  const cancelled = {
    id: 'ORD1', group_id: 'ORD1', status: 'cancelled', payment_status: 'pending', payment_id: null,
    final_amount: '500', payment_method: 'razorpay', delivery_type: 'standard', delivery_fee: '0', is_trial: false,
  };

  it('create-order refuses a cancelled checkout', async () => {
    mockSql([[/FROM "orders"/, [cancelled]]]);
    const res = await request(app).post('/api/v1/razorpay/create-order').set(cust).send({ orderId: 'ORD1' });
    expect(res.status).toBe(409);
  });

  it('verify refunds a capture that arrived after cancel and records it', async () => {
    rzpFetch.mockResolvedValue({ receipt: 'ORD1', amount: 50000, status: 'paid' });
    rzpRefund.mockResolvedValue({ id: 'rfnd_1' });
    const calls = mockSql([[/FOR UPDATE/, [cancelled]]]);
    const res = await request(app).post('/api/v1/razorpay/verify').set(cust).send(verifyBody);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ORDER_NOT_PAYABLE');
    expect(rzpRefund).toHaveBeenCalledWith('pay_1', expect.objectContaining({ amount: 50000 }));
    const upd = calls.find((c) => /SET payment_id = \$2, payment_status = \$3/.test(c.sql))!;
    expect(upd.params).toEqual(['ORD1', 'pay_1', 'refunded']);
    expect(calls.some((c) => /INSERT INTO settlements/.test(c.sql))).toBe(false);
    expect(calls.some((c) => c.sql === 'COMMIT')).toBe(true);
  });

  it('verify raises the order:<id> claim when the gateway refund fails', async () => {
    rzpFetch.mockResolvedValue({ receipt: 'ORD1', amount: 50000, status: 'paid' });
    rzpRefund.mockRejectedValue(new Error('gateway down'));
    const calls = mockSql([[/FOR UPDATE/, [cancelled]]]);
    const res = await request(app).post('/api/v1/razorpay/verify').set(cust).send(verifyBody);
    expect(res.status).toBe(409);
    const claim = calls.find((c) => /INSERT INTO settlements/.test(c.sql))!;
    expect(claim.params).toEqual(['order:ORD1', 'USR0001', '500.00']);
    const upd = calls.find((c) => /SET payment_id = \$2, payment_status = \$3/.test(c.sql))!;
    expect(upd.params[2]).toBe('paid');
  });

  it('a retried verify on an already-handled capture neither refunds nor claims again', async () => {
    const calls = mockSql([[/FOR UPDATE/, [{ ...cancelled, payment_id: 'pay_1', payment_status: 'paid' }]]]);
    const res = await request(app).post('/api/v1/razorpay/verify').set(cust).send(verifyBody);
    expect(res.status).toBe(409);
    expect(rzpRefund).not.toHaveBeenCalled();
    expect(calls.some((c) => /INSERT INTO settlements/.test(c.sql))).toBe(false);
  });

  it('verify refunds a capture whose checkout row is gone, only if it is this user\'s', async () => {
    rzpFetch.mockResolvedValue({ receipt: 'ORD1', amount: 50000, status: 'paid', notes: { user_id: 'USR0001' } });
    rzpRefund.mockResolvedValue({});
    mockSql([]);
    const res = await request(app).post('/api/v1/razorpay/verify').set(cust).send(verifyBody);
    expect(res.status).toBe(404);
    expect(rzpRefund).toHaveBeenCalledWith('pay_1', expect.objectContaining({ amount: 50000 }));

    rzpRefund.mockReset();
    rzpFetch.mockResolvedValue({ receipt: 'ORD1', amount: 50000, status: 'paid', notes: { user_id: 'SOMEONE_ELSE' } });
    await request(app).post('/api/v1/razorpay/verify').set(cust).send(verifyBody);
    expect(rzpRefund).not.toHaveBeenCalled();
  });
});

// ─── E-N7 ───────────────────────────────────────────────────────────────────
describe('signup username / login precedence (E-N7)', () => {
  it('rejects a username that could shadow an email', async () => {
    mockSql([]);
    const res = await request(app).post('/api/v1/auth/signup').send({
      name: 'Test User', email: 'new@example.com', password: 'Str0ng!Pass', userName: 'victim@example.com',
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Username/);
  });

  it('login prefers the email match over a username match', async () => {
    const calls = mockSql([]);
    await request(app).post('/api/v1/auth/login').send({ email: 'a@example.com', password: 'x' });
    const q = calls.find((c) => /user_name = \$2/.test(c.sql))!;
    expect(q.sql).toMatch(/ORDER BY \(email = ANY\(\$1::text\[\]\)\) DESC LIMIT 1/);
  });
});

// ─── E-N8 ───────────────────────────────────────────────────────────────────
describe('double-submit checkout (E-N8)', () => {
  const cart = [{ product_id: 'P1', variant: 'M', quantity: 2 }, { product_id: 'P2', variant: null, quantity: 1 }];
  const client = () => ({ query: db() });
  const recent = (lines: any[], final_amount = '700') => [{
    id: 'ORD1', group_id: 'ORD1', final_amount, status: 'pending',
    lines: lines.map((l) => ({ p: l.product_id, v: l.variant, q: l.quantity })),
  }];

  it('returns the first order for the same lines and total', async () => {
    mockSql([[/FROM "orders" o/, recent([...cart].reverse())]]);
    const dup = await findDuplicateCheckout(client(), 'USR0001', cart, 700);
    expect(dup.order).toMatchObject({ id: 'ORD1', orderNumber: 'ZP-ORD1', finalAmount: 700, groupId: 'ORD1' });
  });

  it('a different total or different lines is a new order', async () => {
    mockSql([[/FROM "orders" o/, recent(cart, '650')]]);
    expect(await findDuplicateCheckout(client(), 'USR0001', cart, 700)).toBeNull();
    mockSql([[/FROM "orders" o/, recent([cart[0]])]]);
    expect(await findDuplicateCheckout(client(), 'USR0001', cart, 700)).toBeNull();
  });

  it('POST /orders serialises per user and hands back the duplicate', async () => {
    const cartRows = [{ id: 'C1', product_id: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', quantity: 1, price: '1000', product_name: 'Shirt', seller_id: 'SLR0001', variant: null }];
    const calls = mockSql([
      [/FROM\s+"cart_items"\s+ci/i, cartRows],
      [/FROM\s+"addresses"/i, [{ id: 'ADR1', user_id: 'USR0001', city: 'Pune', pincode: '411001', name: 'T', phone: '9876543210' }]],
      [/seller_business_details/, [{ id: 'SLR0001', pincode: '411001' }]],
      [/FROM "orders" o/, [{ id: 'ORD1', group_id: 'ORD1', final_amount: '1427', status: 'pending',
        lines: [{ p: cartRows[0].product_id, v: null, q: 1 }] }]],
    ]);
    const res = await request(app).post('/api/v1/orders').set(cust).send({ shippingAddressId: 'ADR1', paymentMethod: 'cod' });
    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    expect(res.body.data.order.id).toBe('ORD1');
    expect(calls.some((c) => /pg_advisory_xact_lock/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /INSERT INTO\s+"orders"/i.test(c.sql))).toBe(false);
  });
});

// ─── W-N8 ───────────────────────────────────────────────────────────────────
describe('coupon valid_from (W-N8)', () => {
  it('validate only accepts started coupons', async () => {
    const calls = mockSql([]);
    await request(app).post('/api/v1/coupons/validate').set(cust).send({ code: 'X', orderTotal: 100 });
    expect(calls[calls.length - 1].sql).toMatch(/valid_from IS NULL OR valid_from <= NOW\(\)/);
  });

  it('the public list hides a coupon that has not started', async () => {
    const future = new Date(Date.now() + 86400000).toISOString();
    mockSql([[/FROM coupons/, [
      { id: '1', code: 'SOON', discount_value: 10, min_order_amount: 0, valid_from: future, valid_until: null, usage_limit: null, usage_count: 0 },
      { id: '2', code: 'NOW', discount_value: 10, min_order_amount: 0, valid_from: null, valid_until: null, usage_limit: null, usage_count: 0 },
    ]]]);
    const res = await request(app).get('/api/v1/coupons');
    expect(res.body.data.map((c: any) => c.code)).toEqual(['NOW']);
  });
});
