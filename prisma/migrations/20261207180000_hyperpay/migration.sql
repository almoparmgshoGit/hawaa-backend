-- بوابة الدفع: HyperPay (COPYandPAY), set by the platform owner from the dashboard.
ALTER TABLE "PlatformSettings"
  ADD COLUMN "paymentCardEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "hyperpayMode" TEXT NOT NULL DEFAULT 'test',
  ADD COLUMN "hyperpayTokenEnc" TEXT,
  ADD COLUMN "hyperpayTokenLast4" TEXT,
  ADD COLUMN "hyperpayEntityCard" TEXT,
  ADD COLUMN "hyperpayEntityMada" TEXT,
  ADD COLUMN "hyperpayEntityApplePay" TEXT,
  ADD COLUMN "hyperpayWebhookKeyEnc" TEXT;

ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_hyperpay_mode_check" CHECK ("hyperpayMode" IN ('test', 'live')),
  ADD CONSTRAINT "PlatformSettings_hyperpay_entities_check" CHECK (
    ("hyperpayEntityCard" IS NULL OR "hyperpayEntityCard" ~ '^[a-f0-9]{32}$') AND
    ("hyperpayEntityMada" IS NULL OR "hyperpayEntityMada" ~ '^[a-f0-9]{32}$') AND
    ("hyperpayEntityApplePay" IS NULL OR "hyperpayEntityApplePay" ~ '^[a-f0-9]{32}$')
  );

-- The gateway's checkout for this payment (one per attempt; expires after 30 min at HyperPay).
ALTER TABLE "Payment"
  ADD COLUMN "checkoutId" TEXT,
  ADD COLUMN "checkoutEntity" TEXT,
  ADD COLUMN "checkoutAt" TIMESTAMP(3),
  ADD COLUMN "lastCheckedAt" TIMESTAMP(3),
  ADD COLUMN "resultCode" TEXT;

CREATE UNIQUE INDEX "Payment_checkoutId_key" ON "Payment"("checkoutId");
