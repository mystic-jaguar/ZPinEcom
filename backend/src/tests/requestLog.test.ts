import express from 'express';
import request from 'supertest';
import { clientLog, clientLogLimiter, requestLogger } from '../middleware/requestLogger';
import { logger } from '../utils/logger';

const app = express();
app.use(express.json());
app.use(requestLogger);
const shop = express.Router();
shop.get('/:id', (req: any, res: any) => { req.userId = 'U1'; res.status(500).json({ message: 'column "x" does not exist for a@b.com' }); });
app.use('/api/orders', shop);
app.post('/client-log', clientLogLimiter, clientLog);

let spy: jest.SpyInstance;
beforeEach(() => { spy = jest.spyOn(logger, 'error').mockImplementation(() => {}); });
afterEach(() => spy.mockRestore());

test('a 500 is logged with its full path, the user and the reason, without the query string', async () => {
  await request(app).get('/api/orders/42?token=secret');
  expect(spy).toHaveBeenCalledWith('request.error', expect.objectContaining({
    path: '/api/orders/42', status: 500, userId: 'U1', reason: 'column "x" does not exist for [email]',
  }));
});

test('a crash report is cut to length and scrubbed, and unknown fields are dropped', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.abc-DEF_1';
  await request(app).post('/client-log')
    .send({ message: `otp 123456 for a@b.com ${jwt}`, stack: 's'.repeat(9000), password: 'hunter2' }).expect(204);
  const [event, data] = spy.mock.calls[0] as any;
  expect(event).toBe('client.error');
  expect(data.message).toBe('otp [number] for [email] [token]');
  expect(data.stack).toHaveLength(4000);
  expect(data).not.toHaveProperty('password');
  await request(app).post('/client-log').send({ message: { a: 1 } }).expect(204);
});

test('the open endpoint is rate limited', async () => {
  let status = 0;
  for (let i = 0; i < 31; i++) status = (await request(app).post('/client-log').send({ message: 'x' })).status;
  expect(status).toBe(429);
});
