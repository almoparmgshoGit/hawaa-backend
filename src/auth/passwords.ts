import argon2 from 'argon2';
import { z } from 'zod';

/** argon2id with OWASP-recommended parameters. */
const OPTIONS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string) => argon2.hash(password, OPTIONS);

export async function verifyPassword(hash: string, password: string) {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** Verified against when the account doesn't exist so response time doesn't reveal valid emails. */
let dummyHash: Promise<string> | undefined;
export const dummyVerify = async (password: string) => {
  dummyHash ??= hashPassword('dummy-password-for-timing');
  await verifyPassword(await dummyHash, password);
  return false;
};

const COMMON = ['password', '12345678', 'qwerty', 'hawaa', 'admin', 'letmein', 'welcome', '123456789'];

/** Weak Password Policy: 12–128 chars, letters + digits, not a common/derived password. */
export const strongPassword = z
  .string()
  .min(12, 'كلمة المرور يجب أن تكون 12 حرفاً على الأقل')
  .max(128)
  .refine((p) => /\p{L}/u.test(p) && /\d/.test(p), 'يجب أن تحتوي على حروف وأرقام')
  .refine((p) => !COMMON.some((c) => p.toLowerCase().includes(c)), 'كلمة المرور سهلة التخمين');

/** Expert sign-in password (app): 8–128 chars, letters + digits, not a common one. Matches the app's isStrongPassword. */
export const userPassword = z
  .string()
  .min(8, 'كلمة المرور يجب أن تكون 8 أحرف على الأقل')
  .max(128)
  .refine((p) => /\p{L}/u.test(p) && /\d/.test(p), 'يجب أن تحتوي على حروف وأرقام')
  .refine((p) => !COMMON.some((c) => p.toLowerCase().includes(c)), 'كلمة المرور سهلة التخمين');
