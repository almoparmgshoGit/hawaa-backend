-- إعدادات المنصة: expert-cancellation policy, platform & support details, payment methods — all stored and applied.
ALTER TABLE "PlatformSettings"
  ADD COLUMN "expertCancel" TEXT NOT NULL DEFAULT 'full-refund',
  ADD COLUMN "expertCancelCreditHalalas" INTEGER NOT NULL DEFAULT 5000,
  ADD COLUMN "expertWarnAfter" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN "platformName" TEXT NOT NULL DEFAULT 'حواء',
  ADD COLUMN "supportHours" TEXT NOT NULL DEFAULT '9 ص – 11 م',
  ADD COLUMN "appVersion" TEXT NOT NULL DEFAULT '1.0.0',
  ADD COLUMN "paymentMadaEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "paymentApplePayEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "paymentStcPayEnabled" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_expert_cancel_check" CHECK ("expertCancel" IN ('full-refund', 'full-refund-credit')),
  ADD CONSTRAINT "PlatformSettings_expert_cancel_credit_check" CHECK ("expertCancelCreditHalalas" >= 0),
  ADD CONSTRAINT "PlatformSettings_expert_warn_check" CHECK ("expertWarnAfter" BETWEEN 1 AND 10),
  ADD CONSTRAINT "PlatformSettings_payment_method_check" CHECK ("paymentMadaEnabled" OR "paymentApplePayEnabled" OR "paymentStcPayEnabled");

-- Customer credit for a service cancelled because of the expert.
ALTER TYPE "WalletTxnKind" ADD VALUE 'COMPENSATION';
