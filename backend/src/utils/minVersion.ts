import type { Request, Response } from 'express';
import { pool } from '../db';
import { logger } from './logger';

/**
 * The oldest app version still allowed to run: older installs show "Please update".
 * One `platform_settings` row, `min_app_version_customer`, value like `1.0.2`. No row = nobody is blocked.
 * Fails OPEN: an unreadable or malformed value must never lock every customer out.
 * Same route in the seller and delivery backends, each with its own key.
 */
const KEY = 'min_app_version_customer';
let cache: { value: string | null; at: number } | null = null;

export async function minVersion(_req: Request, res: Response) {
  if (!cache || Date.now() - cache.at > 60_000) {
    let value: string | null = null;
    try {
      const { rows } = await pool.query('SELECT value FROM platform_settings WHERE key = $1', [KEY]);
      const v = String(rows[0]?.value ?? '').trim();
      if (/^\d{1,4}(\.\d{1,4}){0,2}$/.test(v)) value = v;
      else if (v) logger.warn('min_version.malformed', { key: KEY });
    } catch (err: any) {
      logger.warn('min_version.read_failed', { error: err.message });
    }
    cache = { value, at: Date.now() };
  }
  res.json({ minVersion: cache.value });
}
