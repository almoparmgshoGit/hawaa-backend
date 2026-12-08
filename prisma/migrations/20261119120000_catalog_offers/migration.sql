-- Categories: description + home tile image.
ALTER TABLE "Category" ADD COLUMN "description" TEXT,
ADD COLUMN "imageFileId" UUID,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Coupons: drafts + display condition.
ALTER TABLE "Coupon" ADD COLUMN "draft" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "condition" TEXT;

-- Banners: which app shows them + CTA / badge copy.
CREATE TYPE "BannerAudience" AS ENUM ('CUSTOMER', 'EXPERT');
ALTER TABLE "Banner" ADD COLUMN "audience" "BannerAudience" NOT NULL DEFAULT 'CUSTOMER',
ADD COLUMN "ctaLabel" TEXT,
ADD COLUMN "badge" TEXT;
