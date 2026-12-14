-- Push tokens of devices that allowed notifications, signed in or not (guests too) — for app-wide pushes like «تحديث جديد».
CREATE TABLE "DevicePushToken" (
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DevicePushToken_pkey" PRIMARY KEY ("token")
);

CREATE INDEX "DevicePushToken_lastSeenAt_idx" ON "DevicePushToken"("lastSeenAt");

-- Devices already registered by signed-in users get app-wide pushes too.
INSERT INTO "DevicePushToken" ("token", "platform", "createdAt", "lastSeenAt")
SELECT "token", "platform", "createdAt", "lastSeenAt" FROM "PushToken"
ON CONFLICT ("token") DO NOTHING;
