-- مساعدة حواء الذكية: provider/model/limit in the settings, encrypted keys per provider, per-customer daily usage.
ALTER TABLE "PlatformSettings"
  ADD COLUMN "aiEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "aiProvider" TEXT,
  ADD COLUMN "aiModel" TEXT,
  ADD COLUMN "aiDailyLimit" INTEGER NOT NULL DEFAULT 30;

ALTER TABLE "PlatformSettings"
  ADD CONSTRAINT "PlatformSettings_ai_provider_check" CHECK ("aiProvider" IS NULL OR "aiProvider" IN ('anthropic', 'openai', 'gemini')),
  ADD CONSTRAINT "PlatformSettings_ai_daily_limit_check" CHECK ("aiDailyLimit" BETWEEN 1 AND 500);

CREATE TABLE "AiProviderKey" (
    "provider" TEXT NOT NULL,
    "keyEnc" TEXT NOT NULL,
    "keyLast4" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AiProviderKey_pkey" PRIMARY KEY ("provider"),
    CONSTRAINT "AiProviderKey_provider_check" CHECK ("provider" IN ('anthropic', 'openai', 'gemini'))
);

CREATE TABLE "AssistantUsage" (
    "userId" UUID NOT NULL,
    "day" TEXT NOT NULL,
    "messages" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "AssistantUsage_pkey" PRIMARY KEY ("userId","day")
);

CREATE INDEX "AssistantUsage_day_idx" ON "AssistantUsage"("day");

ALTER TABLE "AssistantUsage" ADD CONSTRAINT "AssistantUsage_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
