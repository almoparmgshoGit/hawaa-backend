-- The admin design sets the expert's accept window in minutes («مهلة تأكيد الخبيرة», 5–240, default 30).
ALTER TABLE "PlatformSettings" DROP COLUMN "acceptWindowHours";
ALTER TABLE "PlatformSettings" ADD COLUMN "acceptWindowMinutes" INTEGER NOT NULL DEFAULT 30;
