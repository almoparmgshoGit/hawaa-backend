import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';

export const hmac = (key: string, value: string) => createHmac('sha256', key).update(value).digest('hex');

/** Constant-time string comparison (prevents timing side channels on codes/signatures). */
export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** 256-bit opaque token, URL-safe. */
export const randomToken = () => randomBytes(32).toString('base64url');

/** Uniform random numeric code from a CSPRNG (never Math.random). */
export const randomDigits = (length: number) =>
  Array.from({ length }, () => randomInt(0, 10)).join('');

const dataKey = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');

/** AES-256-GCM, output "iv.tag.ciphertext" (base64). */
export function encrypt(plain: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

export function decrypt(payload: string) {
  const [iv, tag, data] = payload.split('.').map((p) => Buffer.from(p, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', dataKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
