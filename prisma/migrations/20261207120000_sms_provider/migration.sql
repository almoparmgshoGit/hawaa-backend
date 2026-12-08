-- رسائل التحقق (SMS): Authentica key (encrypted by the API), template and code length, set from the dashboard.
ALTER TABLE "PlatformSettings"
  ADD COLUMN "smsApiKeyEnc" TEXT,
  ADD COLUMN "smsApiKeyLast4" TEXT,
  ADD COLUMN "smsTemplateId" INTEGER,
  ADD COLUMN "smsCodeLength" INTEGER NOT NULL DEFAULT 4;

ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_sms_code_length_check" CHECK ("smsCodeLength" BETWEEN 4 AND 8),
  ADD CONSTRAINT "PlatformSettings_sms_template_check" CHECK ("smsTemplateId" IS NULL OR "smsTemplateId" > 0);
