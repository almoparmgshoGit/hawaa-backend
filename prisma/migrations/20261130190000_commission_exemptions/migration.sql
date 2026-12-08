-- Commission exemptions (إعفاء من العمولة) + paying the whole amount online + commission debt.
-- Her balance = her share of what the customer paid online (deposit or full) − the platform commission (per service,
-- 0 while she is exempt). A deposit smaller than the commission leaves a debt taken from her next earnings.

ALTER TYPE "WalletTxnKind" ADD VALUE 'COMMISSION_DEBT';
CREATE TYPE "ExemptionLimit" AS ENUM ('ORDERS', 'DAYS', 'MONTHS');
CREATE TYPE "ExemptionSource" AS ENUM ('NEW_ACCOUNT', 'GIFT');

ALTER TABLE "ExpertProfile" ADD COLUMN "commissionDebtHalalas" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "ExpertProfile_commission_debt_nonneg" CHECK ("commissionDebtHalalas" >= 0);
ALTER TABLE "Booking" ADD COLUMN "payFull" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BookingItem" ADD COLUMN "commissionPct" INTEGER,
ADD COLUMN "exemptionId" UUID,
ADD COLUMN "earningHalalas" INTEGER;
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_commission_range" CHECK ("commissionPct" IS NULL OR "commissionPct" BETWEEN 0 AND 100);

-- The commission may now be higher than the deposit (the difference becomes her debt, or comes out of a full payment).
ALTER TABLE "PlatformSettings" DROP CONSTRAINT "Settings_ranges";
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "Settings_ranges" CHECK ("depositPct" BETWEEN 0 AND 100 AND "commissionPct" BETWEEN 0 AND 100);

CREATE TABLE "CommissionExemptionOffer" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "limitKind" "ExemptionLimit" NOT NULL,
    "limitValue" INTEGER NOT NULL,
    "forNewExperts" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommissionExemptionOffer_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExpertExemption" (
    "id" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "offerId" UUID,
    "source" "ExemptionSource" NOT NULL,
    "limitKind" "ExemptionLimit" NOT NULL,
    "limitValue" INTEGER NOT NULL,
    "startsAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "note" TEXT,
    "grantedById" UUID,
    "revokedAt" TIMESTAMP(3),
    "revokedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertExemption_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "CommissionExemptionOffer" ADD CONSTRAINT "CommissionExemptionOffer_limit_pos" CHECK ("limitValue" > 0);
ALTER TABLE "ExpertExemption" ADD CONSTRAINT "ExpertExemption_limit_pos" CHECK ("limitValue" > 0);

CREATE INDEX "ExpertExemption_expertId_createdAt_idx" ON "ExpertExemption"("expertId", "createdAt");

ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_exemptionId_fkey" FOREIGN KEY ("exemptionId") REFERENCES "ExpertExemption"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ExpertExemption" ADD CONSTRAINT "ExpertExemption_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExpertExemption" ADD CONSTRAINT "ExpertExemption_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "CommissionExemptionOffer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
