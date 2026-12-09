-- رسائل التحقق: "dashboard" provider (no column change) + test numbers whose codes show in the dashboard.
ALTER TABLE "PlatformSettings" ADD COLUMN "smsTestPhones" TEXT[] DEFAULT ARRAY[]::TEXT[];
