-- Business invariants enforced by the database itself (defence in depth against logic bugs / race conditions).
ALTER TABLE "User" ADD CONSTRAINT "User_wallet_nonneg" CHECK ("walletBalance" >= 0);
ALTER TABLE "User" ADD CONSTRAINT "User_points_nonneg" CHECK ("loyaltyPoints" >= 0);
ALTER TABLE "ExpertService" ADD CONSTRAINT "ExpertService_price_pos" CHECK ("priceHalalas" > 0 AND "durationMinutes" BETWEEN 15 AND 600);
ALTER TABLE "ExpertService" ADD CONSTRAINT "ExpertService_discount_lt_price" CHECK ("discountHalalas" IS NULL OR ("discountHalalas" > 0 AND "discountHalalas" < "priceHalalas"));
ALTER TABLE "ServiceOption" ADD CONSTRAINT "ServiceOption_price_pos" CHECK ("priceHalalas" > 0);
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_amounts_valid" CHECK ("subtotalHalalas" > 0 AND "discountHalalas" >= 0 AND "discountHalalas" <= "subtotalHalalas" AND "totalHalalas" = "subtotalHalalas" - "discountHalalas" AND "depositHalalas" >= 0 AND "depositHalalas" <= "totalHalalas" AND "refundHalalas" >= 0);
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_valid" CHECK ("priceHalalas" > 0 AND "companions" BETWEEN 0 AND 10);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_pos" CHECK ("amountHalalas" > 0);
ALTER TABLE "Review" ADD CONSTRAINT "Review_rating_range" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "Coupon" ADD CONSTRAINT "Coupon_valid" CHECK ("value" > 0 AND ("kind" <> 'PERCENT' OR "value" <= 100) AND "usedCount" >= 0 AND ("usageLimit" IS NULL OR "usedCount" <= "usageLimit") AND "perCustomer" >= 1);
ALTER TABLE "Withdrawal" ADD CONSTRAINT "Withdrawal_amount_pos" CHECK ("amountHalalas" > 0 AND "feeHalalas" >= 0);
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "Settings_singleton" CHECK ("id" = 1);
ALTER TABLE "PlatformSettings" ADD CONSTRAINT "Settings_ranges" CHECK ("depositPct" BETWEEN 0 AND 100 AND "commissionPct" BETWEEN 0 AND 100 AND "commissionPct" <= "depositPct");
