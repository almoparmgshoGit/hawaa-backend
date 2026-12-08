import { randomUUID } from 'node:crypto';

import type { NextFunction, Response } from 'express';

import type { AuthedRequest } from './auth-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * - Request id for log correlation (an incoming X-Request-Id is only reused if it is a UUID — no header injection).
 * - API responses are personal data: never stored by shared caches (Web Cache Deception / Poisoning, Improper Cache-Control).
 */
export function requestContext(req: AuthedRequest, res: Response, next: NextFunction) {
  const incoming = req.get('x-request-id');
  req.requestId = incoming && UUID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Authorization, Origin');
  next();
}
