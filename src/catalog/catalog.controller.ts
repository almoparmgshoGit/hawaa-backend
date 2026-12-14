import { Controller, Get, Module } from '@nestjs/common';

import { GuestApi } from '../common/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Public reference data for the app (no personal data). */
@GuestApi()
@Controller()
export class CatalogController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('cities')
  cities() {
    // Service area = these cities. Aliases let the app recognise the city from her GPS (reverse-geocoded name);
    // districts fill the address picker. The server re-checks the city on POST /bookings.
    return this.prisma.city.findMany({
      where: { enabled: true, region: { enabled: true } },
      orderBy: [{ region: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { nameAr: 'asc' }],
      select: {
        id: true,
        nameAr: true,
        status: true,
        aliases: true,
        region: { select: { id: true, nameAr: true } },
        districts: { orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }], select: { id: true, nameAr: true } },
      },
    });
  }

  @Get('categories')
  categories() {
    return this.prisma.category.findMany({
      where: { active: true },
      orderBy: { sortOrder: 'asc' },
      select: {
        id: true,
        nameAr: true,
        companionsLabel: true,
        imageFileId: true,
        // أصناف القسم (empty = none): every expert service here is priced per variant; customers pick one.
        variantsTitle: true,
        variants: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } },
        // تصنيفات القسم (empty = none): the expert picks one per service; customers filter experts by them.
        types: { where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true, name: true } },
        // Admin-defined services (directly under the category or under an active type) — experts pick one of these.
        catalog: {
          where: { active: true, OR: [{ typeId: null }, { type: { is: { active: true } } }] },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, typeId: true },
        },
      },
    });
  }
}

@Module({ controllers: [CatalogController] })
export class CatalogModule {}
