import express from 'express';
import request from 'supertest';

// The limits are chosen from NODE_ENV when the module loads.
const env = process.env.NODE_ENV;
let app: express.Express;
beforeAll(() => {
  process.env.NODE_ENV = 'production';
  jest.isolateModules(() => {
    const { globalLimiter, goneLimiter, productListLimiter } = require('../middleware/rateLimits');
    app = express();
    app.set('trust proxy', 'loopback');
    app.use(globalLimiter);
    const ok = (_req: any, res: any) => res.json({});
    for (const p of ['', '/search', '/category/:c', '/shops', '/shops/:id']) app.get(`/api/v1/products${p}`, productListLimiter, ok);
    app.post('/api/v1/products/gone', goneLimiter, ok);
    app.use(ok);
  });
});
afterAll(() => { process.env.NODE_ENV = env; });

const get = (path: string, ip: string) => request(app).get(path).set('X-Forwarded-For', ip);

test('one address gets 300 product list requests a minute, shared by all list routes', async () => {
  const paths = ['/api/v1/products', '/api/v1/products/search?q=a', '/api/v1/products/category/T-Shirts%20%26%20Tops', '/api/v1/products/shops', '/api/v1/products/shops/1'];
  for (let i = 0; i < 300; i++) expect((await get(paths[i % 5], '1.1.1.1')).status).toBe(200);
  expect((await get(paths[0], '1.1.1.1')).status).toBe(429);
  expect((await get(paths[0], '2.2.2.2')).status).toBe(200);
});

test('lists do not use up the overall limit; everything else still does', async () => {
  const left = async (path: string, ip: string) => (await get(path, ip)).headers['ratelimit-remaining'];
  await get('/api/v1/products', '3.3.3.3');
  expect(await left('/api/v1/cart', '3.3.3.3')).toBe('999');
  for (const p of ['/api/v1/products/some-id', '/api/v1/products/nearby', '/api/v1/products/some-id/reviews', '/api/v1/orders']) {
    const before = Number(await left('/api/v1/cart', '3.3.3.3'));
    await get(p, '3.3.3.3');
    expect(Number(await left('/api/v1/cart', '3.3.3.3'))).toBe(before - 2);
  }
  await request(app).post('/api/v1/products').set('X-Forwarded-For', '4.4.4.4');
  expect(await left('/api/v1/cart', '4.4.4.4')).toBe('998');
});

test('600 deleted-product checks a minute per address, and they leave the overall limit alone', async () => {
  const gone = () => request(app).post('/api/v1/products/gone').set('X-Forwarded-For', '5.5.5.5');
  for (let i = 0; i < 600; i++) expect((await gone()).status).toBe(200);
  expect((await gone()).status).toBe(429);
  const other = await get('/api/v1/cart', '5.5.5.5');
  expect([other.status, other.headers['ratelimit-remaining']]).toEqual([200, '999']);
});
