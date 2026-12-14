-- الخرائط: which map the app shows on «تحديد الموقع» (dashboard › الإعدادات).
ALTER TABLE "PlatformSettings" ADD COLUMN "mapProvider" TEXT NOT NULL DEFAULT 'google';
ALTER TABLE "PlatformSettings" ADD COLUMN "mapboxToken" TEXT NOT NULL DEFAULT '';
ALTER TABLE "PlatformSettings" ADD COLUMN "mapboxStyleUrl" TEXT NOT NULL DEFAULT 'mapbox://styles/mapbox/streets-v12';
