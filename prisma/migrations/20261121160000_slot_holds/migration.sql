-- 10-minute slot holds while the customer fills her cart (user rule, 2026-11-21).

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "payBy" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "SlotHold" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "optionId" UUID,
    "companions" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "hours" TIMESTAMP(3)[],
    "travel" TIMESTAMP(3)[],
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SlotHold_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SlotHold_valid" CHECK ("companions" >= 0 AND "expiresAt" > "createdAt")
);

-- CreateIndex
CREATE INDEX "SlotHold_expertId_expiresAt_idx" ON "SlotHold"("expertId", "expiresAt");

-- CreateIndex
CREATE INDEX "SlotHold_customerId_expiresAt_idx" ON "SlotHold"("customerId", "expiresAt");

-- AddForeignKey
ALTER TABLE "SlotHold" ADD CONSTRAINT "SlotHold_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SlotHold" ADD CONSTRAINT "SlotHold_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
