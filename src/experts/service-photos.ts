import type { Prisma } from '../generated/prisma/client.js';

/** Only approved work photos reach customers (requirements §10: files reviewed before publishing). */
export const PUBLIC_PHOTO = { status: 'APPROVED' } satisfies Prisma.ServicePhotoWhereInput;

/** معرض الأعمال: only approved portfolio uploads reach customers. */
export const PUBLIC_PORTFOLIO = { kind: 'PORTFOLIO', reviewStatus: 'APPROVED' } satisfies Prisma.StoredFileWhereInput;

/** Photo fields the expert (and admin) see, so the app can show «بانتظار المراجعة» / «مرفوضة». */
export const PHOTO_REVIEW_SELECT = { fileId: true, status: true, rejectReason: true } satisfies Prisma.ServicePhotoSelect;

/**
 * Replaces a service's photo list (order = array order) without losing moderation:
 * a photo already on the service keeps its status (approved stays approved, rejected stays rejected);
 * a new one is PENDING — or APPROVED right away when an admin adds it (`approvedBy`).
 */
export async function syncServicePhotos(
  tx: Prisma.TransactionClient,
  serviceId: string,
  fileIds: string[],
  approvedBy?: string,
) {
  const ids = [...new Set(fileIds)];
  const existing = await tx.servicePhoto.findMany({
    where: { serviceId },
    select: { fileId: true, status: true, rejectReason: true, reviewedAt: true, reviewedById: true, createdAt: true },
  });
  const kept = new Map(existing.map((p) => [p.fileId, p]));
  const now = new Date();
  await tx.servicePhoto.deleteMany({ where: { serviceId } });
  if (!ids.length) return;
  await tx.servicePhoto.createMany({
    data: ids.map((fileId, sortOrder) => {
      const old = kept.get(fileId);
      if (old) {
        const { fileId: _same, ...review } = old;
        return { serviceId, fileId, sortOrder, ...review };
      }
      return approvedBy
        ? { serviceId, fileId, sortOrder, status: 'APPROVED' as const, reviewedAt: now, reviewedById: approvedBy }
        : { serviceId, fileId, sortOrder };
    }),
  });
}
