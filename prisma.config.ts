import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

// The CLI (migrate, studio) uses Neon's direct connection; the app uses the pooled one (src/prisma).
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: env('DIRECT_DATABASE_URL'),
  },
});
