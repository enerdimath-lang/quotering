import { z } from 'zod';
import { pageOf } from './pagination';
import { TENANT_ROLES } from './permissions';
import { FEATURES, PLANS } from './plans';

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 200;

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('Enter a valid email address'));

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Use at most ${PASSWORD_MAX_LENGTH} characters`);

export const personNameSchema = z.string().trim().min(1, 'Enter a name').max(120);
export const businessNameSchema = z.string().trim().min(2, 'Enter the business name').max(120);
export const tokenSchema = z.string().min(20).max(200);
export const roleSchema = z.enum(TENANT_ROLES);
export const idSchema = z.uuid();

// ---- Auth ----

export const registerRequestSchema = z.object({
  name: personNameSchema,
  email: emailSchema,
  password: passwordSchema,
  businessName: businessNameSchema,
});
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z.object({
  email: emailSchema,
  // Not `passwordSchema`: a too-short password must fail as "incorrect", not as a validation hint.
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const forgotPasswordRequestSchema = z.object({ email: emailSchema });
export const resetPasswordRequestSchema = z.object({
  token: tokenSchema,
  password: passwordSchema,
});
export const changePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: passwordSchema,
});
export const verifyEmailRequestSchema = z.object({ token: tokenSchema });

export const membershipSummarySchema = z.object({
  tenantId: idSchema,
  tenantName: z.string(),
  tenantSlug: z.string(),
  tenantStatus: z.enum(['active', 'suspended']),
  role: roleSchema,
  /** What the business's plan allows. The API checks again on every request. */
  features: z.array(z.enum(FEATURES)).optional(),
});
export type MembershipSummary = z.infer<typeof membershipSummarySchema>;

export const meResponseSchema = z.object({
  user: z.object({
    id: idSchema,
    email: z.string(),
    name: z.string(),
    emailVerified: z.boolean(),
    isPlatformAdmin: z.boolean(),
    /** Whether signing in needs a code from an authenticator app. */
    mfaEnabled: z.boolean().optional(),
  }),
  memberships: z.array(membershipSummarySchema),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

// ---- Two-step sign-in ----

/** The password was right; a code from the authenticator app, or a recovery code, is needed. */
export const mfaChallengeSchema = z.object({
  mfaRequired: z.literal(true),
  /** Proves the password step. Valid for five minutes and five tries. */
  challenge: z.string(),
});
export const loginResponseSchema = z.union([meResponseSchema, mfaChallengeSchema]);
export type LoginResponse = z.infer<typeof loginResponseSchema>;

/** Six digits from the app, or a recovery code such as k7m2-x9qp. */
export const mfaCodeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(\d{6}|[a-z2-7]{4}-[a-z2-7]{4})$/, 'Enter the 6-digit code, or a recovery code');
export const loginMfaRequestSchema = z.object({
  challenge: z.string().min(20).max(200),
  code: mfaCodeSchema,
});
export const mfaSetupResponseSchema = z.object({
  /** For typing into the app by hand. */
  secret: z.string(),
  /** For a QR code. */
  otpauthUrl: z.string(),
});
export const mfaEnableRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Enter the 6-digit code'),
});
export const mfaEnableResponseSchema = z.object({
  /** Shown once. Each works once, in place of a code from the app. */
  recoveryCodes: z.array(z.string()),
});
export const mfaDisableRequestSchema = z.object({
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  code: mfaCodeSchema,
});

export const sessionSummarySchema = z.object({
  id: idSchema,
  current: z.boolean(),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime(),
  userAgent: z.string().nullable(),
});
export const sessionListSchema = z.object({ items: z.array(sessionSummarySchema) });
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

// ---- Invitations ----

export const invitationPreviewSchema = z.object({
  tenantName: z.string(),
  email: z.string(),
  role: roleSchema,
  /** True when an account already exists for this address; the person must sign in to accept. */
  accountExists: z.boolean(),
});
export type InvitationPreview = z.infer<typeof invitationPreviewSchema>;

export const acceptInvitationRequestSchema = z.object({
  token: tokenSchema,
  name: personNameSchema.optional(),
  password: passwordSchema.optional(),
});

export const createInvitationRequestSchema = z.object({ email: emailSchema, role: roleSchema });
export const invitationSchema = z.object({
  id: idSchema,
  email: z.string(),
  role: roleSchema,
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export const invitationListSchema = z.object({ items: z.array(invitationSchema) });
export type Invitation = z.infer<typeof invitationSchema>;

// ---- Tenant ----

export const tenantSchema = z.object({
  id: idSchema,
  name: z.string(),
  slug: z.string(),
  status: z.enum(['active', 'suspended']),
  createdAt: z.iso.datetime(),
});
export type Tenant = z.infer<typeof tenantSchema>;

export const updateTenantRequestSchema = z.object({ name: businessNameSchema });

export const memberSchema = z.object({
  id: idSchema,
  userId: idSchema,
  name: z.string(),
  email: z.string(),
  role: roleSchema,
  status: z.enum(['active', 'disabled']),
  joinedAt: z.iso.datetime(),
});
export const memberListSchema = z.object({ items: z.array(memberSchema) });
export type Member = z.infer<typeof memberSchema>;

export const updateMemberRequestSchema = z
  .object({ role: roleSchema.optional(), status: z.enum(['active', 'disabled']).optional() })
  .refine((value) => value.role !== undefined || value.status !== undefined, {
    message: 'Provide a role or a status',
  });

// ---- Audit ----

export const auditEventSchema = z.object({
  id: idSchema,
  action: z.string(),
  actorUserId: idSchema.nullable(),
  actorName: z.string().nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});
export const auditEventPageSchema = pageOf(auditEventSchema);
export type AuditEvent = z.infer<typeof auditEventSchema>;

// ---- Platform ----

export const platformTenantSchema = tenantSchema.extend({
  suspendedReason: z.string().nullable(),
  memberCount: z.number().int(),
  plan: z.enum(PLANS),
});
export const platformTenantPageSchema = pageOf(platformTenantSchema);
export type PlatformTenant = z.infer<typeof platformTenantSchema>;

export const suspendTenantRequestSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason').max(500),
});

export const platformUserSchema = z.object({
  id: idSchema,
  email: z.string(),
  name: z.string(),
  status: z.enum(['active', 'disabled']),
  isPlatformAdmin: z.boolean(),
  emailVerified: z.boolean(),
  mfaEnabled: z.boolean(),
  tenantCount: z.number().int(),
  createdAt: z.iso.datetime(),
});
export const platformUserPageSchema = pageOf(platformUserSchema);
export type PlatformUser = z.infer<typeof platformUserSchema>;

export const searchQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
});

export const okResponseSchema = z.object({ ok: z.literal(true) });
