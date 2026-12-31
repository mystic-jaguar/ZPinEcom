import express from 'express';
import request from 'supertest';

const query = jest.fn();
jest.mock('../db', () => ({ pool: { query: (...a: any[]) => query(...a) } }));

// A fresh module per case, so the one-minute cache does not leak between them.
const ask = async () => {
  let handler: any;
  jest.isolateModules(() => { handler = require('../utils/minVersion').minVersion; });
  const app = express().get('/v', handler);
  await request(app).get('/v').expect(200);
  return (await request(app).get('/v').expect(200)).body.minVersion;
};
beforeEach(() => query.mockReset());

test('returns the stored version, and asks the database once a minute', async () => {
  query.mockResolvedValue({ rows: [{ value: ' 1.0.2 ' }] });
  expect(await ask()).toBe('1.0.2');
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][1]).toEqual(['min_app_version_customer']);
});

test('blocks nobody when there is no row, the value is wrong, or the database fails', async () => {
  query.mockResolvedValue({ rows: [] });
  expect(await ask()).toBeNull();
  query.mockResolvedValue({ rows: [{ value: 'latest' }] });
  expect(await ask()).toBeNull();
  query.mockRejectedValue(new Error('down'));
  expect(await ask()).toBeNull();
});
