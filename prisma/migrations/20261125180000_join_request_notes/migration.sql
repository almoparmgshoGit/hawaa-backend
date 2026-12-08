-- Admin notes on join requests (internal, or shared with the applicant).
CREATE TABLE "JoinRequestNote" (
    "id" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "adminId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JoinRequestNote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "JoinRequestNote_requestId_createdAt_idx" ON "JoinRequestNote"("requestId", "createdAt");

ALTER TABLE "JoinRequestNote" ADD CONSTRAINT "JoinRequestNote_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "JoinRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
