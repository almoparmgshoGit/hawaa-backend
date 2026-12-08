-- CreateEnum
CREATE TYPE "ExpertNoteKind" AS ENUM ('WARNING', 'NOTE');

-- CreateTable
CREATE TABLE "ExpertNote" (
    "id" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "kind" "ExpertNoteKind" NOT NULL,
    "text" TEXT NOT NULL,
    "adminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertNote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ExpertNote_expertId_createdAt_idx" ON "ExpertNote"("expertId", "createdAt");

-- AddForeignKey
ALTER TABLE "ExpertNote" ADD CONSTRAINT "ExpertNote_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
