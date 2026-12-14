/**
 * Field groups of a join request that an admin can send back for correction (طلب تعديل).
 * The applicant may then change ONLY the body keys of the requested groups; everything else stays as submitted.
 * Keep in sync with hawaa-admin lib/joinRequests.ts JOIN_FIELDS and hawaa-app services/join.ts.
 */
export const JOIN_FIELDS = ['location', 'pageName', 'experience', 'logo', 'categories', 'serviceCity', 'social', 'certificate'] as const;
export type JoinField = (typeof JOIN_FIELDS)[number];

/** Body keys each group unlocks, and the ones that must be present when it was requested. */
export const JOIN_FIELD_KEYS: Record<JoinField, { keys: readonly string[]; required: readonly string[] }> = {
  // The district (address) is no longer asked for; older app builds may still send it.
  location: { keys: ['cityId', 'address', 'latitude', 'longitude'], required: ['cityId'] },
  pageName: { keys: ['pageName'], required: ['pageName'] },
  experience: { keys: ['experience'], required: ['experience'] },
  logo: { keys: ['logoFileId'], required: ['logoFileId'] },
  categories: { keys: ['categories'], required: ['categories'] },
  // serviceCityId alone (older app builds) is turned into serviceCityIds before this check.
  serviceCity: { keys: ['serviceCityId', 'serviceCityIds'], required: ['serviceCityIds'] },
  social: { keys: ['socialUrl', 'socialUrl2'], required: ['socialUrl'] },
  certificate: { keys: ['certificateFileId'], required: ['certificateFileId'] },
};

export const isJoinField = (s: string): s is JoinField => (JOIN_FIELDS as readonly string[]).includes(s);
