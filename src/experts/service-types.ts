import { badRequest } from '../common/errors.js';
import type { Prisma } from '../generated/prisma/client.js';

type Db = Prisma.TransactionClient;

/**
 * خدمات يعرّفها الأدمن — قسم ← تصنيف (اختياري) ← خدمة. Experts can only offer a catalog service (their own price and
 * duration). Customers see an expert service only while its catalog service is on (and its تصنيف, if any). Older
 * services not linked to one are hidden until the expert picks it.
 */
export const catalogVisible = (): Prisma.ExpertServiceWhereInput => ({
  catalogService: { is: { active: true, OR: [{ typeId: null }, { type: { is: { active: true } } }] } },
});

/** Where a catalog service an expert may pick now: on, in an active category, its type (if any) on. */
const pickable = (anyCategory: boolean): Prisma.CatalogServiceWhereInput => ({
  active: true,
  OR: [{ typeId: null }, { type: { is: { active: true } } }],
  ...(anyCategory ? {} : { category: { active: true } }),
});

/**
 * The catalog service she picked → what her service stores: category, type and name are copied from it.
 * `anyCategory`: admins may use a switched-off category.
 */
export async function resolveCatalogService(db: Db, catalogServiceId: string, opts: { anyCategory?: boolean } = {}) {
  const c = await db.catalogService.findFirst({
    where: { id: catalogServiceId, ...pickable(!!opts.anyCategory) },
    select: { id: true, categoryId: true, typeId: true, name: true },
  });
  if (!c) throw badRequest('invalid_service', 'الخدمة غير متاحة');
  return { catalogServiceId: c.id, categoryId: c.categoryId, typeId: c.typeId, name: c.name };
}

/** A service's options customers see and can book: free-form ones, and the prices of its category's active variants. */
export const liveOptions = (): Prisma.ServiceOptionWhereInput => ({ OR: [{ variantId: null }, { variant: { is: { active: true } } }] });

/**
 * An expert's services in the order the admins set in لوحة التحكم › الخدمات (category › تصنيفات › خدمات): by تصنيف
 * order, then the service's place in the category's list; «خدمات عامة» (no تصنيف) come last, like in the dashboard.
 * Older services without a catalog entry keep their creation order at the end of their group.
 */
export const SERVICE_ORDER: Prisma.ExpertServiceOrderByWithRelationInput[] = [
  { type: { sortOrder: 'asc' } },
  { catalogService: { sortOrder: 'asc' } },
  { createdAt: 'asc' },
];
