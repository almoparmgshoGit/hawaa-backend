-- «دخول الخبيرة»: phone + password sign-in for experts (argon2id hash) with a per-account lockout.
ALTER TABLE "User" ADD COLUMN "passwordHash" TEXT;
ALTER TABLE "User" ADD COLUMN "passwordFailures" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "passwordLockedUntil" TIMESTAMP(3);
