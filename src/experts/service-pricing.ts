import { badRequest } from '../common/errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { liveOptions } from './service-types.js';

type Db = Prisma.TransactionClient;

export type VariantPriceInput = { variantId: string; priceHalalas: number };
export type OptionInput = { label: string; description?: string; priceHalalas: number };

/** What a service stores when its category has أصناف: one option per active variant + the derived price fields. */
export type VariantPricing = {
  options: { label: string; variantId: string; priceHalalas: number; sortOrder: number }[];
  fields: { priceHalalas: number; discountHalalas: null; priceFrom: boolean; optionsTitle: string | null };
};

/**
 * أصناف القسم → how a service is priced. In a category with active variants every one of them gets a price
 * (variantPrices — the same number for all = one price): options = the variants, price = the lowest, "يبدأ من" when
 * they differ, no sale price (the customer pays the picked variant's price). Elsewhere variantPrices is refused.
 * `required`: the pricing must be (re)given — a new service, a move to another category, or a price edit.
 * Returns undefined when the category has no variants, or nothing about the price changes.
 * Shared by the expert app (expert-self.service) and the dashboard (experts.admin.controller).
 */
export async function variantPricing(
  db: Db,
  categoryId: string,
  variantPrices: VariantPriceInput[] | undefined,
  required: boolean,
): Promise<VariantPricing | undefined> {
  const cat = await db.category.findUnique({
    where: { id: categoryId },
    select: { variantsTitle: true, variants: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } } },
  });
  const variants = cat?.variants ?? [];
  if (!variants.length) {
    if (variantPrices) throw badRequest('variants_not_allowed', 'هذا القسم ليس له أصناف');
    return undefined;
  }
  if (!variantPrices) {
    if (required) throw badRequest('variant_prices_required', 'حددي سعر كل صنف من أصناف القسم');
    return undefined;
  }
  const given = new Map(variantPrices.map((v) => [v.variantId, v.priceHalalas]));
  if (given.size !== variantPrices.length || given.size !== variants.length || variants.some((v) => !given.has(v.id))) {
    throw badRequest('variant_prices_mismatch', 'حددي سعراً لكل صنف من أصناف القسم');
  }
  const prices = variants.map((v) => given.get(v.id)!);
  return {
    options: variants.map((v, i) => ({ label: v.name, variantId: v.id, priceHalalas: prices[i], sortOrder: i })),
    fields: { priceHalalas: Math.min(...prices), discountHalalas: null, priceFrom: new Set(prices).size > 1, optionsTitle: cat!.variantsTitle },
  };
}

/** Did this edit touch the price (so a category with variants needs its variant prices)? */
export const touchesPrice = (body: { priceHalalas?: unknown; discountHalalas?: unknown; priceFrom?: unknown; optionsTitle?: unknown; options?: unknown }) =>
  [body.priceHalalas, body.discountHalalas, body.priceFrom, body.optionsTitle, body.options].some((v) => v !== undefined);

/**
 * Rewrites a service's options after an edit. Variant prices replace the live ones (prices of variants an admin
 * switched off are kept for when they're back, unless the service moved category); free-form options replace the
 * list; a move out of a category with variants drops its variant prices. Returns extra fields to store (the "يبدأ
 * من" flag and heading go when no option is left).
 */
export async function writeServiceOptions(
  db: Db,
  serviceId: string,
  p: { variant?: VariantPricing; options?: OptionInput[]; moved: boolean },
): Promise<{ priceFrom: false; optionsTitle: null } | undefined> {
  if (p.variant) {
    await db.serviceOption.deleteMany({ where: { serviceId, ...(p.moved ? {} : liveOptions()) } });
    await db.serviceOption.createMany({ data: p.variant.options.map((o) => ({ ...o, serviceId })) });
    return undefined;
  }
  if (p.options) {
    await db.serviceOption.deleteMany({ where: { serviceId } });
    await db.serviceOption.createMany({ data: p.options.map((o, i) => ({ ...o, serviceId, sortOrder: i })) });
    return undefined;
  }
  if (p.moved) {
    const dropped = await db.serviceOption.deleteMany({ where: { serviceId, variantId: { not: null } } });
    if (dropped.count && !(await db.serviceOption.count({ where: { serviceId } }))) return { priceFrom: false, optionsTitle: null };
  }
  return undefined;
}
