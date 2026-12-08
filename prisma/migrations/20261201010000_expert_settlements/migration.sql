-- تصفية المستحقات: experts no longer withdraw. What the company owes each expert (her ledger rows not yet settled)
-- is paid by hand on fixed weekdays; an admin records it («تم السداد») and the rows turn from owed (red) to paid (green).

ALTER TABLE "ExpertProfile" ADD COLUMN "payoutMethod" TEXT NOT NULL DEFAULT 'BANK',
ADD COLUMN "payoutPhone" TEXT;

ALTER TABLE "PlatformSettings" ADD COLUMN "settlementWeekdays" INTEGER[] DEFAULT ARRAY[0]::INTEGER[];

ALTER TABLE "WalletTxn" ADD COLUMN "settlementId" UUID;

CREATE TABLE "Settlement" (
    "id" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "amountHalalas" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "accountLabel" TEXT NOT NULL,
    "accountLast4" TEXT NOT NULL,
    "transferRef" TEXT,
    "receiptFileId" UUID,
    "note" TEXT,
    "adminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Settlement_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Settlement_expertId_createdAt_idx" ON "Settlement"("expertId", "createdAt");
CREATE INDEX "Settlement_createdAt_idx" ON "Settlement"("createdAt");
CREATE INDEX "WalletTxn_userId_settlementId_idx" ON "WalletTxn"("userId", "settlementId");

ALTER TABLE "WalletTxn" ADD CONSTRAINT "WalletTxn_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Settlement" ADD CONSTRAINT "Settlement_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE RESTRICT ON UPDATE CASCADE;
