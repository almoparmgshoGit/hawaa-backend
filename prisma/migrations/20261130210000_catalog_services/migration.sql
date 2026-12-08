-- خدمات يعرّفها الأدمن: قسم ← تصنيف (اختياري) ← خدمة. Experts offer only catalog services (their own price and
-- duration; the catalog's name). User decision 2026-11-30 — replaces "a type is a service".

CREATE TABLE "CatalogService" (
    "id" UUID NOT NULL,
    "categoryId" TEXT NOT NULL,
    "typeId" UUID,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogService_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ExpertService" ADD COLUMN "catalogServiceId" UUID;

CREATE INDEX "CatalogService_categoryId_sortOrder_idx" ON "CatalogService"("categoryId", "sortOrder");
CREATE UNIQUE INDEX "CatalogService_categoryId_name_key" ON "CatalogService"("categoryId", "name");
CREATE INDEX "ExpertService_catalogServiceId_idx" ON "ExpertService"("catalogServiceId");

ALTER TABLE "CatalogService" ADD CONSTRAINT "CatalogService_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CatalogService" ADD CONSTRAINT "CatalogService_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "CategoryType"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ExpertService" ADD CONSTRAINT "ExpertService_catalogServiceId_fkey" FOREIGN KEY ("catalogServiceId") REFERENCES "CatalogService"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Carry over: until now a type WAS the service. Each existing type becomes a catalog service with the same name
-- under that type, and the expert services of that type are linked to it (nothing is hidden by this change).
-- Name clash with a type of the same name elsewhere in the category is impossible (types are unique per category).
INSERT INTO "CatalogService" ("id", "categoryId", "typeId", "name", "sortOrder", "active", "createdAt", "updatedAt")
SELECT gen_random_uuid(), t."categoryId", t."id", t."name", t."sortOrder", t."active", now(), now()
FROM "CategoryType" t;

UPDATE "ExpertService" s
SET "catalogServiceId" = c."id"
FROM "CatalogService" c
WHERE s."typeId" IS NOT NULL AND c."typeId" = s."typeId";
