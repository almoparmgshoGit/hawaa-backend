-- Expert declines go to the admins (re-assign to another expert or cancel) instead of cancelling the service and
-- telling the customer; admin penalties on experts: ban, pause new bookings for N days, fine collected from earnings.

CREATE TYPE "PenaltyKind" AS ENUM ('BAN', 'BOOKING_PAUSE', 'FINE');
CREATE TYPE "FineMethod" AS ENUM ('NEXT_BOOKING', 'PERCENT', 'FIXED');
CREATE TYPE "PenaltyStatus" AS ENUM ('ACTIVE', 'SETTLED', 'LIFTED');
ALTER TYPE "WalletTxnKind" ADD VALUE 'PENALTY';

ALTER TABLE "BookingItem" ADD COLUMN "assignedAt" TIMESTAMP(3),
ADD COLUMN "declinedAt" TIMESTAMP(3);

ALTER TABLE "ExpertProfile" ADD COLUMN "bookingsPausedUntil" TIMESTAMP(3);

CREATE TABLE "ExpertPenalty" (
    "id" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "kind" "PenaltyKind" NOT NULL,
    "status" "PenaltyStatus" NOT NULL DEFAULT 'ACTIVE',
    "reason" TEXT NOT NULL,
    "itemId" UUID,
    "pauseDays" INTEGER,
    "pausedUntil" TIMESTAMP(3),
    "amountHalalas" INTEGER NOT NULL DEFAULT 0,
    "collectedHalalas" INTEGER NOT NULL DEFAULT 0,
    "fineMethod" "FineMethod",
    "finePercent" INTEGER,
    "fineFixedHalalas" INTEGER,
    "adminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "liftedById" UUID,

    CONSTRAINT "ExpertPenalty_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExpertDecline" (
    "id" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolution" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedById" UUID,
    "newExpertId" UUID,

    CONSTRAINT "ExpertDecline_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ExpertPenalty_expertId_kind_status_idx" ON "ExpertPenalty"("expertId", "kind", "status");
CREATE INDEX "ExpertDecline_itemId_idx" ON "ExpertDecline"("itemId");
CREATE INDEX "ExpertDecline_resolvedAt_createdAt_idx" ON "ExpertDecline"("resolvedAt", "createdAt");

ALTER TABLE "ExpertPenalty" ADD CONSTRAINT "ExpertPenalty_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExpertDecline" ADD CONSTRAINT "ExpertDecline_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExpertDecline" ADD CONSTRAINT "ExpertDecline_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "BookingItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
