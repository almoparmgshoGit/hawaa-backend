-- Google Maps SDK keys, entered in the dashboard (الإعدادات › الخرائط); the app build reads them.
ALTER TABLE "PlatformSettings" ADD COLUMN "googleMapsAndroidKey" TEXT NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "googleMapsIosKey" TEXT NOT NULL DEFAULT '';
