-- Back to: admins define categories, experts type their own service names (user decision, 2026-11-19).
-- ExpertService.name / categoryId already hold every service's name and category — nothing is lost.

-- DropForeignKey
ALTER TABLE "CatalogService" DROP CONSTRAINT "CatalogService_categoryId_fkey";

-- DropForeignKey
ALTER TABLE "ExpertService" DROP CONSTRAINT "ExpertService_catalogServiceId_fkey";

-- DropIndex
DROP INDEX "ExpertService_catalogServiceId_idx";

-- AlterTable
ALTER TABLE "ExpertService" DROP COLUMN "catalogServiceId";

-- DropTable
DROP TABLE "CatalogService";
