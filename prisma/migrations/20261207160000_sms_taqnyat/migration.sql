-- رسائل التحقق (SMS): a second provider, Taqnyat (taqnyat.sa), and which provider is active.
ALTER TABLE "PlatformSettings"
  ADD COLUMN "smsProvider" TEXT NOT NULL DEFAULT 'authentica',
  ADD COLUMN "taqnyatApiKeyEnc" TEXT,
  ADD COLUMN "taqnyatApiKeyLast4" TEXT,
  ADD COLUMN "taqnyatSender" TEXT,
  ADD COLUMN "taqnyatTemplateName" TEXT;

ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_sms_provider_check" CHECK ("smsProvider" IN ('authentica', 'taqnyat'));
