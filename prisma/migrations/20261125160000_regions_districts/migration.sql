-- Service area by NAMES: المنطقة → المدينة → الأحياء. The map-circle columns are dropped
-- (no city had an area configured when this was written).

-- CreateTable
CREATE TABLE "Region" (
    "id" TEXT NOT NULL,
    "nameAr" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "enabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "Region_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Region_nameAr_key" ON "Region"("nameAr");

-- Every existing city is in the Eastern Province.
INSERT INTO "Region" ("id", "nameAr", "sortOrder") VALUES ('eastern', 'المنطقة الشرقية', 0);

-- AlterTable
ALTER TABLE "City" DROP COLUMN "centerLat",
DROP COLUMN "centerLng",
DROP COLUMN "radiusKm",
ADD COLUMN     "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "regionId" TEXT NOT NULL DEFAULT 'eastern';

ALTER TABLE "City" ALTER COLUMN "regionId" DROP DEFAULT;

-- Names the phone's reverse-geocoding commonly returns (English locale / alternate spellings).
UPDATE "City" SET "aliases" = ARRAY['Al Khobar', 'Khobar', 'Al-Khobar', 'خبر'] WHERE "id" = 'khobar';
UPDATE "City" SET "aliases" = ARRAY['Dammam', 'Ad Dammam', 'Al Dammam', 'دمام'] WHERE "id" = 'dammam';
UPDATE "City" SET "aliases" = ARRAY['Dhahran', 'Az Zahran', 'Al Dhahran', 'ظهران'] WHERE "id" = 'dhahran';
UPDATE "City" SET "aliases" = ARRAY['Qatif', 'Al Qatif', 'Al-Qatif', 'قطيف'] WHERE "id" = 'qatif';
UPDATE "City" SET "aliases" = ARRAY['Al Ahsa', 'Al-Ahsa', 'Al Hofuf', 'Hofuf', 'Al Mubarraz', 'الهفوف', 'المبرز', 'الاحساء'] WHERE "id" = 'ahsa';
UPDATE "City" SET "aliases" = ARRAY['Jubail', 'Al Jubail', 'Al-Jubail', 'جبيل'] WHERE "id" = 'jubail';

-- CreateTable
CREATE TABLE "District" (
    "id" UUID NOT NULL,
    "cityId" TEXT NOT NULL,
    "nameAr" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "District_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "District_cityId_nameAr_key" ON "District"("cityId", "nameAr");

-- AddForeignKey
ALTER TABLE "City" ADD CONSTRAINT "City_regionId_fkey" FOREIGN KEY ("regionId") REFERENCES "Region"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "District" ADD CONSTRAINT "District_cityId_fkey" FOREIGN KEY ("cityId") REFERENCES "City"("id") ON DELETE CASCADE ON UPDATE CASCADE;
