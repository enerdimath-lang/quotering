/** Roles a user can hold inside one business. */
export const TENANT_ROLES = ['owner', 'admin', 'dispatcher', 'technician', 'analyst'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

export const ROLE_LABELS: Record<TenantRole, string> = {
  owner: 'Owner',
  admin: 'Office manager',
  dispatcher: 'Dispatcher',
  technician: 'Technician',
  analyst: 'Read-only analyst',
};

export const ROLE_DESCRIPTIONS: Record<TenantRole, string> = {
  owner: 'Full access, including billing and removing other owners.',
  admin: 'Manages leads, conversations, bookings, settings and the team.',
  dispatcher: 'Handles leads, conversations, the calendar and job handoffs.',
  technician: 'Sees assigned jobs and pre-visit briefs, and adds photos and notes to them.',
  analyst: 'Views reports. Cannot change anything.',
};

/**
 * Every action the server can authorise. A route names exactly one of these. The list is fixed in
 * code: tenants choose which role a person has, not what a role may do.
 */
export const PERMISSIONS = [
  'tenant:read',
  'tenant:update',
  'members:read',
  'members:manage',
  'owners:manage',
  'audit:read',
  'billing:manage',
  'settings:read',
  'settings:write',
  'pricing:read',
  'pricing:write',
  'ai:configure',
  'integrations:read',
  'integrations:manage',
  'leads:read',
  'leads:write',
  'leads:assign',
  'contacts:read',
  'contacts:write',
  'contacts:delete',
  'conversations:read',
  'conversations:write',
  'calls:read',
  'appointments:read',
  'appointments:read_assigned',
  'appointments:write',
  'quotes:read',
  'quotes:write',
  'quotes:approve',
  'evidence:read',
  'evidence:add',
  'evidence:review',
  'reports:read',
  'reports:export',
  'campaigns:manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const all = new Set<Permission>(PERMISSIONS);
const without = (...excluded: Permission[]) =>
  new Set<Permission>(PERMISSIONS.filter((p) => !excluded.includes(p)));

export const ROLE_PERMISSIONS: Record<TenantRole, ReadonlySet<Permission>> = {
  owner: all,
  admin: without('owners:manage', 'billing:manage'),
  dispatcher: new Set<Permission>([
    'tenant:read',
    'members:read',
    'settings:read',
    // They write quotes, so they need the prices. Changing prices stays with managers.
    'pricing:read',
    'leads:read',
    'leads:write',
    'leads:assign',
    'contacts:read',
    'contacts:write',
    'conversations:read',
    'conversations:write',
    'calls:read',
    'appointments:read',
    'appointments:read_assigned',
    'appointments:write',
    'quotes:read',
    'quotes:write',
    'evidence:read',
    'evidence:add',
  ]),
  // Technicians see what they are assigned. They do not see pricing settings, the lead list or reports.
  technician: new Set<Permission>([
    'tenant:read',
    'appointments:read_assigned',
    'evidence:read',
    'evidence:add',
  ]),
  analyst: new Set<Permission>(['tenant:read', 'reports:read']),
};

export function roleHasPermission(role: TenantRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/** Roles a person with `actorRole` may grant, change or remove. */
export function manageableRoles(actorRole: TenantRole): TenantRole[] {
  if (roleHasPermission(actorRole, 'owners:manage')) return [...TENANT_ROLES];
  if (roleHasPermission(actorRole, 'members:manage')) {
    return TENANT_ROLES.filter((role) => role !== 'owner');
  }
  return [];
}
