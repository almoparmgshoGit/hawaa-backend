-- Admin moderation of expert services: a blocked service is hidden from customers and the expert cannot re-enable it.
ALTER TABLE "ExpertService" ADD COLUMN "blockedAt" TIMESTAMP(3),
ADD COLUMN "blockReason" TEXT,
ADD COLUMN "blockedById" UUID;
