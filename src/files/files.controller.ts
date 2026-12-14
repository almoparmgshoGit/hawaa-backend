import { Controller, Get, Param, Post, Query, Res, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { z } from 'zod';

import { limits } from '../config/env.js';
import {
  type AdminPrincipal,
  AdminApi,
  CurrentAdmin,
  CurrentUser,
  Public,
  RequirePermissions,
  type UserPrincipal,
} from '../common/auth-context.js';
import { forbidden } from '../common/errors.js';
import { uuid } from '../common/schemas.js';
import { FilesService, type UploadedBlob } from './files.service.js';
import type { AdminPermission } from '../generated/prisma/enums.js';

/** Admin holds at least one of these permissions. */
const hasAny = (admin: AdminPrincipal, perms: AdminPermission[]) => perms.some((p) => admin.permissions.includes(p));

/** In memory (≤ 5 MB), one file, no extra fields — multipart abuse is cut off by the parser (Unrestricted File Upload). */
export const uploadOne = FileInterceptor('file', {
  limits: { fileSize: limits.uploadMaxBytes, files: 1, fields: 2, parts: 3, fieldNameSize: 50, headerPairs: 50 },
});

const appKind = z.strictObject({ kind: z.enum(['AVATAR', 'SERVICE_PHOTO', 'PORTFOLIO', 'CERTIFICATE']) });

function send(res: Response, file: Awaited<ReturnType<FilesService['open']>>) {
  const isPdf = file.mime === 'application/pdf';
  res.setHeader('Cache-Control', file.isPublic ? 'public, max-age=86400, immutable' : 'private, no-store');
  res.removeHeader('Pragma');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Public photos are shown by the dashboard, which may live on another site (helmet's default is same-site only).
  if (file.isPublic) res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  // A PDF is never rendered inline from the API origin (stored XSS via PDF/active content).
  return new StreamableFile(file.stream, {
    type: file.mime,
    length: file.size,
    disposition: isPdf ? `attachment; filename="${file.id}.pdf"` : 'inline',
  });
}

@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post()
  @UseInterceptors(uploadOne)
  uploadFile(
    @CurrentUser() user: UserPrincipal,
    @Query({ schema: appKind }) query: z.infer<typeof appKind>,
    @UploadedFile() file: UploadedBlob | undefined,
  ) {
    return this.files.store(file, query.kind, { ownerId: user.id });
  }

  /** Public files only (photos, avatars, banners). Private files 404 here. */
  @Public()
  @Get(':id')
  async getPublic(@Param('id', { schema: uuid }) id: string, @Res({ passthrough: true }) res: Response) {
    return send(res, await this.files.open({ id, isPublic: true }));
  }

  /** Any of the caller's own files, including private ones (certificates). */
  @Get(':id/private')
  async getOwn(
    @CurrentUser() user: UserPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return send(res, await this.files.open({ id, ownerId: user.id }));
  }
}

@AdminApi()
@Controller('admin/files')
export class AdminFilesController {
  constructor(private readonly files: FilesService) {}

  /** Public images (banners, category photos, notification images) — any of the sections that use them. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post()
  @UseInterceptors(uploadOne)
  uploadBanner(@CurrentAdmin() admin: AdminPrincipal, @UploadedFile() file: UploadedBlob | undefined) {
    if (!hasAny(admin, ['CONTENT', 'CATALOG', 'NOTIFICATIONS'])) throw forbidden();
    return this.files.store(file, 'BANNER', { adminId: admin.id });
  }

  /** An expert's profile photo — set by the admins only (the expert app can't change it). */
  @RequirePermissions('EXPERTS')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('avatar')
  @UseInterceptors(uploadOne)
  uploadAvatar(@CurrentAdmin() admin: AdminPrincipal, @UploadedFile() file: UploadedBlob | undefined) {
    return this.files.store(file, 'AVATAR', { adminId: admin.id });
  }

  /** Bank-transfer receipt (image or PDF, private) — attached to a withdrawal on approve, then readable by that expert. */
  @RequirePermissions('WITHDRAWALS')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('receipt')
  @UseInterceptors(uploadOne)
  uploadReceipt(@CurrentAdmin() admin: AdminPrincipal, @UploadedFile() file: UploadedBlob | undefined) {
    return this.files.store(file, 'RECEIPT', { adminId: admin.id });
  }

  /** Private files: join-request certificates need EXPERTS / JOIN_REQUESTS, bank-transfer receipts FINANCE / WITHDRAWALS. */
  @Get(':id')
  async get(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuid }) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.files.open({ id });
    if (!file.isPublic && !hasAny(admin, file.kind === 'RECEIPT' ? ['FINANCE', 'WITHDRAWALS'] : ['EXPERTS', 'JOIN_REQUESTS'])) {
      file.stream.destroy();
      throw forbidden();
    }
    return send(res, file);
  }
}
