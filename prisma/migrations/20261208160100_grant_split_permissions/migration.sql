-- Permissions split out of existing ones go to every role that held the original, so nobody loses what they could do.
-- Sensitive new ones (VIEW_PHONES, INTEGRATIONS, SEND_SMS) are granted to no one: owner (locked) holds all permissions anyway.
UPDATE "AdminRole" SET permissions = array_append(permissions, 'CANCEL_BOOKINGS')
  WHERE NOT locked AND 'BOOKINGS' = ANY(permissions) AND NOT 'CANCEL_BOOKINGS' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'SETTLE_DUES')
  WHERE NOT locked AND 'WITHDRAWALS' = ANY(permissions) AND NOT 'SETTLE_DUES' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'BLOCK_ACCOUNTS')
  WHERE NOT locked AND ('EXPERTS' = ANY(permissions) OR 'CUSTOMERS' = ANY(permissions)) AND NOT 'BLOCK_ACCOUNTS' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'COMMISSION_EXEMPT')
  WHERE NOT locked AND 'EXPERTS' = ANY(permissions) AND NOT 'COMMISSION_EXEMPT' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'ADJUST_POINTS')
  WHERE NOT locked AND 'LOYALTY' = ANY(permissions) AND NOT 'ADJUST_POINTS' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'FINANCE_HOME')
  WHERE NOT locked AND 'FINANCE' = ANY(permissions) AND NOT 'FINANCE_HOME' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'REPLY_COMPLAINTS')
  WHERE NOT locked AND 'COMPLAINTS' = ANY(permissions) AND NOT 'REPLY_COMPLAINTS' = ANY(permissions);
UPDATE "AdminRole" SET permissions = array_append(permissions, 'DELETE_DATA')
  WHERE NOT locked AND NOT 'DELETE_DATA' = ANY(permissions);
