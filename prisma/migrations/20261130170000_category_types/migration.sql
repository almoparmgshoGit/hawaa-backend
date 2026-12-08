-- تصنيفات الأقسام: admin-defined types inside a category. An expert service in a category with active types is one
-- of them (typeId); services left without a type there are hidden from customers until the expert picks one.

CREATE TABLE "CategoryType" (
    "id" UUID NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CategoryType_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ExpertService" ADD COLUMN "typeId" UUID;

CREATE INDEX "CategoryType_categoryId_sortOrder_idx" ON "CategoryType"("categoryId", "sortOrder");
CREATE UNIQUE INDEX "CategoryType_categoryId_name_key" ON "CategoryType"("categoryId", "name");
CREATE INDEX "ExpertService_typeId_idx" ON "ExpertService"("typeId");

ALTER TABLE "CategoryType" ADD CONSTRAINT "CategoryType_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ExpertService" ADD CONSTRAINT "ExpertService_typeId_fkey" FOREIGN KEY ("typeId") REFERENCES "CategoryType"("id") ON DELETE SET NULL ON UPDATE CASCADE;
