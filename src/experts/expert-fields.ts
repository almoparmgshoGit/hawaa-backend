import { z } from 'zod';

import { slug } from '../common/schemas.js';

/** "0 سنة" … "20 سنة", "أكثر من 20 سنة" — mirrored in hawaa-app state/join.tsx and hawaa-admin lib/expertOptions.ts. */
const yearsLabel = (n: number) => `${n} ${n >= 3 && n <= 10 ? 'سنوات' : 'سنة'}`;
export const EXPERIENCE = [...Array.from({ length: 21 }, (_, n) => yearsLabel(n)), 'أكثر من 20 سنة'];
/** The old ranges stay valid: existing profiles/requests and older app builds still send them. */
const LEGACY_EXPERIENCE = ['أقل من سنة', '1 - 3 سنوات', '3 - 5 سنوات', '5 - 10 سنوات', 'أكثر من 10 سنوات'];
export const experienceYears = z.enum([...EXPERIENCE, ...LEGACY_EXPERIENCE] as [string, ...string[]]);

/** The cities an expert serves (1–20, distinct). The first one is her primary city (serviceCityId). */
export const serviceCityIds = z.array(slug).min(1).max(20);
/** serviceCityIds + the primary serviceCityId kept in step with it. */
export const cityFields = (ids: string[]) => {
  const unique = [...new Set(ids)];
  return { serviceCityIds: unique, serviceCityId: unique[0] };
};
