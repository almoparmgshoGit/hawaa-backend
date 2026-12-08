-- Bookings are confirmed on booking (no expert accept step): active services still waiting for an accept are confirmed.
-- Declined ones keep waiting for the admins.
UPDATE "BookingItem"
SET "acceptedAt" = NOW()
WHERE "status" = 'ACTIVE' AND "acceptedAt" IS NULL AND "declinedAt" IS NULL;
