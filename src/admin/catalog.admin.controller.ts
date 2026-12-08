import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import {
  type AdminPrincipal,
  AdminApi,
  ClientInfo,
  CurrentAdmin,
  RequirePermissions,
} from '../common/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { slug, text, uuid } from '../common/schemas.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

const sortOrder = z.number().int().min(0).max(10_000);

const categoryCreate = z.strictObject({
  id: slug,
  nameAr: text(60),
  sortOrder: sortOrder.optional(),
  active: z.boolean().optional(),
  companionsLabel: text(80).nullable().optional(),
  description: text(120).nullable().optional(),
  imageFileId: uuid.nullable().optional(),
  /** عنوان الأصناف، مثلاً "طول الشعر". */
  variantsTitle: text(40).nullable().optional(),
});
const categoryUpdate = categoryCreate.omit({ id: true }).partial();
const categoryOrder = z.strictObject({ ids: z.array(slug).min(1).max(100) });

/** تصنيف داخل القسم — its name becomes the name of every expert service of that type. */
const typeCreate = z.strictObject({ name: text(60, 2), active: z.boolean().optional() });
const typeUpdate = z
  .strictObject({ name: text(60, 2).optional(), active: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
const typeOrder = z.strictObject({ ids: z.array(uuid).min(1).max(100) });
/** Most types one category can have. */
const MAX_TYPES = 50;
const TYPE_SELECT = { id: true, name: true, sortOrder: true, active: true } as const;

/** صنف داخل القسم (مثلاً قصير / متوسط / طويل) — experts price each one, customers pick one when booking. */
const variantCreate = z.strictObject({ name: text(40, 1), active: z.boolean().optional() });
const variantUpdate = z
  .strictObject({ name: text(40, 1).optional(), active: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
const variantOrder = z.strictObject({ ids: z.array(uuid).min(1).max(20) });
/** Most variants one category can have (one price each on the expert's form). */
const MAX_VARIANTS = 10;
const VARIANT_SELECT = { id: true, name: true, sortOrder: true, active: true } as const;

/** خدمة يعرّفها الأدمن — under the category directly (typeId null) or under one of its types. */
const catalogCreate = z.strictObject({ name: text(60, 2), typeId: uuid.nullable().optional(), active: z.boolean().optional() });
const catalogUpdate = z
  .strictObject({ name: text(60, 2).optional(), typeId: uuid.nullable().optional(), active: z.boolean().optional() })
  .refine((b) => Object.keys(b).length > 0, 'nothing to update');
/** Most catalog services one category can have. */
const MAX_CATALOG = 200;
const catalogOrder = z.strictObject({ ids: z.array(uuid).min(1).max(MAX_CATALOG) });
const CATALOG_SELECT = { id: true, name: true, typeId: true, sortOrder: true, active: true } as const;

/** Image ids must point at an admin-uploaded public image (never someone's private file). */
export async function assertAdminImage(tx: Prisma.TransactionClient, fileId: string | null | undefined) {
  if (!fileId) return;
  const ok = await tx.storedFile.count({ where: { id: fileId, kind: 'BANNER' } });
  if (!ok) throw badRequest('invalid_file', 'الصورة غير صالحة');
}

const CATEGORY_SELECT = {
  id: true,
  nameAr: true,
  sortOrder: true,
  active: true,
  companionsLabel: true,
  description: true,
  imageFileId: true,
  variantsTitle: true,
  updatedAt: true,
} as const;

@AdminApi()
@RequirePermissions('CATALOG')
@Controller('admin/categories')
export class AdminCategoriesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Categories with live counts: offered services, experts offering them, bookings (not cancelled) — their types
   * (with how many catalog services each groups) and their catalog services (with how many experts offer each),
   * plus `unlinkedCount`: expert services hidden because they aren't linked to a catalog service yet.
   */
  @Get()
  async list() {
    const [rows, services, experts, bookings, byCatalog, unlinked, byVariant] = await Promise.all([
      this.prisma.category.findMany({
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          ...CATEGORY_SELECT,
          types: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: TYPE_SELECT },
          variants: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: VARIANT_SELECT },
          catalog: { orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: CATALOG_SELECT },
        },
      }),
      this.prisma.expertService.groupBy({ by: ['categoryId'], where: { deletedAt: null, active: true, blockedAt: null }, _count: { _all: true } }),
      this.prisma.expertService.groupBy({ by: ['categoryId', 'expertId'], where: { deletedAt: null, active: true, blockedAt: null } }),
      this.prisma.bookingItem.groupBy({ by: ['categoryId'], where: { booking: { status: { not: 'CANCELLED' } } }, _count: { _all: true } }),
      this.prisma.expertService.groupBy({ by: ['catalogServiceId'], where: { deletedAt: null, catalogServiceId: { not: null } }, _count: { _all: true } }),
      this.prisma.expertService.groupBy({ by: ['categoryId'], where: { deletedAt: null, catalogServiceId: null }, _count: { _all: true } }),
      this.prisma.serviceOption.groupBy({ by: ['variantId'], where: { variantId: { not: null }, service: { deletedAt: null } }, _count: { _all: true } }),
    ]);
    const offers = new Map(byCatalog.map((r) => [r.catalogServiceId, r._count._all]));
    const priced = new Map(byVariant.map((r) => [r.variantId, r._count._all]));
    const count = <T extends { categoryId: string }>(list: T[], id: string, n: (r: T) => number) =>
      list.filter((r) => r.categoryId === id).reduce((s, r) => s + n(r), 0);
    return rows.map((c) => ({
      ...c,
      types: c.types.map((t) => ({ ...t, servicesCount: c.catalog.filter((s) => s.typeId === t.id).length })),
      catalog: c.catalog.map((s) => ({ ...s, offersCount: offers.get(s.id) ?? 0 })),
      variants: c.variants.map((v) => ({ ...v, pricedCount: priced.get(v.id) ?? 0 })),
      unlinkedCount: unlinked.find((u) => u.categoryId === c.id)?._count._all ?? 0,
      servicesCount: count(services, c.id, (r) => r._count._all),
      expertsCount: count(experts, c.id, () => 1),
      bookingsCount: count(bookings, c.id, (r) => r._count._all),
    }));
  }

  /**
   * Catalog view of what experts offer: services grouped by category + name, with the price range
   * (effective price = sale price, or option prices), typical duration, experts and bookings.
   */
  /**
   * الخدمات table: what experts offer, grouped by category + name — price range (sale price, or option prices),
   * typical duration, experts, offers switched on, bookings. Experts name their own services.
   */
  @Get('services')
  async services() {
    const [rows, booked] = await Promise.all([
      this.prisma.expertService.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          categoryId: true,
          name: true,
          durationMinutes: true,
          priceHalalas: true,
          discountHalalas: true,
          active: true,
          blockedAt: true,
          expertId: true,
          options: { select: { priceHalalas: true } },
        },
      }),
      this.prisma.bookingItem.groupBy({ by: ['serviceId'], where: { booking: { status: { not: 'CANCELLED' } } }, _count: { _all: true } }),
    ]);
    const bookingsBy = new Map(booked.map((b) => [b.serviceId, b._count._all]));

    type Group = { categoryId: string; name: string; prices: number[]; minutes: number[]; experts: Set<string>; active: number; total: number; bookings: number };
    const groups = new Map<string, Group>();
    for (const s of rows) {
      const name = s.name.trim();
      const key = `${s.categoryId}|${name}`;
      const g = groups.get(key) ?? { categoryId: s.categoryId, name, prices: [], minutes: [], experts: new Set(), active: 0, total: 0, bookings: 0 };
      g.prices.push(...(s.options.length ? s.options.map((o) => o.priceHalalas) : [s.discountHalalas ?? s.priceHalalas]));
      g.minutes.push(s.durationMinutes);
      g.experts.add(s.expertId);
      g.total += 1;
      if (s.active && !s.blockedAt) g.active += 1;
      g.bookings += bookingsBy.get(s.id) ?? 0;
      groups.set(key, g);
    }

    const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    return [...groups.values()]
      .map((g) => ({
        categoryId: g.categoryId,
        name: g.name,
        minutes: median(g.minutes),
        priceMinHalalas: Math.min(...g.prices),
        priceMaxHalalas: Math.max(...g.prices),
        experts: g.experts.size,
        offers: g.total,
        activeOffers: g.active,
        bookings: g.bookings,
      }))
      .sort((a, b) => b.bookings - a.bookings || a.name.localeCompare(b.name, 'ar'));
  }

  @Post()
  create(@Body({ schema: categoryCreate }) body: z.infer<typeof categoryCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      await assertAdminImage(tx, body.imageFileId);
      const category = await tx.category.create({ data: body, select: CATEGORY_SELECT });
      await this.audit.log(admin, { action: 'category_created', area: 'settings', targetType: 'category', targetId: category.id, ip: client.ip }, tx);
      return category;
    });
  }

  /** Home-screen order: the full list of ids, first = shown first. Declared before ':id'. */
  @Patch('order')
  reorder(@Body({ schema: categoryOrder }) body: z.infer<typeof categoryOrder>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    const ids = [...new Set(body.ids)];
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.category.count({ where: { id: { in: ids } } });
      if (found !== ids.length) throw notFound();
      for (const [i, id] of ids.entries()) await tx.category.update({ where: { id }, data: { sortOrder: i } });
      await this.audit.log(admin, { action: 'categories_reordered', area: 'settings', ip: client.ip }, tx);
      return { ok: true };
    });
  }

  // ── تصنيفات القسم ────────────────────────────────────────────

  @Post(':id/types')
  createType(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: typeCreate }) body: z.infer<typeof typeCreate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.category.count({ where: { id } }))) throw notFound();
      const existing = await tx.categoryType.findMany({ where: { categoryId: id }, select: { name: true, sortOrder: true } });
      if (existing.length >= MAX_TYPES) throw conflict('too_many_types', `الحد الأقصى ${MAX_TYPES} تصنيفاً للقسم`);
      const name = body.name.trim();
      if (existing.some((t) => t.name === name)) throw conflict('type_exists', 'يوجد تصنيف بنفس الاسم في هذا القسم');
      const type = await tx.categoryType.create({
        data: { categoryId: id, name, active: body.active ?? true, sortOrder: Math.max(-1, ...existing.map((t) => t.sortOrder)) + 1 },
        select: TYPE_SELECT,
      });
      await this.audit.log(admin, { action: 'category_type_created', area: 'settings', targetType: 'category_type', targetId: type.id, meta: { categoryId: id, name }, ip: client.ip }, tx);
      return type;
    });
  }

  /** Order of the types: the full list of the category's type ids. Declared before ':id/types/:typeId'. */
  @Patch(':id/types/order')
  reorderTypes(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: typeOrder }) body: z.infer<typeof typeOrder>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const ids = [...new Set(body.ids)];
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.categoryType.count({ where: { id: { in: ids }, categoryId: id } });
      if (found !== ids.length) throw notFound();
      for (const [i, typeId] of ids.entries()) await tx.categoryType.update({ where: { id: typeId }, data: { sortOrder: i } });
      await this.audit.log(admin, { action: 'category_types_reordered', area: 'settings', targetType: 'category', targetId: id, ip: client.ip }, tx);
      return { ok: true };
    });
  }

  /** Rename, or switch on/off (off = the catalog services under it are hidden from customers and can't be picked). */
  @Patch(':id/types/:typeId')
  updateType(
    @Param('id', { schema: slug }) id: string,
    @Param('typeId', { schema: uuid }) typeId: string,
    @Body({ schema: typeUpdate }) body: z.infer<typeof typeUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.categoryType.findFirst({ where: { id: typeId, categoryId: id }, select: TYPE_SELECT });
      if (!prev) throw notFound();
      const name = body.name?.trim();
      if (name && name !== prev.name && (await tx.categoryType.count({ where: { categoryId: id, name } }))) {
        throw conflict('type_exists', 'يوجد تصنيف بنفس الاسم في هذا القسم');
      }
      const type = await tx.categoryType.update({ where: { id: typeId }, data: { ...body, ...(name ? { name } : {}) }, select: TYPE_SELECT });
      await this.audit.log(
        admin,
        { action: 'category_type_updated', area: 'settings', targetType: 'category_type', targetId: typeId, meta: { categoryId: id, from: prev, to: type }, ip: client.ip },
        tx,
      );
      return type;
    });
  }

  /** Only an empty type (move or delete its catalog services first, or switch it off). */
  @Delete(':id/types/:typeId')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteType(
    @Param('id', { schema: slug }) id: string,
    @Param('typeId', { schema: uuid }) typeId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const type = await tx.categoryType.findFirst({ where: { id: typeId, categoryId: id }, select: { name: true } });
      if (!type) throw notFound();
      if (await tx.catalogService.count({ where: { typeId } })) {
        throw conflict('type_in_use', 'في هذا التصنيف خدمات — انقليها أو احذفيها أولاً، أو أوقفي التصنيف');
      }
      await tx.categoryType.delete({ where: { id: typeId } });
      await this.audit.log(admin, { action: 'category_type_deleted', area: 'settings', targetType: 'category_type', targetId: typeId, meta: { categoryId: id, name: type.name }, ip: client.ip }, tx);
    });
  }

  // ── أصناف القسم ──────────────────────────────────────────────

  @Post(':id/variants')
  createVariant(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: variantCreate }) body: z.infer<typeof variantCreate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.category.count({ where: { id } }))) throw notFound();
      const existing = await tx.categoryVariant.findMany({ where: { categoryId: id }, select: { name: true, sortOrder: true } });
      if (existing.length >= MAX_VARIANTS) throw conflict('too_many_variants', `الحد الأقصى ${MAX_VARIANTS} أصناف للقسم`);
      const name = body.name.trim();
      if (existing.some((v) => v.name === name)) throw conflict('variant_exists', 'يوجد صنف بنفس الاسم في هذا القسم');
      const variant = await tx.categoryVariant.create({
        data: { categoryId: id, name, active: body.active ?? true, sortOrder: Math.max(-1, ...existing.map((v) => v.sortOrder)) + 1 },
        select: VARIANT_SELECT,
      });
      await this.audit.log(admin, { action: 'category_variant_created', area: 'settings', targetType: 'category_variant', targetId: variant.id, meta: { categoryId: id, name }, ip: client.ip }, tx);
      return variant;
    });
  }

  /** Order of the variants (as experts price them and customers pick them). Declared before ':id/variants/:variantId'. */
  @Patch(':id/variants/order')
  reorderVariants(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: variantOrder }) body: z.infer<typeof variantOrder>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const ids = [...new Set(body.ids)];
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.categoryVariant.count({ where: { id: { in: ids }, categoryId: id } });
      if (found !== ids.length) throw notFound();
      for (const [i, variantId] of ids.entries()) {
        await tx.categoryVariant.update({ where: { id: variantId }, data: { sortOrder: i } });
        await tx.serviceOption.updateMany({ where: { variantId }, data: { sortOrder: i } });
      }
      await this.audit.log(admin, { action: 'category_variants_reordered', area: 'settings', targetType: 'category', targetId: id, ip: client.ip }, tx);
      return { ok: true };
    });
  }

  /**
   * Rename (every expert price for it is relabelled too), or switch on/off (off = hidden from experts and customers;
   * the prices experts set for it are kept for when it is back on).
   */
  @Patch(':id/variants/:variantId')
  updateVariant(
    @Param('id', { schema: slug }) id: string,
    @Param('variantId', { schema: uuid }) variantId: string,
    @Body({ schema: variantUpdate }) body: z.infer<typeof variantUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.categoryVariant.findFirst({ where: { id: variantId, categoryId: id }, select: VARIANT_SELECT });
      if (!prev) throw notFound();
      const name = body.name?.trim();
      if (name && name !== prev.name && (await tx.categoryVariant.count({ where: { categoryId: id, name } }))) {
        throw conflict('variant_exists', 'يوجد صنف بنفس الاسم في هذا القسم');
      }
      const variant = await tx.categoryVariant.update({ where: { id: variantId }, data: { ...body, ...(name ? { name } : {}) }, select: VARIANT_SELECT });
      if (name && name !== prev.name) await tx.serviceOption.updateMany({ where: { variantId }, data: { label: name } });
      await this.audit.log(
        admin,
        { action: 'category_variant_updated', area: 'settings', targetType: 'category_variant', targetId: variantId, meta: { categoryId: id, from: prev, to: variant }, ip: client.ip },
        tx,
      );
      return variant;
    });
  }

  /** Only one no expert has priced yet (otherwise switch it off — bookings keep its name). */
  @Delete(':id/variants/:variantId')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteVariant(
    @Param('id', { schema: slug }) id: string,
    @Param('variantId', { schema: uuid }) variantId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const variant = await tx.categoryVariant.findFirst({ where: { id: variantId, categoryId: id }, select: { name: true } });
      if (!variant) throw notFound();
      if (await tx.serviceOption.count({ where: { variantId, service: { deletedAt: null } } })) {
        throw conflict('variant_in_use', 'حددت خبيرات أسعاراً لهذا الصنف — أوقفيه بدلاً من حذفه');
      }
      // Prices left on deleted services go with it.
      await tx.serviceOption.deleteMany({ where: { variantId } });
      await tx.categoryVariant.delete({ where: { id: variantId } });
      await this.audit.log(admin, { action: 'category_variant_deleted', area: 'settings', targetType: 'category_variant', targetId: variantId, meta: { categoryId: id, name: variant.name }, ip: client.ip }, tx);
    });
  }

  // ── خدمات القسم (يعرّفها الأدمن) ────────────────────────────

  /** Must be a type of THIS category (or null = directly under it). */
  private async assertTypeOf(tx: Prisma.TransactionClient, categoryId: string, typeId: string | null | undefined) {
    if (typeId && !(await tx.categoryType.count({ where: { id: typeId, categoryId } }))) throw badRequest('invalid_type', 'التصنيف غير موجود في هذا القسم');
  }

  @Post(':id/services')
  createCatalogService(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: catalogCreate }) body: z.infer<typeof catalogCreate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.category.count({ where: { id } }))) throw notFound();
      await this.assertTypeOf(tx, id, body.typeId);
      const existing = await tx.catalogService.findMany({ where: { categoryId: id }, select: { name: true, sortOrder: true } });
      if (existing.length >= MAX_CATALOG) throw conflict('too_many_services', `الحد الأقصى ${MAX_CATALOG} خدمة للقسم`);
      const name = body.name.trim();
      if (existing.some((s) => s.name === name)) throw conflict('service_exists', 'توجد خدمة بنفس الاسم في هذا القسم');
      const service = await tx.catalogService.create({
        data: { categoryId: id, typeId: body.typeId ?? null, name, active: body.active ?? true, sortOrder: Math.max(-1, ...existing.map((s) => s.sortOrder)) + 1 },
        select: CATALOG_SELECT,
      });
      await this.audit.log(admin, { action: 'catalog_service_created', area: 'settings', targetType: 'catalog_service', targetId: service.id, meta: { categoryId: id, name, typeId: service.typeId }, ip: client.ip }, tx);
      return service;
    });
  }

  /** Order of the category's catalog services: the full list of its ids. Declared before ':id/services/:serviceId'. */
  @Patch(':id/services/order')
  reorderCatalog(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: catalogOrder }) body: z.infer<typeof catalogOrder>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    const ids = [...new Set(body.ids)];
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.catalogService.count({ where: { id: { in: ids }, categoryId: id } });
      if (found !== ids.length) throw notFound();
      for (const [i, sid] of ids.entries()) await tx.catalogService.update({ where: { id: sid }, data: { sortOrder: i } });
      await this.audit.log(admin, { action: 'catalog_services_reordered', area: 'settings', targetType: 'category', targetId: id, ip: client.ip }, tx);
      return { ok: true };
    });
  }

  /**
   * Rename (every expert offer of it is renamed too), move to another تصنيف of the category / directly under it
   * (offers follow), or switch on/off (off = its offers are hidden and it can't be picked).
   */
  @Patch(':id/services/:serviceId')
  updateCatalogService(
    @Param('id', { schema: slug }) id: string,
    @Param('serviceId', { schema: uuid }) serviceId: string,
    @Body({ schema: catalogUpdate }) body: z.infer<typeof catalogUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.catalogService.findFirst({ where: { id: serviceId, categoryId: id }, select: CATALOG_SELECT });
      if (!prev) throw notFound();
      await this.assertTypeOf(tx, id, body.typeId);
      const name = body.name?.trim();
      if (name && name !== prev.name && (await tx.catalogService.count({ where: { categoryId: id, name } }))) {
        throw conflict('service_exists', 'توجد خدمة بنفس الاسم في هذا القسم');
      }
      const service = await tx.catalogService.update({ where: { id: serviceId }, data: { ...body, ...(name ? { name } : {}) }, select: CATALOG_SELECT });
      // Experts' offers carry copies of the name and type.
      const copy = {
        ...(name && name !== prev.name ? { name } : {}),
        ...(body.typeId !== undefined && body.typeId !== prev.typeId ? { typeId: body.typeId } : {}),
      };
      if (Object.keys(copy).length) await tx.expertService.updateMany({ where: { catalogServiceId: serviceId }, data: copy });
      await this.audit.log(
        admin,
        { action: 'catalog_service_updated', area: 'settings', targetType: 'catalog_service', targetId: serviceId, meta: { categoryId: id, from: prev, to: service }, ip: client.ip },
        tx,
      );
      return service;
    });
  }

  /** Only one no expert offers (otherwise switch it off — the offers keep their name and history). */
  @Delete(':id/services/:serviceId')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async deleteCatalogService(
    @Param('id', { schema: slug }) id: string,
    @Param('serviceId', { schema: uuid }) serviceId: string,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const service = await tx.catalogService.findFirst({ where: { id: serviceId, categoryId: id }, select: { name: true } });
      if (!service) throw notFound();
      if (await tx.expertService.count({ where: { catalogServiceId: serviceId, deletedAt: null } })) {
        throw conflict('service_in_use', 'تقدّم خبيرات هذه الخدمة — أوقفيها بدلاً من حذفها');
      }
      await tx.catalogService.delete({ where: { id: serviceId } });
      await this.audit.log(admin, { action: 'catalog_service_deleted', area: 'settings', targetType: 'catalog_service', targetId: serviceId, meta: { categoryId: id, name: service.name }, ip: client.ip }, tx);
    });
  }

  @Patch(':id')
  update(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: categoryUpdate }) body: z.infer<typeof categoryUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const prev = await tx.category.findUnique({ where: { id }, select: { nameAr: true } });
      if (!prev) throw notFound();
      await assertAdminImage(tx, body.imageFileId);
      const category = await tx.category.update({ where: { id }, data: body, select: CATEGORY_SELECT });
      // Services priced per variant carry a copy of the heading customers see above the variants.
      if (body.variantsTitle !== undefined) {
        await tx.expertService.updateMany({ where: { categoryId: id, options: { some: { variantId: { not: null } } } }, data: { optionsTitle: body.variantsTitle } });
      }
      await this.audit.log(admin, { action: 'category_updated', area: 'settings', targetType: 'category', targetId: id, meta: body, ip: client.ip }, tx);
      return category;
    });
  }
}
