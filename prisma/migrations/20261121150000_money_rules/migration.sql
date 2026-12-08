-- Money & rewards rules (2026-11-21, owner decisions):
--  1) coupon / points discounts come off the DEPOSIT only — the expert is paid on the full price;
--  2) refunds: approval policy + destination (wallet / original payment) chosen by the admin, decided by staff;
--  3) expert payouts: on request and/or on a schedule, each configurable;
--  4) loyalty: count-per-period and referral earning methods + a conditions library on every method.

CREATE TYPE "WithdrawalSource" AS ENUM ('REQUEST', 'SCHEDULED');
CREATE TYPE "RefundStatus" AS ENUM ('PENDING_APPROVAL', 'PROCESSING', 'COMPLETED', 'REJECTED');
CREATE TYPE "RefundDestination" AS ENUM ('WALLET', 'ORIGINAL_PAYMENT');
CREATE TYPE "ReferralKind" AS ENUM ('APP', 'EXPERT');
CREATE TYPE "ReferralStatus" AS ENUM ('PENDING', 'QUALIFIED', 'EXPIRED');

ALTER TYPE "EarnTrigger" ADD VALUE 'BOOKING_COUNT_PERIOD';
ALTER TYPE "EarnTrigger" ADD VALUE 'REFERRAL_APP';
ALTER TYPE "EarnTrigger" ADD VALUE 'REFERRAL_EXPERT';

-- 1) Deposit before discounts. Existing bookings keep their stored deposit as the base (their expert share is unchanged).
ALTER TABLE "Booking" ADD COLUMN "depositBaseHalalas" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "referralId" UUID;
UPDATE "Booking" SET "depositBaseHalalas" = "depositHalalas";
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_deposit_base" CHECK ("depositBaseHalalas" >= "depositHalalas" AND "depositBaseHalalas" <= "subtotalHalalas");

-- 4) Earning methods
ALTER TABLE "EarnRule" ADD COLUMN "conditions" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN "periodCount" INTEGER,
ADD COLUMN "periodUnit" TEXT,
ADD COLUMN "refereePoints" INTEGER;
ALTER TABLE "EarnRule" ADD CONSTRAINT "EarnRule_period" CHECK ("periodUnit" IS NULL OR "periodUnit" IN ('WEEK', 'MONTH', 'YEAR'));

-- 2) + 3) Settings
ALTER TABLE "PlatformSettings" ADD COLUMN "payoutOnRequestEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "payoutSchedule" TEXT NOT NULL DEFAULT 'WEEKLY',
ADD COLUMN "payoutScheduleDay" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "payoutScheduledEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "payoutScheduledFeeHalalas" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "payoutScheduledMinHalalas" INTEGER NOT NULL DEFAULT 10000,
ADD COLUMN "refundApproval" TEXT NOT NULL DEFAULT 'NONE',
ADD COLUMN "refundApprovalAboveHalalas" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "refundDefaultDestination" TEXT NOT NULL DEFAULT 'WALLET',
ADD COLUMN "refundToCardEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN "refundToWalletEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "PlatformSettings_money_rules" CHECK (
  "refundApproval" IN ('NONE', 'ALWAYS', 'ABOVE')
  AND "refundDefaultDestination" IN ('WALLET', 'ORIGINAL_PAYMENT')
  AND ("refundToWalletEnabled" OR "refundToCardEnabled")
  AND "payoutSchedule" IN ('WEEKLY', 'MONTHLY')
  AND "payoutScheduleDay" BETWEEN 0 AND 28
  AND ("payoutOnRequestEnabled" OR "payoutScheduledEnabled")
);

ALTER TABLE "User" ADD COLUMN "referralCode" TEXT;
CREATE UNIQUE INDEX "User_referralCode_key" ON "User"("referralCode");

ALTER TABLE "Withdrawal" ADD COLUMN "periodKey" TEXT,
ADD COLUMN "source" "WithdrawalSource" NOT NULL DEFAULT 'REQUEST';
CREATE UNIQUE INDEX "Withdrawal_expertId_periodKey_key" ON "Withdrawal"("expertId", "periodKey");

-- 2) Refunds
CREATE TABLE "Refund" (
    "id" UUID NOT NULL,
    "refKey" TEXT NOT NULL,
    "bookingId" UUID NOT NULL,
    "itemId" UUID,
    "customerId" UUID NOT NULL,
    "requestedHalalas" INTEGER NOT NULL,
    "amountHalalas" INTEGER NOT NULL DEFAULT 0,
    "cancelledBy" TEXT,
    "reason" TEXT,
    "status" "RefundStatus" NOT NULL,
    "destination" "RefundDestination",
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "completedAt" TIMESTAMP(3),
    "completedById" UUID,
    "gatewayRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Refund_amounts" CHECK ("requestedHalalas" > 0 AND "amountHalalas" >= 0 AND "amountHalalas" <= "requestedHalalas"),
    CONSTRAINT "Refund_done_has_destination" CHECK ("status" NOT IN ('PROCESSING', 'COMPLETED') OR "destination" IS NOT NULL)
);
CREATE UNIQUE INDEX "Refund_refKey_key" ON "Refund"("refKey");
CREATE INDEX "Refund_status_createdAt_idx" ON "Refund"("status", "createdAt");
CREATE INDEX "Refund_customerId_createdAt_idx" ON "Refund"("customerId", "createdAt");
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- History: refunds made so far were credited to the wallet at cancellation.
INSERT INTO "Refund" ("id", "refKey", "bookingId", "itemId", "customerId", "requestedHalalas", "amountHalalas", "cancelledBy", "reason", "status", "destination", "completedAt", "createdAt", "updatedAt")
SELECT gen_random_uuid(), 'item:' || i.id, i."bookingId", i.id, b."customerId", i."refundHalalas", i."refundHalalas", i."cancelledBy", i."cancelReason",
       'COMPLETED', 'WALLET', COALESCE(i."cancelledAt", b."updatedAt"), COALESCE(i."cancelledAt", b."updatedAt"), now()
FROM "BookingItem" i JOIN "Booking" b ON b.id = i."bookingId"
WHERE i.status = 'CANCELLED' AND i."refundHalalas" > 0;

-- 4) Referrals
CREATE TABLE "Referral" (
    "id" UUID NOT NULL,
    "kind" "ReferralKind" NOT NULL,
    "refKey" TEXT NOT NULL,
    "referrerId" UUID NOT NULL,
    "refereeId" UUID NOT NULL,
    "expertId" UUID,
    "status" "ReferralStatus" NOT NULL DEFAULT 'PENDING',
    "qualifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Referral_not_self" CHECK ("referrerId" <> "refereeId"),
    CONSTRAINT "Referral_expert_kind" CHECK (("kind" = 'EXPERT') = ("expertId" IS NOT NULL))
);
CREATE UNIQUE INDEX "Referral_refKey_key" ON "Referral"("refKey");
CREATE INDEX "Referral_referrerId_createdAt_idx" ON "Referral"("referrerId", "createdAt");
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referrerId_fkey" FOREIGN KEY ("referrerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_refereeId_fkey" FOREIGN KEY ("refereeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
