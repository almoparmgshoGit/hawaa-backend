-- AlterEnum
ALTER TYPE "JoinStatus" ADD VALUE 'CHANGES_REQUESTED';

-- AlterTable
ALTER TABLE "JoinRequest" ADD COLUMN     "changeFields" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "changeNote" TEXT,
ADD COLUMN     "changesRequestedAt" TIMESTAMP(3),
ADD COLUMN     "changesRequestedById" UUID,
ADD COLUMN     "rejectNote" TEXT,
ADD COLUMN     "resubmittedAt" TIMESTAMP(3),
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;
