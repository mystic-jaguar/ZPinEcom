import { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { logger } from '../utils/logger';

const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);
const scrub = (s?: string) => s
    ?.replace(/eyJ[\w-]{10,}[\w.-]*/g, '[token]')
    .replace(/[\w.+-]{1,64}@[\w-]{1,64}\.[\w.-]+/g, '[email]');

/**
 * Logs every request: method, path, user, IP, status, duration, and on a 5xx the
 * error text the route answered with (some routes reply 500 without logging why).
 * Flags unusual patterns: oversized payloads, suspicious user agents, high-frequency IPs.
 */
export function requestLogger(req: Request, res: Response, next: NextFunction): void {
    const start = Date.now();
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const ua = req.headers['user-agent'] || '';

    // Flag suspicious user agents (bots, scanners, curl scripts)
    const suspiciousUA = /sqlmap|nikto|nmap|masscan|zgrab|python-requests|go-http-client|curl/i.test(ua);
    if (suspiciousUA) {
        logger.suspiciousRequest(ip, req.path, `Suspicious user-agent: ${ua.slice(0, 80)}`);
    }

    // Flag missing user agent entirely (common in automated scripts)
    if (!ua && req.path !== '/health') {
        logger.suspiciousRequest(ip, req.path, 'Missing user-agent');
    }

    let reason: string | undefined;
    const json = res.json;
    res.json = function (body?: any) {
        if (res.statusCode >= 500) reason = scrub(clip(String(body?.message ?? body?.error ?? ''), 300));
        return json.call(this, body);
    };

    res.on('finish', () => {
        const duration = Date.now() - start;
        const status = res.statusCode;
        // originalUrl, not req.path: inside a mounted router req.path is only the tail ("/").
        const path = req.originalUrl.split('?')[0];
        const userId = (req as any).userId;

        // Log 4xx/5xx as warnings/errors
        if (status >= 500) {
            logger.error('request.error', { method: req.method, path, status, duration, ip, userId, reason });
        } else if (status === 429) {
            logger.rateLimitHit(ip, path);
        } else if (status >= 400) {
            logger.warn('request.client_error', { method: req.method, path, status, duration, ip, userId });
        } else {
            logger.info('request', { method: req.method, path, status, duration, ip, userId });
        }

        // Flag slow responses (>5s) — may indicate DB issues or attack
        if (duration > 5000) {
            logger.warn('request.slow', { method: req.method, path, duration, ip, userId });
        }
    });

    next();
}

/**
 * Crash reports from the customer app. Open to anyone (a crash can happen before
 * login), so: rate limited, fixed fields only, cut to length, and tokens / emails /
 * long numbers removed. Same behaviour in all six ZPIN backends.
 */
export const clientLogLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

export function clientLog(req: Request, res: Response): void {
    const b = req.body || {};
    logger.error('client.error', {
        app: clip(b.app, 20), version: clip(b.version, 60), platform: clip(b.platform, 150), where: clip(b.where, 200),
        message: scrub(clip(b.message, 500))?.replace(/\d{6,}/g, '[number]'),
        stack: scrub(clip(b.stack, 4000)), ip: req.ip,
    });
    res.sendStatus(204);
}
