import { env, isProd, limits } from './config/env.js';

import { ConsoleLogger, StandardSchemaValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { text } from 'express';
import helmet from 'helmet';

import { AppModule } from './app.module.js';
import { SHARE_ROUTES } from './share/share.module.js';
import { AllExceptionsFilter } from './common/exception.filter.js';
import { dashboardClient } from './common/dashboard-client.middleware.js';
import { requestContext } from './common/request-context.middleware.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Body parsers are registered below with explicit limits (Missing Request Size Limits).
    bodyParser: false,
    rawBody: true, // payment webhooks are verified against the exact bytes received
    logger: new ConsoleLogger({ json: isProd, prefix: 'hawaa-api' }),
  });

  const http = app.getHttpAdapter().getInstance();
  http.disable('x-powered-by');
  http.set('trust proxy', env.TRUST_PROXY); // correct client IP behind N proxies; never "true" (IP spoofing via X-Forwarded-For)
  http.set('query parser', 'simple'); // flat query strings only — no nested objects (Prototype Pollution, HPP)
  http.set('etag', false);

  app.use(dashboardClient); // before anything reads req.ip (rate limits, sessions, audit)
  app.use(requestContext);
  // API-only security headers: CSP "default-src 'none'", frame-ancestors none, nosniff, HSTS, no referrer.
  app.use(
    helmet({
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      referrerPolicy: { policy: 'no-referrer' },
      hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
    }),
  );
  // JSON only. Other content types (XML, form-encoded…) are never parsed (XXE, Improper Content-Type Validation).
  app.useBodyParser('json', {
    limit: limits.jsonBodyLimit,
    strict: true,
    type: 'application/json',
    // Refuse prototype-polluting keys at parse time (Prototype Pollution) → 400.
    reviver: (key: string, value: unknown) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new SyntaxError('forbidden key');
      return value;
    },
  });

  // HyperPay's webhook posts its encrypted body as hex text — parsed as text on that one route only.
  app.use('/api/v1/payments/webhook/hyperpay', text({ type: 'text/plain', limit: '256kb' }));

  // Exact-match origin allowlist; tokens travel in the Authorization header, not cookies, so no credentials mode (CORS / CSRF).
  app.enableCors({
    origin: (origin, cb) => cb(null, !origin || env.CORS_ORIGINS.includes(origin)),
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    credentials: false,
    maxAge: 600,
  });

  // Shared expert links (/e/:id) and the App Links / Universal Links files live at the site root.
  app.setGlobalPrefix('api/v1', { exclude: SHARE_ROUTES });
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  await app.listen(env.PORT);
}
await bootstrap();
