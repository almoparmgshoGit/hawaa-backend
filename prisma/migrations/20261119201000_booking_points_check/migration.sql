-- Loyalty points are a second discount: total = subtotal − coupon discount − points value.
ALTER TABLE "Booking" DROP CONSTRAINT "Booking_amounts_valid";
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_amounts_valid" CHECK (
  "subtotalHalalas" > 0
  AND "discountHalalas" >= 0
  AND "pointsRedeemed" >= 0
  AND "pointsHalalas" >= 0
  AND ("pointsHalalas" = 0) = ("pointsRedeemed" = 0)
  AND "discountHalalas" + "pointsHalalas" <= "subtotalHalalas"
  AND "totalHalalas" = "subtotalHalalas" - "discountHalalas" - "pointsHalalas"
  AND "depositHalalas" >= 0
  AND "depositHalalas" <= "totalHalalas"
  AND "refundHalalas" >= 0
);
