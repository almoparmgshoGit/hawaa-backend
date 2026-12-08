-- Finer admin permissions: sections split out of EXPERTS / CUSTOMERS / FINANCE / CONTENT / SETTINGS / ADMINS.
-- The enum is recreated (not ALTER TYPE ... ADD VALUE) so the new values can be used in this same transaction.
ALTER TYPE "AdminPermission" RENAME TO "AdminPermission_old";
CREATE TYPE "AdminPermission" AS ENUM (
  'CITIES', 'EXPERTS', 'BOOKINGS', 'CUSTOMERS', 'FINANCE', 'CONTENT', 'SETTINGS', 'ADMINS',
  'JOIN_REQUESTS', 'PHOTOS', 'PENALTIES', 'COMPLAINTS', 'REVIEWS', 'LOYALTY', 'WITHDRAWALS', 'REFUNDS',
  'CATALOG', 'COMMISSION', 'COUPONS', 'NOTIFICATIONS', 'POLICIES', 'AUDIT_LOG'
);
ALTER TABLE "AdminRole" ALTER COLUMN "permissions" TYPE "AdminPermission"[] USING ("permissions"::text[]::"AdminPermission"[]);
ALTER TABLE "AdminAlert" ALTER COLUMN "permission" TYPE "AdminPermission" USING ("permission"::text::"AdminPermission");
DROP TYPE "AdminPermission_old";

-- Nobody loses access: a role keeps every page it could open before.
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['JOIN_REQUESTS', 'PHOTOS', 'PENALTIES']::"AdminPermission"[]))
  WHERE 'EXPERTS' = ANY("permissions");
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['COMPLAINTS', 'REVIEWS', 'LOYALTY']::"AdminPermission"[]))
  WHERE 'CUSTOMERS' = ANY("permissions");
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['WITHDRAWALS', 'REFUNDS']::"AdminPermission"[]))
  WHERE 'FINANCE' = ANY("permissions");
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['NOTIFICATIONS', 'COUPONS']::"AdminPermission"[]))
  WHERE 'CONTENT' = ANY("permissions");
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['CATALOG', 'COMMISSION', 'POLICIES']::"AdminPermission"[]))
  WHERE 'SETTINGS' = ANY("permissions");
UPDATE "AdminRole" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['AUDIT_LOG']::"AdminPermission"[]))
  WHERE 'ADMINS' = ANY("permissions");

-- Existing alerts follow their kind's new permission (src/notifications/admin-alerts.ts).
UPDATE "AdminAlert" SET "permission" = 'COMPLAINTS' WHERE "kind" IN ('complaint_new', 'complaint_message');
UPDATE "AdminAlert" SET "permission" = 'REVIEWS' WHERE "kind" = 'review_low';
UPDATE "AdminAlert" SET "permission" = 'WITHDRAWALS' WHERE "kind" IN ('withdrawal_new', 'payout_batch');
UPDATE "AdminAlert" SET "permission" = 'REFUNDS' WHERE "kind" = 'refund_pending';
UPDATE "AdminAlert" SET "permission" = 'JOIN_REQUESTS' WHERE "kind" IN ('join_new', 'join_resubmitted');
UPDATE "AdminAlert" SET "permission" = 'PHOTOS' WHERE "kind" = 'photos_pending';

-- The locked system role (owner) holds every permission.
UPDATE "AdminRole" SET "permissions" = enum_range(NULL::"AdminPermission") WHERE "locked";
