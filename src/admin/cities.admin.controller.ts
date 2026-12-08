import { randomBytes } from 'node:crypto';

import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';

import { AuditService } from '../common/audit.service.js';
import { type AdminPrincipal, AdminApi, ClientInfo, CurrentAdmin, RequirePermissions } from '../common/auth-context.js';
import { badRequest, conflict, notFound } from '../common/errors.js';
import { slug, text, uuid } from '../common/schemas.js';
import { CityStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

const sortOrder = z.number().int().min(0).max(10_000);
/** Admins add places by NAME only — the id is generated unless a slug is given. */
const newId = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`;
/** Place name: letters, digits, spaces and a few separators. */
const placeName = text(60).refine((v) => /^[\p{L}\p{M}\d ()'\-ـ.،]+$/u.test(v), 'اسم غير صالح');
/** Other names the phone's reverse-geocoding may return (English / alternate spelling). */
const aliases = z.array(text(60)).max(15);
const cleanAliases = (list: string[] | undefined) => (list ? [...new Set(list.map((a) => a.trim()).filter(Boolean))] : undefined);

const regionCreate = z.strictObject({
  id: slug.optional(),
  nameAr: placeName,
  sortOrder: sortOrder.optional(),
  enabled: z.boolean().optional(),
});
const regionUpdate = regionCreate.omit({ id: true }).partial();

const cityCreate = z.strictObject({
  id: slug.optional(),
  regionId: slug,
  nameAr: placeName,
  aliases: aliases.optional(),
  status: z.enum(CityStatus).optional(),
  enabled: z.boolean().optional(),
  sortOrder: sortOrder.optional(),
});
const cityUpdate = cityCreate.omit({ id: true }).partial();

/** Several districts at once (one per line in the dashboard); names already in the city are skipped. */
const districtsAdd = z.strictObject({ names: z.array(placeName).min(1).max(200) });
const districtUpdate = z.strictObject({ nameAr: placeName });

/**
 * المناطق → المدن → الأحياء, all by name (no coordinates). Service area = the enabled cities of enabled
 * regions; districts are the address picker list — a district not listed is still accepted inside the city.
 */
@AdminApi()
@RequirePermissions('CITIES')
@Controller('admin')
export class AdminCitiesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('regions')
  async regions() {
    const rows = await this.prisma.region.findMany({
      orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }],
      select: { id: true, nameAr: true, sortOrder: true, enabled: true, _count: { select: { cities: true } } },
    });
    return rows.map(({ _count, ...r }) => ({ ...r, cities: _count.cities }));
  }

  @Post('regions')
  createRegion(@Body({ schema: regionCreate }) body: z.infer<typeof regionCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      if (await tx.region.count({ where: { nameAr: body.nameAr } })) throw conflict('region_exists', 'المنطقة موجودة بالفعل');
      const region = await tx.region.create({ data: { ...body, id: body.id ?? newId('r') } });
      await this.audit.log(admin, { action: 'region_created', area: 'cities', targetType: 'region', targetId: region.id, meta: { nameAr: region.nameAr }, ip: client.ip }, tx);
      return region;
    });
  }

  @Patch('regions/:id')
  updateRegion(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: regionUpdate }) body: z.infer<typeof regionUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.region.count({ where: { id } }))) throw notFound();
      const region = await tx.region.update({ where: { id }, data: body });
      await this.audit.log(admin, { action: 'region_updated', area: 'cities', targetType: 'region', targetId: id, meta: body, ip: client.ip }, tx);
      return region;
    });
  }

  @Get('cities')
  async list() {
    const cities = await this.prisma.city.findMany({
      orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }],
      select: {
        id: true,
        regionId: true,
        nameAr: true,
        aliases: true,
        status: true,
        enabled: true,
        sortOrder: true,
        region: { select: { nameAr: true, enabled: true } },
        districts: { orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }], select: { id: true, nameAr: true } },
        _count: { select: { experts: true, users: true, bookings: true } },
      },
    });
    return cities.map(({ _count, ...c }) => ({ ...c, experts: _count.experts, customers: _count.users, bookings: _count.bookings }));
  }

  @Post('cities')
  create(@Body({ schema: cityCreate }) body: z.infer<typeof cityCreate>, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.region.count({ where: { id: body.regionId } }))) throw badRequest('invalid_region', 'المنطقة غير موجودة');
      if (await tx.city.count({ where: { regionId: body.regionId, nameAr: body.nameAr } })) throw conflict('city_exists', 'المدينة موجودة في هذه المنطقة');
      const city = await tx.city.create({ data: { ...body, id: body.id ?? newId('c'), aliases: cleanAliases(body.aliases) } });
      await this.audit.log(admin, { action: 'city_created', area: 'cities', targetType: 'city', targetId: city.id, meta: { nameAr: city.nameAr }, ip: client.ip }, tx);
      return city;
    });
  }

  @Patch('cities/:id')
  update(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: cityUpdate }) body: z.infer<typeof cityUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.city.count({ where: { id } }))) throw notFound();
      if (body.regionId && !(await tx.region.count({ where: { id: body.regionId } }))) throw badRequest('invalid_region', 'المنطقة غير موجودة');
      const city = await tx.city.update({ where: { id }, data: { ...body, aliases: cleanAliases(body.aliases) } });
      await this.audit.log(admin, { action: 'city_updated', area: 'cities', targetType: 'city', targetId: id, meta: body, ip: client.ip }, tx);
      return city;
    });
  }

  @Post('cities/:id/districts')
  addDistricts(
    @Param('id', { schema: slug }) id: string,
    @Body({ schema: districtsAdd }) body: z.infer<typeof districtsAdd>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.city.count({ where: { id } }))) throw notFound();
      const names = [...new Set(body.names)];
      const base = await tx.district.count({ where: { cityId: id } });
      const added = await tx.district.createMany({
        data: names.map((nameAr, i) => ({ cityId: id, nameAr, sortOrder: base + i })),
        skipDuplicates: true,
      });
      await this.audit.log(admin, { action: 'districts_added', area: 'cities', targetType: 'city', targetId: id, meta: { names }, ip: client.ip }, tx);
      return { added: added.count, skipped: names.length - added.count };
    });
  }

  @Patch('districts/:id')
  updateDistrict(
    @Param('id', { schema: uuid }) id: string,
    @Body({ schema: districtUpdate }) body: z.infer<typeof districtUpdate>,
    @CurrentAdmin() admin: AdminPrincipal,
    @ClientInfo() client: ClientInfo,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const d = await tx.district.findUnique({ where: { id } });
      if (!d) throw notFound();
      const updated = await tx.district.update({ where: { id }, data: { nameAr: body.nameAr } });
      await this.audit.log(admin, { action: 'district_updated', area: 'cities', targetType: 'city', targetId: d.cityId, meta: { from: d.nameAr, to: body.nameAr }, ip: client.ip }, tx);
      return updated;
    });
  }

  /** Past bookings keep the district NAME (text), so removing it from the list changes no history. */
  @Delete('districts/:id')
  @RequirePermissions('DELETE_DATA')
  @HttpCode(204)
  async removeDistrict(@Param('id', { schema: uuid }) id: string, @CurrentAdmin() admin: AdminPrincipal, @ClientInfo() client: ClientInfo) {
    await this.prisma.$transaction(async (tx) => {
      const d = await tx.district.findUnique({ where: { id } });
      if (!d) throw notFound();
      await tx.district.delete({ where: { id } });
      await this.audit.log(admin, { action: 'district_removed', area: 'cities', targetType: 'city', targetId: d.cityId, meta: { nameAr: d.nameAr }, ip: client.ip }, tx);
    });
  }
}
