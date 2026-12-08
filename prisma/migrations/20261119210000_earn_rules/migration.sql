-- Earning methods become admin-defined rules (EarnRule). The fixed earn settings are migrated into rules, then dropped.

-- CreateEnum
CREATE TYPE "EarnTrigger" AS ENUM ('SIGNUP', 'PROFILE_COMPLETED', 'BOOKING_COMPLETED', 'FIRST_BOOKING', 'BOOKING_MILESTONE', 'REVIEW');
CREATE TYPE "EarnMode" AS ENUM ('FIXED', 'PER_AMOUNT');

-- AlterEnum
ALTER TYPE "PointsKind" ADD VALUE 'REWARD';

-- CreateTable
CREATE TABLE "EarnRule" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" "EarnTrigger" NOT NULL,
    "mode" "EarnMode" NOT NULL DEFAULT 'FIXED',
    "points" INTEGER NOT NULL,
    "perRiyals" INTEGER,
    "categoryId" TEXT,
    "cityId" TEXT,
    "minAmountHalalas" INTEGER,
    "milestone" INTEGER,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "EarnRule_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EarnRule_trigger_enabled_idx" ON "EarnRule"("trigger", "enabled");

-- Guards: positive amounts; PER_AMOUNT needs perRiyals and only applies to completed services; milestone only for BOOKING_MILESTONE.
ALTER TABLE "EarnRule" ADD CONSTRAINT "EarnRule_valid" CHECK (
  "points" > 0
  AND ("mode" = 'FIXED' OR ("perRiyals" IS NOT NULL AND "perRiyals" > 0 AND "trigger" = 'BOOKING_COMPLETED'))
  AND (("trigger" = 'BOOKING_MILESTONE') = ("milestone" IS NOT NULL))
  AND ("milestone" IS NULL OR "milestone" >= 1)
  AND ("minAmountHalalas" IS NULL OR "minAmountHalalas" > 0)
  AND ("startsAt" IS NULL OR "endsAt" IS NULL OR "startsAt" < "endsAt")
);

-- AlterTable
ALTER TABLE "PointsTxn" ADD COLUMN "ruleId" UUID;
CREATE INDEX "PointsTxn_ruleId_createdAt_idx" ON "PointsTxn"("ruleId", "createdAt");
ALTER TABLE "PointsTxn" ADD CONSTRAINT "PointsTxn_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "EarnRule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Data: carry the current earn settings over as the first three rules (same amounts, same on/off state).
INSERT INTO "EarnRule" ("id", "name", "trigger", "mode", "points", "perRiyals", "enabled", "updatedAt")
SELECT gen_random_uuid(), 'نقاط الحجوزات', 'BOOKING_COMPLETED'::"EarnTrigger", 'PER_AMOUNT'::"EarnMode", 1, s."pointsEarnRiyals", true, CURRENT_TIMESTAMP
FROM "PlatformSettings" s WHERE s.id = 1
UNION ALL
SELECT gen_random_uuid(), 'مكافأة الترحيب', 'SIGNUP'::"EarnTrigger", 'FIXED'::"EarnMode", GREATEST(s."welcomePoints", 1), NULL, s."welcomeEnabled", CURRENT_TIMESTAMP
FROM "PlatformSettings" s WHERE s.id = 1
UNION ALL
SELECT gen_random_uuid(), 'مكافأة التقييم', 'REVIEW'::"EarnTrigger", 'FIXED'::"EarnMode", GREATEST(s."reviewPoints", 1), NULL, s."reviewEnabled", CURRENT_TIMESTAMP
FROM "PlatformSettings" s WHERE s.id = 1;

-- AlterTable
ALTER TABLE "PlatformSettings" DROP COLUMN "pointsEarnRiyals",
DROP COLUMN "reviewEnabled",
DROP COLUMN "reviewPoints",
DROP COLUMN "welcomeEnabled",
DROP COLUMN "welcomePoints";
