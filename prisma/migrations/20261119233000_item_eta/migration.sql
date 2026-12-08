-- Expected arrival time of the expert, shown to the customer.
ALTER TABLE "BookingItem" ADD COLUMN "etaAt" TIMESTAMP(3);
