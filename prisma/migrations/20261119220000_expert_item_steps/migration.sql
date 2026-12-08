-- Expert's steps on a booked service: accept → on the way → complete.
ALTER TABLE "BookingItem" ADD COLUMN "acceptedAt" TIMESTAMP(3);
ALTER TABLE "BookingItem" ADD COLUMN "departedAt" TIMESTAMP(3);

-- Services already delivered count as accepted and on the way (keeps history consistent with the new order of steps).
UPDATE "BookingItem" SET "acceptedAt" = COALESCE("completedAt", "startsAt"), "departedAt" = COALESCE("completedAt", "startsAt") WHERE status = 'COMPLETED';

-- Guards: the steps happen in order.
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_steps_order" CHECK (
  ("departedAt" IS NULL OR "acceptedAt" IS NOT NULL)
  AND ("completedAt" IS NULL OR "completedBy" = 'admin' OR "departedAt" IS NOT NULL)
);
