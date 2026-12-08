-- AlterTable
ALTER TABLE "BookingItem" ADD COLUMN     "completedBy" TEXT,
ADD COLUMN     "previousStartsAt" TIMESTAMP(3),
ADD COLUMN     "rescheduleCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rescheduledAt" TIMESTAMP(3),
ADD COLUMN     "rescheduledBy" TEXT;
