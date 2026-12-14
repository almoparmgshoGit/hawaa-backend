import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

import { Injectable, type OnModuleInit } from '@nestjs/common';

import { env } from '../config/env.js';
import { badRequest, notFound, tooMany } from '../common/errors.js';
import type { FileKind } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

export type UploadedBlob = { buffer: Buffer; size: number };

const IMAGE_KINDS: FileKind[] = ['AVATAR', 'SERVICE_PHOTO', 'PORTFOLIO', 'BANNER'];
/** Uploads per uploader per 24h (storage abuse). */
const DAILY_UPLOAD_LIMIT = 200;

/**
 * Detects the real type from the file's first bytes. The client's Content-Type and filename are ignored
 * (MIME Type / Extension Bypass, Malicious File Upload): only JPEG, PNG, WebP — and PDF for certificates.
 */
function sniff(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

/**
 * Files live outside any web root, named only by a server-generated UUID — no user-controlled path
 * component ever reaches the filesystem (Path Traversal, Arbitrary File Write/Read, Zip Slip).
 */
@Injectable()
export class FilesService implements OnModuleInit {
  private readonly root = resolve(env.UPLOAD_DIR);

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit() {
    await mkdir(this.root, { recursive: true });
  }

  private pathFor(id: string) {
    const p = resolve(this.root, id);
    if (!p.startsWith(this.root + sep)) throw new Error('path escapes upload dir');
    return p;
  }

  async store(file: UploadedBlob | undefined, kind: FileKind, uploader: { ownerId?: string; adminId?: string }) {
    if (!file?.buffer?.length) throw badRequest('file_required', 'اختاري ملفاً');
    const mime = sniff(file.buffer);
    // Documents (certificate, bank receipt) may be a PDF; everything else must be an image.
    const isDoc = kind === 'CERTIFICATE' || kind === 'RECEIPT';
    const allowed = isDoc ? mime !== null : mime !== null && mime.startsWith('image/');
    if (!mime || !allowed || (!IMAGE_KINDS.includes(kind) && !isDoc)) {
      throw badRequest('unsupported_file', isDoc ? 'الملف يجب أن يكون صورة أو PDF' : 'الملف يجب أن يكون صورة JPG أو PNG أو WebP');
    }

    const since = new Date(Date.now() - 86_400_000);
    const recent = await this.prisma.storedFile.count({
      where: { createdAt: { gte: since }, ...(uploader.adminId ? { adminId: uploader.adminId } : { ownerId: uploader.ownerId }) },
    });
    if (recent >= DAILY_UPLOAD_LIMIT) throw tooMany('upload_limit', 'تجاوزتِ الحد اليومي لرفع الملفات');

    const id = randomUUID();
    const path = this.pathFor(id);
    // "wx": never overwrite an existing file.
    await writeFile(path, file.buffer, { flag: 'wx', mode: 0o600 });
    try {
      return await this.prisma.storedFile.create({
        data: {
          id,
          kind,
          mime,
          size: file.size,
          isPublic: !isDoc,
          ownerId: uploader.ownerId,
          adminId: uploader.adminId,
          // معرض الأعمال: shown to customers only after an admin approves it.
          ...(kind === 'PORTFOLIO' ? { reviewStatus: 'PENDING' as const } : {}),
        },
        select: { id: true, kind: true, mime: true, size: true, isPublic: true, createdAt: true },
      });
    } catch (e) {
      await unlink(path).catch(() => undefined);
      throw e;
    }
  }

  /** Throws notFound unless the file exists, belongs to `ownerId` and is one of `kinds` (used by other modules before linking a file). */
  async assertOwnedFile(fileId: string, ownerId: string, kinds: FileKind[]) {
    const file = await this.prisma.storedFile.findFirst({
      where: { id: fileId, ownerId, kind: { in: kinds } },
      select: { id: true },
    });
    if (!file) throw notFound('file_not_found', 'الملف غير موجود');
    return file;
  }

  async assertOwnedFiles(fileIds: string[], ownerId: string, kinds: FileKind[]) {
    const unique = [...new Set(fileIds)];
    const count = await this.prisma.storedFile.count({ where: { id: { in: unique }, ownerId, kind: { in: kinds } } });
    if (count !== unique.length) throw notFound('file_not_found', 'الملف غير موجود');
  }

  /**
   * The caller's own files of one kind, newest first (e.g. an expert's portfolio). `reviewStatus` / `rejectReason`
   * let the app show «بانتظار المراجعة» / «مرفوضة» (null for unmoderated kinds).
   */
  listOwned(ownerId: string, kind: FileKind, take = 100) {
    return this.prisma.storedFile.findMany({
      where: { ownerId, kind },
      orderBy: { createdAt: 'desc' },
      take,
      select: { id: true, createdAt: true, reviewStatus: true, rejectReason: true },
    });
  }

  /** Deletes one of the caller's own files (row + bytes). Scoped by owner and kind → 404 for anything else. */
  async deleteOwned(fileId: string, ownerId: string, kind: FileKind) {
    const res = await this.prisma.storedFile.deleteMany({ where: { id: fileId, ownerId, kind } });
    if (res.count !== 1) throw notFound('file_not_found', 'الملف غير موجود');
    await unlink(this.pathFor(fileId)).catch(() => undefined);
  }

  /**
   * Account deletion: removes every file the user uploaded (rows → service photos cascade; then the bytes).
   * Rows are deleted first so nothing can serve a file whose bytes are about to go.
   */
  async purgeOwner(ownerId: string) {
    const files = await this.prisma.storedFile.findMany({ where: { ownerId }, select: { id: true } });
    if (!files.length) return 0;
    await this.prisma.storedFile.deleteMany({ where: { id: { in: files.map((f) => f.id) } } });
    await Promise.all(files.map((f) => unlink(this.pathFor(f.id)).catch(() => undefined)));
    return files.length;
  }

  /** Opens a file after the caller has decided access. */
  async open(where: { id: string; isPublic?: boolean; ownerId?: string }) {
    const file = await this.prisma.storedFile.findFirst({ where, select: { id: true, kind: true, mime: true, size: true, isPublic: true } });
    if (!file) throw notFound();
    const path = this.pathFor(file.id);
    // DB row without bytes on disk (deleted/failed write) → clean 404 instead of a broken stream.
    try {
      await access(path, constants.R_OK);
    } catch {
      throw notFound('file_not_found', 'الملف غير موجود');
    }
    return { ...file, stream: createReadStream(path) };
  }
}
