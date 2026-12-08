-- Service catalog: admins define the service names per category; experts pick from it (no free-text names).

-- AlterTable
ALTER TABLE "ExpertService" ADD COLUMN     "catalogServiceId" UUID;

-- CreateTable
CREATE TABLE "CatalogService" (
    "id" UUID NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogService_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CatalogService_categoryId_sortOrder_idx" ON "CatalogService"("categoryId", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "CatalogService_categoryId_name_key" ON "CatalogService"("categoryId", "name");

-- CreateIndex
CREATE INDEX "ExpertService_catalogServiceId_idx" ON "ExpertService"("catalogServiceId");

-- AddForeignKey
ALTER TABLE "CatalogService" ADD CONSTRAINT "CatalogService_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertService" ADD CONSTRAINT "ExpertService_catalogServiceId_fkey" FOREIGN KEY ("catalogServiceId") REFERENCES "CatalogService"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Starter catalog for the two launch categories (only where the category exists).
INSERT INTO "CatalogService" ("id", "categoryId", "name", "sortOrder")
SELECT gen_random_uuid(), v.cat, v.name, v.ord
FROM (VALUES
  ('makeup', 'مكياج ناعم', 0),
  ('makeup', 'مكياج سهرة', 1),
  ('makeup', 'مكياج عروس', 2),
  ('makeup', 'مكياج خطوبة', 3),
  ('hair', 'تسريحة سهرة', 0),
  ('hair', 'تصفيف شعر', 1),
  ('hair', 'تسريحة عروس', 2)
) AS v(cat, name, ord)
WHERE EXISTS (SELECT 1 FROM "Category" c WHERE c."id" = v.cat)
ON CONFLICT ("categoryId", "name") DO NOTHING;

-- Every name experts already use becomes a catalog entry, then their services are linked to it.
INSERT INTO "CatalogService" ("id", "categoryId", "name", "sortOrder")
SELECT gen_random_uuid(), t."categoryId", t.name, 100
FROM (SELECT DISTINCT "categoryId", btrim("name") AS name FROM "ExpertService") t
ON CONFLICT ("categoryId", "name") DO NOTHING;

UPDATE "ExpertService" e
SET "catalogServiceId" = c."id", "name" = c."name"
FROM "CatalogService" c
WHERE c."categoryId" = e."categoryId" AND c."name" = btrim(e."name");
