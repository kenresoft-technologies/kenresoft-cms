import type { BetterAuthOptions } from 'better-auth';
import { twoFactor } from 'better-auth/plugins';

// better-auth is pinned to an exact version (not ^) because @better-auth/cli's schema
// generator bundles its own internal better-auth copy rather than using the app's — as of
// 2026-08-26 the CLI's published "latest" is stuck on the 1.4.x line while the main package
// is on 1.7.x, and generating against a newer runtime produced schema missing fields the
// 1.7.x runtime expects (e.g. "issuer" on the account table), which fails at request time,
// not at generate time. Pinning both to the exact version @better-auth/cli generates against
// keeps schema and runtime verified-consistent. Re-check this pin before bumping either
// package — see apps/api/package.json.

// A plain custom field is enough for the role model this CMS actually needs — the full `admin`
// plugin (impersonation, banning, org-level ac statements) is more surface area than the
// owner/admin/editor/author/viewer hierarchy requires, and its own role/ban concepts would
// duplicate rather than replace what's built here (docs/ARCHITECTURE.md §10).
export const authOptions = {
  // Kept under the versioned API prefix (§8) rather than better-auth's default /api/auth.
  basePath: '/api/v1/auth',
  emailAndPassword: {
    enabled: true,
    // Enforced at the authentication layer itself (better-auth's own sign-in handler), not
    // just an Admin UI redirect — see apps/api/src/lib/auth.ts's `emailVerification` config
    // for how the verification email is actually sent, and docs/ARCHITECTURE.md's Changelog
    // for why the first/bootstrap owner gets no exception to this.
    requireEmailVerification: true,
  },
  advanced: {
    defaultCookieAttributes: {
      // better-auth's default (`SameSite=Lax`) is fine when the admin and API share a site,
      // but they don't in every deployment shape this project actually uses: apps/admin has
      // no deployed home yet, so managing a live deployment means running it locally against
      // the remote API (docs in README.md's "Live deployment" section) — genuinely
      // cross-site, not just cross-port, from the browser's perspective. A Lax cookie is
      // still *set* by a cross-site response, but never *sent back* on the next cross-site
      // request, so the very next session check silently fails — the sign-in POST succeeds
      // (a real account gets created/authenticated server-side) while the browser never
      // becomes visibly signed in. `None` requires `Secure` — not just "every real deployment
      // already uses HTTPS", but a hard requirement of the SameSite=None cookie spec itself: a
      // browser drops the cookie outright if Secure isn't literally present in the header,
      // regardless of the connection's actual scheme. better-auth only sets Secure
      // automatically when it infers HTTPS from BETTER_AUTH_URL/the request, which is false
      // for local dev's plain-http Worker — silently breaking sign-in there (caught by the
      // apps/admin Playwright E2E suite: the sign-up API call succeeded and returned a
      // Set-Cookie header, but Chromium never sent it back on the next request, because that
      // header had SameSite=None with no Secure). Forcing secure:true unconditionally is safe
      // specifically because Chromium and other major browsers already treat `localhost` as a
      // secure context and accept a Secure cookie set over plain HTTP there.
      sameSite: 'none',
      secure: true,
    },
  },
  user: {
    additionalFields: {
      // 'none' (the default) = a normal website/application user with NO CMS access — e.g. a
      // Commerce storefront customer signing up through this same better-auth instance. A CMS
      // role is only ever granted by trusted server-side code (bootstrap owner, Add User, the
      // role-change and ownership-transfer routes) — never by the client (input: false rejects
      // it at sign-up AND update-user), and never as a side effect of merely creating an
      // account. requireSession (middleware/require-session.ts) refuses any session whose role
      // isn't a real CMS role on every /admin route.
      role: {
        type: 'string',
        required: true,
        defaultValue: 'none',
        input: false,
      },
      // A disabled account is treated as unauthenticated (require-session.ts) even though its
      // row and history stay intact — distinct from deletion, and from a role demotion, which
      // doesn't affect whether someone can sign in at all.
      disabled: {
        type: 'boolean',
        required: true,
        defaultValue: false,
        input: false,
      },
      // Per-user Developer panel grant (docs in packages/database/schema/auth.ts) — surfaced
      // on session.user like role/disabled so apps/admin/src/lib/developer-mode.ts can read it
      // without a separate fetch. Never client-settable; toggled only via the admin-gated
      // PATCH /api/v1/admin/users/:id/developer-tools-access route.
      developerToolsAccess: {
        type: 'boolean',
        required: true,
        defaultValue: false,
        input: false,
      },
      // Client-settable (unlike every other additionalField above) — a personal "which webmail
      // app should Reply by email open" preference (packages/database/schema/auth.ts has the
      // full rationale), never security-relevant, so there's no reason to route it through an
      // admin-gated route the way role/disabled/developerToolsAccess are. Left unvalidated
      // against a fixed enum here deliberately: an unrecognized value just falls back to a plain
      // mailto: link client-side (apps/admin/src/lib/mail-compose-links.ts), so there's no
      // failure mode worth a server-side rejection for.
      preferredMailClient: {
        type: 'string',
        required: false,
        input: true,
      },
      // Also client-settable, same reasoning as preferredMailClient — a personal contact number
      // the account owner sets for themselves on Profile, purely informational, not used for
      // 2FA/SMS or any security check, so no server-side format validation is enforced here.
      phone: {
        type: 'string',
        required: false,
        input: true,
      },
      // Deliberately input: false — staff-only context set through the admin API
      // (routes/admin/users.ts's PATCH .../notes), never through this client-facing endpoint, so
      // the account owner themselves can never write it via updateUser. returned: false keeps it out
      // of every better-auth response (get-session, sign-in, ...), all of which go to that owner.
      internalNotes: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
    },
  },
  session: {
    additionalFields: {
      // Set by POST /api/v1/admin/security/elevate after a fresh password check, scoped to
      // this one session row (device) rather than the user globally — naturally expires,
      // never client-settable. Gates ownership transfer and disabling an admin
      // (require-elevated-session.ts): better-auth's own session freshness window is a ~24h
      // activity-based thing, not "recently re-entered your password," so it isn't reused here.
      elevatedUntil: {
        type: 'date',
        required: false,
        input: false,
      },
    },
  },
  plugins: [
    // TOTP + backup codes only — no email/SMS OTP (otpOptions left unset), since this app has
    // no SMS provider and the email path would need its own send-email wiring duplicate of
    // apps/api/src/lib/email for a second, less-common 2FA method nobody asked for. The
    // `two_factor`/`user.two_factor_enabled` schema this needs lives in
    // packages/database/schema/auth.ts, shaped to match exactly what this plugin expects.
    twoFactor({
      issuer: 'Kenresoft CMS',
    }),
  ],
} satisfies BetterAuthOptions;
