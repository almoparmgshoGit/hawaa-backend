-- إجازات الخبيرة: a date (the whole day or an hour range) when she takes no new bookings. Existing bookings stay.

CREATE TABLE "ExpertTimeOff" (
    "id" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "date" TEXT NOT NULL,
    "fromSlot" TEXT,
    "toSlot" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertTimeOff_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ExpertTimeOff_expertId_date_idx" ON "ExpertTimeOff"("expertId", "date");

ALTER TABLE "ExpertTimeOff" ADD CONSTRAINT "ExpertTimeOff_expertId_fkey" FOREIGN KEY ("expertId") REFERENCES "ExpertProfile"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
