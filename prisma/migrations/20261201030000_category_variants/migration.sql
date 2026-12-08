-- أصناف القسم (مثلاً شعر › قصير / متوسط / طويل): admin-defined; experts price each one, customers pick one.

-- AlterTable
ALTER TABLE "Category" ADD COLUMN "variantsTitle" TEXT;

-- CreateTable
CREATE TABLE "CategoryVariant" (
    "id" UUID NOT NULL,
    "categoryId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CategoryVariant_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "ServiceOption" ADD COLUMN "variantId" UUID;

-- CreateIndex
CREATE INDEX "CategoryVariant_categoryId_sortOrder_idx" ON "CategoryVariant"("categoryId", "sortOrder");
CREATE UNIQUE INDEX "CategoryVariant_categoryId_name_key" ON "CategoryVariant"("categoryId", "name");
CREATE INDEX "ServiceOption_variantId_idx" ON "ServiceOption"("variantId");

-- AddForeignKey
ALTER TABLE "CategoryVariant" ADD CONSTRAINT "CategoryVariant_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "Category"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ServiceOption" ADD CONSTRAINT "ServiceOption_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "CategoryVariant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
