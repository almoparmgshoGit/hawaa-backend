-- CreateTable
CREATE TABLE "AdminAlert" (
    "id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "permission" "AdminPermission" NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "href" TEXT NOT NULL,
    "dedupeKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAlertRead" (
    "alertId" UUID NOT NULL,
    "adminId" UUID NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAlertRead_pkey" PRIMARY KEY ("alertId","adminId")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdminAlert_dedupeKey_key" ON "AdminAlert"("dedupeKey");

-- CreateIndex
CREATE INDEX "AdminAlert_permission_createdAt_idx" ON "AdminAlert"("permission", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "AdminAlert_createdAt_idx" ON "AdminAlert"("createdAt");

-- CreateIndex
CREATE INDEX "AdminAlertRead_adminId_idx" ON "AdminAlertRead"("adminId");

-- AddForeignKey
ALTER TABLE "AdminAlertRead" ADD CONSTRAINT "AdminAlertRead_alertId_fkey" FOREIGN KEY ("alertId") REFERENCES "AdminAlert"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdminAlertRead" ADD CONSTRAINT "AdminAlertRead_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "AdminUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
