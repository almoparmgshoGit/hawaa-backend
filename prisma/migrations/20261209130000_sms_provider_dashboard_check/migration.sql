-- Allow the "dashboard" SMS provider (codes shown in لوحة التحكم) in the provider check.
ALTER TABLE "PlatformSettings" DROP CONSTRAINT IF EXISTS "PlatformSettings_sms_provider_check";
ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_sms_provider_check" CHECK ("smsProvider" IN ('authentica', 'taqnyat', 'dashboard'));
