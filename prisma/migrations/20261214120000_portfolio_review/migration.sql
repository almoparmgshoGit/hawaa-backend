-- معرض الأعمال: portfolio photos are moderated like service photos (PENDING → APPROVED / REJECTED).
-- Only PORTFOLIO rows carry a review status; other kinds stay NULL.
ALTER TABLE "StoredFile" ADD COLUMN "reviewStatus" "PhotoStatus";
ALTER TABLE "StoredFile" ADD COLUMN "rejectReason" TEXT;
ALTER TABLE "StoredFile" ADD COLUMN "reviewedAt" TIMESTAMP(3);
ALTER TABLE "StoredFile" ADD COLUMN "reviewedById" UUID;

-- Photos uploaded before moderation existed are approved as-is (no surprise backlog for admins).
UPDATE "StoredFile" SET "reviewStatus" = 'APPROVED', "reviewedAt" = NOW() WHERE "kind" = 'PORTFOLIO';

CREATE INDEX "StoredFile_reviewStatus_createdAt_idx" ON "StoredFile"("reviewStatus", "createdAt");
