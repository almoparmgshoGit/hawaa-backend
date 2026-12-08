-- Native SDK checkout: no web widget, so no SRI hash.
ALTER TABLE "Payment" DROP COLUMN "checkoutIntegrity";
