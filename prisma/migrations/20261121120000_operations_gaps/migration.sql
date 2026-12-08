-- Operational gaps from the requirements doc:
--  1) service area per city (booking pin must be inside);  2) auto-complete of services the expert set off for;
--  3) bank-transfer proof on withdrawals;  4) complaint assignment + first response time;
--  5) versioned terms / privacy / cancellation policies and which version each user accepted.

-- 1) City service area
ALTER TABLE "City" ADD COLUMN "centerLat" DOUBLE PRECISION,
ADD COLUMN "centerLng" DOUBLE PRECISION,
ADD COLUMN "radiusKm" INTEGER;
ALTER TABLE "City" ADD CONSTRAINT "City_area_complete" CHECK (
  ("centerLat" IS NULL AND "centerLng" IS NULL AND "radiusKm" IS NULL)
  OR ("centerLat" BETWEEN -90 AND 90 AND "centerLng" BETWEEN -180 AND 180 AND "radiusKm" BETWEEN 1 AND 300)
);

-- 2) Auto-complete
ALTER TABLE "PlatformSettings" ADD COLUMN "autoCompleteHours" INTEGER NOT NULL DEFAULT 12;

-- 3) Transfer proof
ALTER TYPE "FileKind" ADD VALUE 'RECEIPT';
ALTER TABLE "Withdrawal" ADD COLUMN "receiptFileId" UUID,
ADD COLUMN "transferRef" TEXT;

-- 4) Complaint assignment
ALTER TABLE "Complaint" ADD COLUMN "assignedAt" TIMESTAMP(3),
ADD COLUMN "assignedToId" UUID,
ADD COLUMN "firstResponseAt" TIMESTAMP(3);
CREATE INDEX "Complaint_assignedToId_status_idx" ON "Complaint"("assignedToId", "status");
ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- Existing complaints: first response = first admin message.
UPDATE "Complaint" c SET "firstResponseAt" = m.first
FROM (SELECT "complaintId", MIN("createdAt") AS first FROM "ComplaintMessage" WHERE "fromKind" = 'admin' GROUP BY "complaintId") m
WHERE m."complaintId" = c.id;

-- 5) Policies
CREATE TYPE "PolicyKind" AS ENUM ('TERMS', 'PRIVACY', 'CANCELLATION');
CREATE TABLE "PolicyDocument" (
    "id" UUID NOT NULL,
    "kind" "PolicyKind" NOT NULL,
    "version" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedById" UUID,
    CONSTRAINT "PolicyDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PolicyDocument_version_positive" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "PolicyDocument_kind_version_key" ON "PolicyDocument"("kind", "version");
ALTER TABLE "PolicyDocument" ADD CONSTRAINT "PolicyDocument_publishedById_fkey" FOREIGN KEY ("publishedById") REFERENCES "AdminUser"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "User" ADD COLUMN "privacyVersion" INTEGER,
ADD COLUMN "termsVersion" INTEGER;
