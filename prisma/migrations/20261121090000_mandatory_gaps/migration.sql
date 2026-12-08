-- Mandatory gaps from the requirements doc:
--  1) experts must accept a paid booking within a window, else it's declined automatically;
--  2) work photos are published only after admin approval;
--  3) customers/experts can delete their account;
--  4) TOTP two-factor sign-in for admins.

-- 1) Accept window
ALTER TABLE "PlatformSettings" ADD COLUMN "acceptWindowHours" INTEGER NOT NULL DEFAULT 6;

-- 2) Photo moderation
CREATE TYPE "PhotoStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');
ALTER TABLE "ServicePhoto" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "rejectReason" TEXT,
ADD COLUMN "reviewedAt" TIMESTAMP(3),
ADD COLUMN "reviewedById" UUID,
ADD COLUMN "status" "PhotoStatus" NOT NULL DEFAULT 'PENDING';
-- Photos already live stay live (they were published before moderation existed).
UPDATE "ServicePhoto" SET "status" = 'APPROVED', "reviewedAt" = CURRENT_TIMESTAMP;
CREATE INDEX "ServicePhoto_status_createdAt_idx" ON "ServicePhoto"("status", "createdAt");
ALTER TABLE "ServicePhoto" ADD CONSTRAINT "ServicePhoto_reject_reason" CHECK ("status" <> 'REJECTED' OR "rejectReason" IS NOT NULL);

-- 3) Account deletion
ALTER TABLE "User" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- 4) Admin MFA
ALTER TABLE "AdminUser" ADD COLUMN "mfaEnabledAt" TIMESTAMP(3),
ADD COLUMN "mfaLastStep" INTEGER,
ADD COLUMN "mfaSecret" TEXT;
