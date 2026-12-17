import { Controller, Get, Header, Injectable, Module, NotFoundException, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';

import { Public } from '../common/auth-context.js';
import { env } from '../config/env.js';
import { notPaused } from '../experts/penalties.js';
import { PrismaService } from '../prisma/prisma.service.js';

const APP_ID = 'com.hawaa.app';
const uuid = z.uuid();

/** Served outside the /api/v1 prefix (main.ts excludes these paths): the links people share and open. */
export const SHARE_ROUTES = ['e/:id', '.well-known/assetlinks.json', '.well-known/apple-app-site-association'];

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

@Injectable()
export class ShareService {
  constructor(private readonly prisma: PrismaService) {}

  /** Same visibility as GET /experts/:id — a suspended / paused expert's link shows the generic page. */
  async expertName(id: string) {
    if (!uuid.safeParse(id).success) return null;
    const e = await this.prisma.expertProfile.findFirst({
      where: { userId: id, status: 'ACTIVE', user: { status: 'ACTIVE', role: 'EXPERT' }, ...notPaused() },
      select: { displayName: true },
    });
    return e?.displayName ?? null;
  }
}

/**
 * «مشاركة» on an expert's profile shares https://<domain>/e/<expertId>.
 * - App installed + App Links verified (assetlinks.json below) → Android opens her page in the app directly.
 * - Otherwise this page: «افتحي في تطبيق حواء» (intent:// on Android falls back to the Play Store) + store links.
 */
@Controller()
export class ShareController {
  constructor(private readonly share: ShareService) {}

  @Public()
  @Get('e/:id')
  async expertPage(@Param('id') id: string, @Res() res: Response) {
    const name = await this.share.expertName(id);
    const deep = name ? `expert/${id}` : '';
    const android = `intent://${deep}#Intent;scheme=hawaa;package=${APP_ID};S.browser_fallback_url=${encodeURIComponent(env.PLAY_STORE_URL)};end`;
    const ios = `hawaa://${deep}`;
    const ua = String(res.req.headers['user-agent'] ?? '');
    const open = /android/i.test(ua) ? android : ios;
    const title = name ? `${name} على حواء` : 'حواء — جمالك يبدأ من هنا';
    const text = name ? `احجزي مع ${name} في تطبيق حواء` : 'احجزي خبيرتك في تطبيق حواء';

    const page = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(text)}">
<meta property="og:site_name" content="حواء">
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:linear-gradient(180deg,#F9E9F1,#FEF7ED);color:#44164A}
  main{width:min(92vw,380px);text-align:center;padding:32px 24px;background:#fff;border-radius:28px;box-shadow:0 12px 40px rgba(68,22,74,.12)}
  h1{font-size:24px;margin:0 0 8px}
  p{margin:0 0 24px;color:#6b5a6e;line-height:1.7}
  a{display:block;text-decoration:none;border-radius:999px;padding:14px;font-weight:700;margin-top:10px}
  .open{background:#BD6897;color:#fff}
  .store{border:1px solid #BD6897;color:#BD6897}
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(name ?? 'حواء')}</h1>
  <p>${escapeHtml(text)}</p>
  <a class="open" href="${escapeHtml(open)}">افتحي في تطبيق حواء</a>
  <a class="store" href="${escapeHtml(env.PLAY_STORE_URL)}">تحميل التطبيق من Google Play</a>
  ${env.APP_STORE_URL ? `<a class="store" href="${escapeHtml(env.APP_STORE_URL)}">تحميل التطبيق من App Store</a>` : ''}
</main>
</body>
</html>`;

    // The API's default CSP is "default-src 'none'": this one page needs its inline styles (no scripts at all).
    res
      .status(name ? 200 : 404)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Cache-Control': 'public, max-age=300',
      })
      .send(page);
  }

  /** Android App Links: lets the app open https://<domain>/e/… itself (verified against these certificates). */
  @Public()
  @Get('.well-known/assetlinks.json')
  @Header('Cache-Control', 'public, max-age=3600')
  assetLinks() {
    return env.ANDROID_APP_CERT_SHA256.length
      ? [
          {
            relation: ['delegate_permission/common.handle_all_urls'],
            target: { namespace: 'android_app', package_name: APP_ID, sha256_cert_fingerprints: env.ANDROID_APP_CERT_SHA256 },
          },
        ]
      : [];
  }

  /** iOS Universal Links (once the iOS app exists and APPLE_TEAM_ID is set). */
  @Public()
  @Get('.well-known/apple-app-site-association')
  @Header('Cache-Control', 'public, max-age=3600')
  appleAppSiteAssociation() {
    if (!env.APPLE_TEAM_ID) throw new NotFoundException();
    return { applinks: { details: [{ appIDs: [`${env.APPLE_TEAM_ID}.${APP_ID}`], components: [{ '/': '/e/*' }] }] } };
  }
}

@Module({ controllers: [ShareController], providers: [ShareService] })
export class ShareModule {}
