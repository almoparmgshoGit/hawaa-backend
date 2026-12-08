-- «نسيت كلمة المرور» moves from an emailed link to an SMS code.
-- Outstanding email-link tokens are meaningless under the new scheme (they're short-lived, single-use
-- reset requests, not account data), so they're dropped before the NOT NULL column is added.
DELETE FROM "AdminPasswordReset";

-- AlterTable
ALTER TABLE "AdminPasswordReset" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "codeHash" TEXT NOT NULL;

-- AlterTable
ALTER TABLE "AdminUser" ADD COLUMN     "phone" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "AdminUser_phone_key" ON "AdminUser"("phone");
