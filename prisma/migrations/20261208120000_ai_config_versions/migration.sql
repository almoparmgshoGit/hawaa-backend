-- CreateTable
CREATE TABLE "AiConfigVersion" (
    "id" UUID NOT NULL,
    "config" JSONB NOT NULL,
    "note" TEXT,
    "adminId" UUID,
    "adminName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiConfigVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiConfigVersion_createdAt_idx" ON "AiConfigVersion"("createdAt");
