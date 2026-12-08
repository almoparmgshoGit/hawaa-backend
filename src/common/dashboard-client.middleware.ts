import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import type { NextFunction, Request, Response } from 'express';

import { env } from '../config/env.js';

const key = env.DASHBOARD_PROXY_SECRET ? Buffer.from(env.DASHBOARD_PROXY_SECRET) : null;

/**
 * hawaa-admin runs on its own server and calls this API from there, so without help every admin would share
 * that server's IP (one rate-limit bucket, one login throttle, the server's IP in the audit log).
 * The dashboard sends the admin's real IP in X-Client-IP together with the shared DASHBOARD_PROXY_SECRET;
 * only then is it used as req.ip. Without a valid key the headers are ignored (no IP spoofing from outside).
 */
export function dashboardClient(req: Request, _res: Response, next: NextFunction) {
  const sent = req.get('x-dashboard-key');
  const ip = req.get('x-client-ip')?.trim();
  if (key && sent && ip && isIP(ip)) {
    const given = Buffer.from(sent);
    if (given.length === key.length && timingSafeEqual(given, key)) {
      Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true });
    }
  }
  next();
}
