-- CreateEnum
CREATE TYPE "PointsKind" AS ENUM ('BOOKING', 'WELCOME', 'REVIEW', 'REDEEM', 'REDEEM_REFUND', 'EXPIRED', 'ADJUSTMENT');

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "pointsHalalas" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pointsRedeemed" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "PlatformSettings" ADD COLUMN     "loyaltyEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pointsEarnRiyals" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN     "pointsMaxDiscountPct" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "pointsMinRedeem" INTEGER NOT NULL DEFAULT 200,
ADD COLUMN     "pointsRedeemHalalas" INTEGER NOT NULL DEFAULT 1000,
ADD COLUMN     "pointsRedeemPoints" INTEGER NOT NULL DEFAULT 100,
ADD COLUMN     "pointsValidityMonths" INTEGER NOT NULL DEFAULT 12,
ADD COLUMN     "reviewEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "reviewPoints" INTEGER NOT NULL DEFAULT 20,
ADD COLUMN     "welcomeEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "welcomePoints" INTEGER NOT NULL DEFAULT 50;

-- CreateTable
CREATE TABLE "PointsTxn" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "PointsKind" NOT NULL,
    "points" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "remaining" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "bookingId" UUID,
    "refId" TEXT,
    "note" TEXT,
    "adminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PointsTxn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PointsTxn_userId_createdAt_idx" ON "PointsTxn"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "PointsTxn_kind_createdAt_idx" ON "PointsTxn"("kind", "createdAt");

-- CreateIndex
CREATE INDEX "PointsTxn_expiresAt_remaining_idx" ON "PointsTxn"("expiresAt", "remaining");

-- CreateIndex
CREATE UNIQUE INDEX "PointsTxn_kind_refId_key" ON "PointsTxn"("kind", "refId");

-- AddForeignKey
ALTER TABLE "PointsTxn" ADD CONSTRAINT "PointsTxn_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PointsTxn" ADD CONSTRAINT "PointsTxn_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Guards: balances and lots can never go negative, whatever the code does.
ALTER TABLE "User" ADD CONSTRAINT "User_loyaltyPoints_nonnegative" CHECK ("loyaltyPoints" >= 0);
ALTER TABLE "PointsTxn" ADD CONSTRAINT "PointsTxn_remaining_valid" CHECK ("remaining" >= 0 AND "remaining" <= GREATEST("points", 0));
