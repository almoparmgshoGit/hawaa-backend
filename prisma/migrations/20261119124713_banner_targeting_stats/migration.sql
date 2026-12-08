-- AlterTable
ALTER TABLE "Banner" ADD COLUMN     "cityIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "BannerDailyStat" (
    "bannerId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "views" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "BannerDailyStat_pkey" PRIMARY KEY ("bannerId","day")
);

-- CreateIndex
CREATE INDEX "BannerDailyStat_day_idx" ON "BannerDailyStat"("day");

-- AddForeignKey
ALTER TABLE "BannerDailyStat" ADD CONSTRAINT "BannerDailyStat_bannerId_fkey" FOREIGN KEY ("bannerId") REFERENCES "Banner"("id") ON DELETE CASCADE ON UPDATE CASCADE;
