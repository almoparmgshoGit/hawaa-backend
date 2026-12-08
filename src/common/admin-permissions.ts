import { AdminPermission } from '../generated/prisma/enums.js';

export const ALL_ADMIN_PERMISSIONS = Object.values(AdminPermission);

/**
 * What a role can actually do. The locked system role (owner / مالك المنصة) always holds every permission, including
 * ones added later, whatever its stored list says.
 */
export const effectivePermissions = (role: { locked: boolean; permissions: AdminPermission[] }): AdminPermission[] =>
  role.locked ? ALL_ADMIN_PERMISSIONS : role.permissions;
