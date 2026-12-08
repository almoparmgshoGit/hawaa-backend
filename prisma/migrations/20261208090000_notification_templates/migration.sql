-- قوالب الإشعارات: admin overrides of automatic notification texts + SMS per template.
CREATE TABLE "NotificationTemplate" (
    "id" TEXT NOT NULL,
    "title" TEXT,
    "body" TEXT,
    "sms" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "NotificationTemplate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "NotificationTemplate_title_len" CHECK ("title" IS NULL OR char_length("title") BETWEEN 1 AND 80),
    CONSTRAINT "NotificationTemplate_body_len" CHECK ("body" IS NULL OR char_length("body") BETWEEN 1 AND 300)
);
