-- An expert can serve several cities: serviceCityIds (serviceCityId stays = the first, for older app builds).
ALTER TABLE "ExpertProfile" ADD COLUMN "serviceCityIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "JoinRequest" ADD COLUMN "serviceCityIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

UPDATE "ExpertProfile" SET "serviceCityIds" = ARRAY["serviceCityId"] WHERE "serviceCityId" IS NOT NULL;
UPDATE "JoinRequest" SET "serviceCityIds" = ARRAY["serviceCityId"];

CREATE INDEX "ExpertProfile_serviceCityIds_idx" ON "ExpertProfile" USING GIN ("serviceCityIds");
