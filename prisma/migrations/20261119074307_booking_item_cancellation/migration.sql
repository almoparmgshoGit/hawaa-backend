-- AlterTable
ALTER TABLE "BookingItem" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledBy" TEXT,
ADD COLUMN     "refundHalalas" INTEGER NOT NULL DEFAULT 0;
