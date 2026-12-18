# ADR-0005: Server-side sessions in an HttpOnly cookie

Status: accepted (2026-12-09)

## Decision

- Passwords are hashed with Argon2id. Minimum length 12, checked against a short list of common passwords.
- A session is 32 random bytes sent as a cookie (`HttpOnly`, `Secure` outside local development, `SameSite=Lax`,
  `Path=/`). The database stores only the SHA-256 hash, with the user, creation time, last use, expiry, user agent and
  a truncated IP.
- Idle timeout 7 days, absolute lifetime 30 days. Signing out deletes the session. Changing or resetting a password
  deletes all of the user's sessions.
- State-changing requests need the header `X-QuoteRing-CSRF: 1` and an `Origin` on the allowlist. Browsers do not let
  another site set a custom header without a CORS preflight, and the API's CORS policy allows only the web app origin.
- Sign-in and password reset give the same response for unknown and known emails, and are rate limited per IP and per
  email.
- Email verification and password reset use single-use, hashed, expiring tokens.
- API keys for machine access (Phase 10) are separate: shown once, stored hashed, scoped to one tenant and a list of
  permissions.

## Reasons

- The reference platform kept a 7-day JWT in `localStorage` with no revocation, which exposes the token to any script injection and makes
  sign-out cosmetic. A server-side session can be revoked immediately and is not readable by page scripts.
- The API and the web app are first-party, so a JWT's main benefit (stateless verification by other services) is not
  needed. One indexed lookup per request is cheap.

## Later

Two-factor authentication (TOTP with recovery codes, following the reference platform's good design) and single sign-on are planned for
Phase 12. The session model already supports a "second factor pending" state.
