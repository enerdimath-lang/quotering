import {
  allowedOrigins,
  AppError,
  assertPermission,
  forbidden,
  notFound,
  assertFeature,
  resolveApiKey,
  resolveSession,
  type ApiKeyActor,
  resolveTenantAccess,
  unauthenticated,
  type ResolvedSession,
  type TenantActor,
} from '@quotering/core';
import { isUuid } from '@quotering/db';
import type { ApiKeyScope, Feature, Permission } from '@quotering/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { App } from '../app';

/**
 * Who may call a route. Every route under /api declares one; the server refuses to start if a
 * route has none, so a new endpoint can never be public by accident.
 */
export type Access =
  | { kind: 'public' }
  | { kind: 'user' }
  /** A member with this permission, in a business whose plan includes the named feature. */
  | { kind: 'tenant'; permission: Permission; feature?: Feature }
  | { kind: 'platform' }
  /** A business's own system, with a key that has this scope. No session, no CSRF header. */
  | { kind: 'apiKey'; scope: ApiKeyScope; feature?: Feature };

export const access = {
  public: { kind: 'public' } as const,
  user: { kind: 'user' } as const,
  platform: { kind: 'platform' } as const,
  tenant: (permission: Permission, feature?: Feature) =>
    (feature ? { kind: 'tenant', permission, feature } : { kind: 'tenant', permission }) as Access,
  apiKey: (scope: ApiKeyScope, feature?: Feature) =>
    (feature ? { kind: 'apiKey', scope, feature } : { kind: 'apiKey', scope }) as Access,
};

declare module 'fastify' {
  interface FastifyContextConfig {
    access?: Access;
  }
  interface FastifyRequest {
    /** The signed-in session, or null. */
    session: ResolvedSession | null;
    /** The caller's role in the business named by the route, set for tenant routes only. */
    actor: TenantActor | null;
    /** The business and scopes of the API key, set for API key routes only. */
    apiActor: ApiKeyActor | null;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-quotering-csrf';

export function sessionCookieName(secure: boolean): string {
  // The __Host- prefix makes browsers refuse the cookie unless it is Secure, host-only and Path=/.
  return secure ? '__Host-qr_session' : 'qr_session';
}

export function setSessionCookie(app: App, reply: FastifyReply, token: string): void {
  const secure = app.deps.config.WEB_ORIGIN.startsWith('https://');
  void reply.setCookie(sessionCookieName(secure), token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: 30 * 24 * 60 * 60,
  });
}

export function clearSessionCookie(app: App, reply: FastifyReply): void {
  const secure = app.deps.config.WEB_ORIGIN.startsWith('https://');
  void reply.clearCookie(sessionCookieName(secure), { path: '/', secure, sameSite: 'lax' });
}

/** The session of a route declared `user`, `tenant` or `platform`. */
export function requireSession(request: FastifyRequest): ResolvedSession {
  if (!request.session) throw unauthenticated();
  return request.session;
}

/** The business of a route declared `apiKey`. */
export function requireApiActor(request: FastifyRequest): ApiKeyActor {
  if (!request.apiActor) throw new Error('Route is not declared with API key access');
  return request.apiActor;
}

/** The actor of a route declared `tenant`. */
export function requireActor(request: FastifyRequest): TenantActor {
  if (!request.actor) throw new Error('Route is not declared with tenant access');
  return request.actor;
}

export function requestMeta(request: FastifyRequest) {
  return { ip: request.ip, userAgent: request.headers['user-agent'] };
}

export function registerAccessControl(app: App): void {
  const origins = new Set(allowedOrigins(app.deps.config));
  const cookieName = sessionCookieName(app.deps.config.WEB_ORIGIN.startsWith('https://'));

  app.decorateRequest('session', null);
  app.decorateRequest('actor', null);
  app.decorateRequest('apiActor', null);

  app.addHook('onRoute', (route) => {
    if (route.url.startsWith('/api/') && !route.config?.access) {
      throw new Error(`Route ${String(route.method)} ${route.url} does not declare its access`);
    }
    if (route.config?.access?.kind === 'tenant' && !route.url.includes(':tenantId')) {
      throw new Error(`Tenant route ${route.url} must contain :tenantId`);
    }
  });

  // Runs before the body is read, so a caller without access cannot make the server take in a large
  // upload, and learns nothing about a route's schema. It runs after the rate limits, which count
  // refused requests too.
  app.addHook('preParsing', async (request) => {
    const rule = request.routeOptions.config.access;
    if (!rule) return;

    // A key is sent by a server, not a browser: no cookie is read and no CSRF header is needed.
    if (rule.kind === 'apiKey') {
      const header = request.headers.authorization ?? '';
      const key = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
      const apiActor = key ? await resolveApiKey(app.identity, key) : null;
      if (!apiActor) throw unauthenticated('A valid API key is required');
      if (!apiActor.scopes.includes(rule.scope)) {
        throw forbidden('This key is not allowed to do this');
      }
      if (rule.feature) await assertFeature(app.identity, apiActor.tenantId, rule.feature);
      request.apiActor = apiActor;
      return;
    }

    if (!SAFE_METHODS.has(request.method)) {
      // A browser cannot add a custom header to a cross-site request without a CORS preflight,
      // and the preflight only succeeds for allowed origins.
      const origin = request.headers.origin;
      if (request.headers[CSRF_HEADER] !== '1' || (origin !== undefined && !origins.has(origin))) {
        throw new AppError('csrf_failed', 'This request was blocked for security reasons');
      }
    }

    const token = request.cookies[cookieName];
    if (token) {
      request.session = await resolveSession(app.identity, token);
    }

    if (rule.kind === 'public') return;
    const session = requireSession(request);

    if (rule.kind === 'platform') {
      if (!session.user.isPlatformAdmin) throw forbidden();
      return;
    }
    if (rule.kind === 'tenant') {
      const { tenantId } = request.params as { tenantId?: string };
      if (!isUuid(tenantId)) throw notFound('Business');
      const actor = await resolveTenantAccess(app.identity, session.user, tenantId);
      assertPermission(actor, rule.permission);
      // The plan is checked after the permission, so a refused caller learns nothing about it.
      if (rule.feature) await assertFeature(app.identity, tenantId, rule.feature);
      request.actor = actor;
    }
  });
}
