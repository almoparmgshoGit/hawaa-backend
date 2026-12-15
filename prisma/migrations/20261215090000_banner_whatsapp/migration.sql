-- Banners can open WhatsApp with a prefilled message (البنرات › عند الضغط يفتح › واتساب).
ALTER TABLE "Banner" ADD COLUMN "whatsappPhone" TEXT;
ALTER TABLE "Banner" ADD COLUMN "whatsappMessage" TEXT;
