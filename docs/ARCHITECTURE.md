# Kenresoft CMS — Architecture & Technical Specification

> The published, maintained documentation is at https://docs.kenresoft.com/cms/. This file is the in-repo design source of truth: https://docs.kenresoft.com/cms/concepts/architecture/.

Vision: Cloudflare-native, API-first, reusable, scalable, open-source-ready CMS
Status: Implemented and maintained. The Changelog below records each design decision and why;
user-facing release notes are in `CHANGELOG.md`.

## Changelog

**v0.25 (2026-12-25)** — videos in the Media Library (§14). A video is a `media` row like any other
(`content_type = 'video/mp4'`, plus `duration` and `poster_key`, migration `0062_silky_kinsey_walden.sql`), but it is
uploaded and served differently. **Upload**: `POST /api/v1/admin/media/videos` takes the raw file as the request body and
streams it into R2, because a video doesn't fit in a Worker's memory; `lib/video-metadata.ts` then reads only the boxes it
needs back out of R2 to confirm H.264 (with AAC, MP3 or Opus sound, or none), size and length, and a refused file is deleted again. The
limit is 95 MB, under Cloudflare's 100 MB request limit on Free and Pro plans. **Serving**: a video has no permanent public
address, on purpose. `/public/media/:id/playback` signs a two-hour, item-scoped link (`lib/playback-token.ts`, sharing
`lib/signed-token.ts` with preview tokens but under its own derived key, so neither can stand in for the other), and
`/public/media/:id/stream` answers Range requests for it, refusing any `Sec-Fetch-Dest` other than a media element's.
Bytes are never put in the public cache. **Not built**: transcoding, adaptive streaming and DRM. Cloudflare Stream is the
place to go if a deployment needs those, at a cost per minute that short clips don't justify.

**v0.24 (2026-09-20)** — one identity system across the CMS and its plugins. Normal website/
application users (e.g. Commerce storefront customers) are now plain better-auth `user` rows with the
new `'none'` role (no CMS access) — the default for every new account, so a public sign-up can never
confer a CMS role (previously a public sign-up defaulted to `editor`). Only trusted server-side code
grants a CMS role (bootstrap Owner, Add User, the admin role route, ownership transfer); `role` stays
`input: false` in better-auth's `additionalFields`. `requireSession` returns 403 for any signed-in
user without a real CMS role, so every `/admin` and plugin-admin route refuses website users
server-side. The Owner is invisible to everyone else: absent from the users list and (for non-owners)
the audit log, and every direct lookup or mutation of the Owner by a non-Owner is an indistinguishable
404 (`getUserVisibleTo`, `apps/api/src/repositories/users.ts`); Admin/Editor/Viewer are deliberately not
ranked against each other for visibility. Commerce's own customer accounts, sessions and verification/
reset tokens were removed (`docs/PLUGINS.md`): migration `0051_unified_identity.sql` turns every legacy
customer into a core user (same id, same password hash, `none` role), re-points carts/orders/addresses at
the user id and drops `plugin_commerce_customers`/`_customer_sessions`/`_customer_tokens`. Also fixed:
a public sign-up for an already-registered email 500'd (the sign-up audit hook wrote an audit row for
better-auth's synthetic anti-enumeration user, violating the audit_log→user foreign key).

**v0.23 (2026-09-16)** — a security-hardening pass across six areas found in a repository audit,
plus two focused feature additions. **Secure first-owner bootstrap (P0)**: removed the
`databaseHooks.user.create.before` hook that granted "owner" to a bare first signup
(`apps/api/src/lib/auth.ts`) — a fresh installation now starts uninitialized, and the first Owner
is created only through a one-time bootstrap flow (`POST /api/v1/system/bootstrap/request` then
`.../bootstrap/complete`, `apps/api/src/routes/system/bootstrap-owner.ts`): a randomly generated,
SHA-256-hashed, 30-minute token, logged only to this deployment's own server output (never
returned over HTTP), single-use via a conditional-update-plus-check-returned-rows consumption.
`examples/astro-site/scripts/seed.mjs` no longer defaults to `owner@example.com`/
`correct-horse-battery-staple` — it now requires `SEED_OWNER_EMAIL`/`SEED_OWNER_PASSWORD`/
`SEED_BOOTSTRAP_TOKEN` explicitly and refuses to run otherwise. **Admin CSRF/Origin protection**:
a new `requireTrustedOrigin()` middleware (`apps/api/src/middleware/require-trusted-origin.ts`,
mirroring `packages/plugin-ecommerce`'s existing `requireTrustedOriginForMutations`) is applied
globally to every `/api/v1/admin/*` mutation — a present-but-not-allow-listed `Origin` is
rejected (403); a missing `Origin` (non-browser clients) passes through; GET/HEAD and every
non-admin route are unaffected. **Forms/Submissions RBAC**: a new `requireFormsAccess()`
middleware (`apps/api/src/middleware/require-forms-access.ts`) applied to every route in
`routes/admin/forms.ts` and `routes/admin/submissions.ts` — Owner/Admin/Editor get full
read+editorial access, Viewer keeps read-only, and Author now gets **no** Forms/Submissions
access at all (not even read), matching the documented model below rather than the Entries-style
role floor those routes previously (and incorrectly) inherited by having no gate at all.
**Submission reply stored XSS**: replies' `bodyHtml` is now sanitized server-side before it's
ever sent or persisted (`apps/api/src/lib/html-sanitizer.ts`) — a small dependency-free,
quote-aware tokenizer (a `sanitize-html`/`htmlparser2` first attempt failed under
`@cloudflare/vitest-pool-workers`' own module loader) enforcing a strict tag/attribute allow-list
and rejecting `javascript:`/`data:`/`vbscript:` (and any other non-http(s)/mailto) hrefs. **Site
Builder URL safety**: a new shared `safeUrlSchema()` (`packages/contracts/schemas/safe-url.ts`)
applied to every block/link URL field found in the audit — Hero's `ctaUrl`, CTA's `buttonUrl`,
and Structured Settings' social/navigation/footer link URLs — allowing relative paths and
http(s)/mailto while rejecting `javascript:`/`data:`/`vbscript:`/protocol-relative URLs at the
contract boundary, not only in the Admin UI. **Webhook egress hardening (SSRF)**: a new
`apps/api/src/lib/ssrf-guard.ts` blocks loopback/RFC1918/link-local (including the
169.254.169.254 cloud metadata address)/multicast/unspecified/reserved destinations by default,
both at webhook create/update time and again immediately before every dispatch attempt (defense
in depth against a destination whose meaning changed since creation); a new per-webhook
`allowPrivateDestinations` column (default `false`, additive) is the explicit opt-in for a
deployment that deliberately needs an internal target. `lib/webhooks.ts`'s delivery path also
gained a 10s timeout (`AbortController`), manual redirect handling (`redirect: 'manual'`, each
hop re-validated against the same SSRF guard, capped at 3 hops), and a bounded response-body
read (1KB) so a subscriber can't hold the Worker invocation open indefinitely.

Two focused feature additions, reviewed against the existing media/entries/reusable-blocks/
contracts/API/admin/Astro architecture before implementation. **Media folders**: a new
`media_folders` table (flat, non-nested by design) and a nullable `media.folderId`
(`onDelete: 'set null'` — deleting a folder never deletes or orphans its files, they simply
become unfiled again; every pre-existing media row keeps working unmodified with `folderId:
null`). Admin CRUD (`/api/v1/admin/media-folders`) plus a move-multiple-items endpoint
(`POST /api/v1/admin/media/move`); the Media Library and Media Picker both gained a folder
filter, and the Library gained a folder-management dialog and bulk move. A new
`GET /api/v1/public/media/folders/{slug}` lets a frontend fetch a named collection (e.g.
"home-page-hero") explicitly rather than guessing at ids from the flat library, edge-cached and
invalidated the same way `public-cache.ts`'s other domains are; `@kenresoft-cms/astro` gained
`media.byFolder({slug})`.

One real bug found and fixed during implementation, not hypothetical: drizzle-kit's generated
migration for the new `media.folder_id` column (`ALTER TABLE media ADD folder_id text REFERENCES
media_folders(id)`) silently omitted the `ON DELETE SET NULL` clause the schema itself declares
— a real limitation of `ALTER TABLE ADD COLUMN` migration generation, not a hand-authoring
mistake — confirmed by a real D1 test (deleting a folder with media in it 500'd on the FK
constraint instead of setting `folder_id` to null). Fixed by hand-editing the generated
migration SQL to add the clause explicitly before it was ever applied anywhere.

Verified: `pnpm typecheck`/`pnpm lint` clean workspace-wide; new regression tests for every one
of the six security fixes (`installation-bootstrap.test.ts`, `admin-origin-check.test.ts`,
`forms-rbac.test.ts`, the XSS case added to `forms-routes.test.ts`, `site-builder-url-
safety.test.ts`, `webhook-ssrf.test.ts`) and the media-folders feature addition (`media-folders-
routes.test.ts`), plus the pre-existing suite re-run to confirm no
regressions — see this repo's own PR/commit history for the exact pass/fail counts at the time
of this change, since a live count would go stale here immediately.

**v0.22 (2026-09-14)** — a production hardening pass over the schema-driven frontend/
site-builder initiative (Phase 10's hardening half, `docs/SITE_BUILDER.md` §25; the
"patterns/presets" half and Phase 9's plugin-contributed block types both stay deliberately
not started, per §9's own explicit deferral and direct user sign-off). Found and fixed a real,
previously-undiscovered data-loss bug spanning four update schemas
(`updateReusableBlockSchema`, `updateTemplateSchema`, `updateFieldDefinitionSchema`,
`updateFormFieldSchema`): each was derived via `createXSchema.partial()`, which widens a
field's type to optional but does not strip an already-present `.default(...)` on the base
schema — so a PATCH genuinely omitting that one field still silently wrote the default (`{}`,
`[]`, or `false`) over real data. Never visible in the shipped admin UI (every caller already
resends full payloads), but a real defect for any other caller sending a genuinely partial
update. Fixed by replacing all four with hand-written schemas (no `.default()`, matching
`updatePageSchema`'s already-correct pattern); every other `.partial()` use in the workspace was
audited and confirmed unaffected. A second, smaller gap closed in the same pass: reusable
blocks' `config` is now validated against its own block type's schema
(`BLOCK_CONFIG_SCHEMAS`), matching what Pages/Templates already enforce. See
`docs/SITE_BUILDER.md` §25 for the full implementation record.

**v0.21 (2026-09-14)** — Phase 8 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): `BlockTreeEditor.tsx`'s editing UI gained drag-and-drop reordering
(dnd-kit, mirroring `ContentTypeDetailPage.tsx`'s existing field-reorder pattern), duplicate,
and undo/redo, replacing Phase 3's button-based add/remove/reorder UI. Per §14 decision #3's
own requirement, the underlying `(blocks, onChange)` controlled-component contract and the
Page/Block data model are completely unchanged — this is `apps/admin` editing-UI code only, no
API/contract/database change. Every page composing a block tree (Page Editor, Templates) gains
the new UI automatically, since both already delegate to the one shared `BlockTreeEditor`
component. See `docs/SITE_BUILDER.md` §24 for the full implementation record.

**v0.20 (2026-09-14)** — Phase 7 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): real rendering of a Page's block tree, closing §6.5's "not yet
rendered by a frontend" gap. Deliberately deviates from this document's own original Phase 7
sketch (SDK-shipped `<PageRenderer>`/`<BlockRenderer>` components): `@kenresoft-cms/astro`
stays framework-agnostic (Phase 1's own established design principle) and gained only
`resolveSiteRoute()` (layers an exact-match Page-route check on top of Phase 2's unchanged
`resolveRoute()`) and a developer-override-only block-renderer registry
(`registerBlockRenderer()`/`resolveBlockRenderer()`); the actual Astro components and the
`examples/astro-site` catch-all route (`[...route].astro`) live in the example site itself. A
new `GET /api/v1/public/reusable-blocks/:id` route closes a previously-undiscovered gap: a
`reusableBlockRef` block needs its referenced block's live type/config at render time, and no
public route for reusable blocks existed until now. A real test-infrastructure bug was found and
fixed verifying this route's own test file: an unread `SELF.fetch()` response body left the
cache middleware's `ctx.waitUntil(cache.put(...))` background write hanging under
`@cloudflare/vitest-pool-workers` — the same class of gotcha `public-media-routes.test.ts`'s own
comment already names, just not yet hit by this new file. No breaking changes — every addition
is purely additive, and `resolveRoute()`'s existing signature/behavior is untouched. See
`docs/SITE_BUILDER.md` §23 for the full implementation record.

**v0.19 (2026-09-12)** — Phase 6 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): Navigation `pageId` reference option. `navigationItemSchema`
(Structured Settings' `navigation` module, §6.2) is now a `z.union()` accepting either a literal
`url` or a `pageId` referencing a Page — a contracts/UI/SDK change only, no database migration.
The admin Navigation section gained a URL/Page target-type selector; `@kenresoft-cms/astro`
gained a pure `resolveNavigationItems()` helper (resolves a `pageId` to that Page's `route`,
`null` for a dangling reference) and a `client.pages.list()` wrapper. No breaking changes —
every existing `url`-only navigation item keeps validating and rendering unmodified. See
`docs/SITE_BUILDER.md` §22 for the full implementation record.

**v0.18 (2026-09-12)** — Phase 5 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): Page Live Preview, reusing `preview-token.ts` completely unmodified —
a new `GET /api/v1/admin/pages/:id/preview-token` and a new `GET /api/v1/public/preview/pages
?route=...&token=...` route (mirroring the existing entry-preview pair exactly), a new
`settings.pagePreviewUrl` template column (a Page has no content-type/slug pair, only a literal
`route`, so it needs its own placeholder shape rather than overloading `previewUrl`), and a
"Live Preview" button on the Page Editor. Ships the complete backend/admin-UI half of the
feature — opening a preview link only renders something once a frontend implements Page
rendering at all (Phase 7), which this phase's docs say plainly rather than implying otherwise.
See `docs/SITE_BUILDER.md` §21 for the full implementation record.

**v0.17 (2026-09-12)** — Phase 4 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): `reusable_blocks` (a live reference, resolved — never copied — at
render time, referenced from a Page's tree via the new `reusableBlockRef` block type) and
`templates` (a default block composition, copied once into a new Page — never live-linked) with
full admin CRUD (§6.6), a `pages.templateId` bookkeeping column, and Page creation from a
template in the admin UI. Updating or deleting a reusable block conservatively purges the entire
Pages cache namespace, since there's no cheap way yet to know which pages embed a given one.
Additive/backward-compatible only — no Page preview, Navigation page references, or Astro
rendering yet; see `docs/SITE_BUILDER.md` §20 for the full implementation record.

**v0.16 (2026-09-12)** — Phase 3 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): the `pages`/`page_revisions` tables (§6.5), admin Pages CRUD with
revision history/restore, a small code-defined built-in block set (Hero, RichText, Image, CTA,
Columns, Spacer) with per-type config validation, a basic add/remove/reorder block-composition
editor (buttons, not drag-and-drop — Phase 8), the public `GET /api/v1/public/pages`/`GET
/api/v1/public/pages/by-route` routes (same draft-is-nonexistent convention as Entries), and
route-collision checks in both directions between Pages and content-type route patterns.
Additive/backward-compatible only — no Templates, Reusable Blocks, Page preview, or a wired-up
Astro rendering side yet; see `docs/SITE_BUILDER.md` §19 for the full implementation record and
remaining phases.

**v0.15 (2026-09-12)** — Phase 2 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): a nullable `content_types.routePattern` column (§6.4) supporting
exactly one required `{slug}` parameter (e.g. `/blog/{slug}`), a new deliberately narrow
public endpoint `GET /api/v1/public/route-patterns`, and `resolveRoute()`/`matchRoutePattern()`
in `@kenresoft-cms/astro` (`integrations/astro/src/render/resolve-route.ts`). Additive/
backward-compatible only — still no Pages, Blocks, Templates, or a wired-up generic Astro
catch-all route; see `docs/SITE_BUILDER.md` for the full plan and remaining phases.

**v0.14 (2026-09-12)** — Phase 1 of the schema-driven frontend/site-builder initiative
(`docs/SITE_BUILDER.md`): a nullable `field_definitions.presentation` column (§6.3) and a
read-only field-renderer registry in `@kenresoft-cms/astro`
(`integrations/astro/src/render/field-renderers.ts`), plus a light refactor of
`apps/admin/src/components/field-input.tsx`'s field-type dispatch into an explicit registry
object (no behavior change). Additive/backward-compatible only — no Pages, Blocks, Templates,
or dynamic routing yet; see `docs/SITE_BUILDER.md` for the full plan and remaining phases.

**v0.13 (2026-09-10)** — Closes a real security gap: a staff account created via
`Admin → Users → Add user` (or via public self-signup) could sign in with its temporary/chosen
password without ever proving ownership of the email address — `user.emailVerified` existed in
the schema but was never read or written anywhere. Fixed at the authentication layer itself,
using better-auth 1.7.2's own native `emailVerification`/`emailAndPassword.requireEmailVerification`
support (`apps/api/src/lib/auth-options.ts`, `apps/api/src/lib/auth.ts`) rather than a second
hand-rolled token system — better-auth signs a stateless HS256 JWT with `BETTER_AUTH_SECRET`
(verified via `jose`), so no new token-storage table was needed, and the resend/verify HTTP
endpoints (`POST /api/v1/auth/send-verification-email`, `GET /api/v1/auth/verify-email`) come
from better-auth itself, already covered by the existing `AUTH_RATE_LIMITER`. Delivery reuses the
existing pluggable email layer (`apps/api/src/lib/email`) — the verification-email callback
builds its own link (`${ADMIN_URL ?? CORS_ORIGINS[0]}/verify-email?token=...`, the same
construction pattern `password-reset.ts` already used) pointing at a new Admin SPA page
(`apps/admin/src/pages/VerifyEmailPage.tsx`, route `/verify-email`) that consumes the token
itself and renders a real success/failure UI, rather than relying on better-auth's own
API-hosted redirect flow. `advanced.backgroundTasks` wires better-auth's internal
`runInBackgroundOrAwait` hook to `ExecutionContext.waitUntil` so a verification-email send never
blocks the response.

Deliberate policy: **no bootstrap-owner exception** — the very first (owner) signup on a fresh
deployment goes through the identical unverified-until-verified gate as any other account. This
was reconsidered from an earlier draft that auto-verified the bootstrap row; the final design
instead relies on the pre-existing "noop sender logs what it would send" behavior
(`apps/api/src/lib/email/noop.ts`) — an operator deploying their own fresh Worker can read their
own verification link from the Worker's logs (`wrangler tail`, or the local `wrangler dev`
terminal) even with zero email configured, so this creates no "impossible deployment state."
A new one-time migration (`packages/database/migrations/0034_grandfather-verified-users.sql`,
`UPDATE user SET email_verified = 1 WHERE email_verified = 0`) grandfathers every account that
existed before this change shipped, so no existing deployment's users are locked out by the new
requirement — confirmed that `pnpm run update` applies migrations before redeploying, so this
runs before the new gate can ever affect pre-existing data.

`GET /api/v1/system/status`'s `emailConfigured` flag (`apps/api/src/routes/system/recover-owner.ts`)
was tightened to check the full required config per provider (`RESEND_API_KEY`+`EMAIL_FROM`, or
the `EMAIL` binding+`EMAIL_FROM`), not just that `EMAIL_PROVIDER` has a recognized value — it
previously reported "configured" even when the provider's own sender would throw at send time.
Known technical debt, not solved here: Add User's separate onboarding email still delivers the
temporary password itself in plaintext, rather than a claim-link flow — kept in scope reduction,
flagged in `apps/api/src/routes/admin/users.ts` for a future pass. A new
`apps/api/src/lib/email/test.ts` (`EMAIL_PROVIDER=test` in `apps/api/wrangler.test.toml`) gives
the test suite its first real email-content capture point, since better-auth's stateless JWT
token can't be read out of a DB table the way password-reset's own token already was.

**v0.12 (2026-09-09)** — Adds **Structured Settings** (§6.2), a third configuration primitive
alongside Content Types/Entries and Global Variables — prompted by a real production website
migration that exposed Global Variables being stretched to cover structured, typed site
configuration (contact details, social links, navigation, footer, SEO) it was never designed
for. A new `structured_settings` table (`packages/database/schema/structured-settings.ts`,
migration `0032`) holds one singleton row per module (`general`/`contact`/`social`/`navigation`/
`footer`/`seo`), each validated against its own Zod schema
(`packages/contracts/schemas/structured-settings.ts`) rather than a fixed set of DB columns —
deliberately not six separate tables, and deliberately not a generic plugin-settings-registration
framework (no second consumer exists yet to justify one). `social`'s shape is a `links: []`
collection with a known-platform enum plus a `'custom'` escape hatch, so a new platform never
needs a migration. `general`/`seo` reference an existing Media row by id (`logoMediaId`/
`defaultOgImageMediaId`) rather than duplicating Media's own metadata. Admin API:
`GET`/`PUT /api/v1/admin/structured-settings/:module` (PUT is admin-only, audit-logged); public
API: `GET /api/v1/public/settings/:module`, edge-cached and cache-invalidated the same way
`global-variables`/`content` already are, mounted before the content catch-all. A one-time,
idempotent, admin-triggered import (`POST /api/v1/admin/structured-settings/migrate-legacy`,
surfaced as an "Import into Structured Settings" action on the Global Variables page) copies only
an explicit, deterministic set of known legacy Global Variable keys (`site_name`, `tagline`,
`contact_email`/`phone`/`address`, `social_*`, `footer_copyright`) into the corresponding module —
never overwrites an already-populated module, never touches an unrecognized key, and reports
anything it had to skip (a malformed URL, a required field never set). Global Variables and the
CMS-internal `Settings` singleton are otherwise unchanged — nothing is deleted, and both remain
exactly what §6.2 says they're for. `apps/admin`'s Settings UI gained Contact/Social/Navigation/
Footer/SEO sections (replacing Social's previous "this moved to Global Variables" redirect with a
real editor) plus a "Site branding" card under General, distinct from `Settings.name` (the
deployment's own admin-facing identity). `@kenresoft-cms/astro` gained `cms.settings.general()/
.contact()/.social()/.navigation()/.footer()/.seo()`, each a typed wrapper over the new public
route, resolving `{}` rather than `null` for a module never saved.

**v0.11 (2026-08-28)** — Adds the account-recovery mechanisms v0.10 deliberately deferred:
password reset via email, recovery codes, and two independent owner-recovery paths for a fully
locked-out deployment — all designed so Kenresoft itself never holds any credential, secret, or
back door into a deployment (§11 restates why). **Password reset** is a bespoke pair of routes
(`POST /api/v1/public/password-reset/{request,confirm}`) reusing better-auth's own
`verification` table rather than its built-in reset flow, which stores the raw token in
plaintext (confirmed against the installed better-auth dist) — this stores only a SHA-256 hash,
one live token per user, 1-hour expiry, single-use, and `request` always returns the same
generic message regardless of whether the email matched an account, so the flow can't be used to
enumerate who has an account here. Confirming resets the account's credential (hashed with
better-auth's own `better-auth/crypto` scrypt implementation, matching what sign-in verifies
against) and signs out every existing session for that user. **Email** is a small provider
abstraction (`apps/api/src/lib/email/`) selected per-deployment via `EMAIL_PROVIDER` — Cloudflare
Email Service (`SendEmail` binding) or Resend (a plain REST call, no SDK dependency) — with a
`noop` sender as the default, which logs instead of sending so a fresh clone or `pnpm dev` needs
zero email setup to keep working. **Recovery codes** (`packages/database/schema/
recovery-codes.ts`) are an owner-generated, self-service fallback for "forgot my password *and*
lost my email" — ten single-use, hashed-at-rest codes, shown in the `apps/admin` UI exactly once
at generation and never again, redeemable without authentication via
`POST /api/v1/public/recovery/redeem` (email + code + new password, generic error on any
mismatch). Generating a fresh batch always fully replaces the previous one, which doubles as
"revoke"; a separate revoke-only action clears the set without minting new codes. Both
generating and revoking are Owner-only and require the same elevation (`requireElevatedSession`)
ownership transfer already uses — a valid code can reset the account's password with no email
access at all, so it's exactly as sensitive as changing the password directly. **Owner
recovery** covers the case where the Owner has neither their password nor email access: (a)
`apps/api/scripts/recover-owner.mjs`, an operator-run CLI that shells out to `wrangler d1
execute` (never a database driver of its own) and hashes a new password with `better-auth/
crypto` directly — deliberately never accepts the new password as a CLI argument (shell-history/
`ps`-visible), always prompting for it; and (b) a break-glass HTTP endpoint
(`POST /api/v1/system/recover-owner`) gated by an `OWNER_RECOVERY_SECRET` Worker secret that is
**absent by default everywhere** — the route 404s outright, indistinguishable from a route that
doesn't exist, unless an operator explicitly opts in with `wrangler secret put
OWNER_RECOVERY_SECRET`. Both owner-recovery paths, plus password-reset and recovery-code
redemption, share one conservative rate limiter (`RECOVERY_RATE_LIMITER`, 3/60s per IP) — tighter
than every other limiter in this API, since a successful hit against any of them changes a
password. Every credential mutation from this pass is audited through the existing
`apps/api/src/lib/audit.ts` helper (`password.reset`, `recovery-codes.generated`,
`recovery-codes.revoked`, `owner.recovered`).

**v0.10 (2026-08-28)** — Introduces a real **Owner** role above Admin (§10), representing
ownership of this specific installation rather than any Kenresoft/external account — prompted
by a request to make sure a normal Admin can never lock the actual owner of a deployment out of
their own CMS. `USER_ROLES` gains `'owner'` (`packages/database/migrations/
0013_promote_oldest_admin_to_owner.sql` promotes the oldest existing admin on upgrade; the
`auth.ts` bootstrap hook grants it to the first-ever signup on a fresh install) and
`packages/contracts/schemas/enums.ts` gains `ROLE_RANK`/`roleAtLeast()` — a five-level hierarchy
(`owner > admin > editor > author > viewer`) that replaced ~19 hand-copied exact-role-string
comparisons across `apps/api`/`apps/admin` with a single ranked check, so `owner` transparently
satisfies every existing `requireRole('admin')` gate without touching those call sites. Two new
invariants, enforced by `apps/api/src/lib/user-guards.ts` and applied to every user-management
route (`PATCH .../role`, `DELETE .../users/:id`, the new `PATCH .../disabled`): an owner can
never be demoted, deleted, or disabled through those routes by anyone (role/ownership changes
*to or from* owner only happen via Transfer ownership below), and no change may leave the
deployment with zero owners *and* zero admins combined (`countGuardians`, generalized from the
old admin-only count — an owner alone is enough to keep a deployment manageable, so demoting the
sole admin while an owner exists is now correctly allowed, where it was previously blocked as
"last admin"). Disabling is new — previously delete-only — via a `user.disabled` field
(better-auth `additionalFields`, checked in `requireSession` and enforced by revoking every
session for that user immediately, not just waiting for their next request). Disabling an
*admin* additionally requires a fresh password re-check: `POST /api/v1/admin/security/elevate`
verifies the caller's password via better-auth's own `verify-password` endpoint and marks the
current session row elevated for 5 minutes (`session.elevatedUntil`, also a new
`additionalField` — deliberately not better-auth's own session-freshness concept, which is a
~24h activity window, not "just re-entered your password"); `requireElevatedSession`
(`apps/api/src/middleware/require-elevated-session.ts`) gates on it. **Ownership transfer**
(`POST /api/v1/admin/security/ownership/transfer`) is owner-only and elevation-gated: a single
atomic swap (caller becomes admin, target becomes owner) rather than a grant, so the invariant
above is preserved by construction with no separate check needed — multiple simultaneous owners
aren't supported yet, but `checkGuardianRemains`/`checkNotTargetingOwner` don't assume exactly
one, so that's a future addition to the transfer endpoint, not a rework of the guards. A new
`audit_log` table (`packages/database/schema/audit-log.ts`) records role changes, disabling, and
ownership transfers (actor, target, action, non-secret metadata — `apps/api/src/lib/audit.ts` is
the one place rows get written, so "never log a password/token" stays a single rule to hold
rather than one per call site). The `apps/admin` Users page marks the owner with an immutable
badge and hides destructive actions on that row; Settings → Users & Permissions gained the
ownership-transfer control (owner-only, its own re-authentication dialog) and updated role-model
copy. **Not yet built** (a deliberately separate follow-up): password recovery via email,
recovery codes, and the emergency owner-recovery mechanisms for a fully locked-out deployment —
this pass is the ownership/authorization model itself, which has no dependency on any of those.

**v0.9 (2026-08-28)** — Expands authorization (§10) from the initial two-role Owner/Editor set
to four fixed roles — **Admin**, **Editor**, **Author**, **Viewer** — prompted by real usage
feedback that two roles couldn't express "can create content but shouldn't touch structure or
other people's work" or "read-only access for stakeholders." `Owner` is renamed to `Admin`
(same privileges: everything, including structure, users, roles, settings, and cache) via a
data-only Drizzle migration (`packages/database/migrations/0011_rename_owner_role_to_admin.sql`)
rather than a schema change, since the `role` column was already a plain string. `Editor` keeps
its existing scope (any entry, form submission triage, media, and now content-type/form field
management too — previously ungated). Two new roles: **Author** can create entries freely but
may only edit or delete entries they themselves created (`canWriteEntry()` in
`apps/api/src/routes/admin/entries.ts` checks `entry.createdBy` against the acting user, 403 on
mismatch; read access stays unrestricted — only writes are ownership-scoped) — no access to
media, forms, or structure. **Viewer** is read-only everywhere: a global
`blockViewerMutations` middleware (`apps/api/src/middleware/block-viewer-mutations.ts`) rejects
every non-GET/HEAD request under `/api/v1/admin/*` for that role in one place, rather than
threading a viewer check through each route individually. Session monitoring (the D1 `session`
table was already populated by better-auth but never surfaced) is now exposed to admins:
`GET /api/v1/admin/users/:id/sessions` and `DELETE .../sessions/:sessionId`
(`apps/api/src/repositories/sessions.ts`) — revocation is a plain row delete, not better-auth's
heavier admin plugin, deliberately avoided per an existing code comment. The `apps/admin` Users
page got a corresponding rebuild: stat cards (total/active/administrators/active-this-week,
all derived from data already in the list response — no new aggregate endpoint), role and
activity-status filters, a per-row sessions dialog with revoke, and a client-side CSV export —
prompted directly by a side-by-side comparison against the first production deployment's prior
SonicJS-based CMS, which this project is built to eventually replace (see the Changelog's v0.1
framing).

**v0.8 (2026-08-27)** — Closes the public-media gap the v0.7 Astro work surfaced but didn't
fix: a new unauthenticated `GET /api/v1/public/media/:id/file` (§14), mounted before the
generic `/api/v1/public/:contentType` catch-all (same ordering reason `/public/forms` already
needed — "media" would otherwise parse as a content-type slug). Edge-cached via the Cache API
for a year (media is immutable — no edit endpoint) and explicitly invalidated when the admin
DELETE route runs, mirroring the entry-cache invalidation discipline already in place. Added
`media.url({ id })` to `@kenresoft-cms/astro` (pure URL construction, no fetch) and wired
`examples/astro-site` to render a featured image when a `media`-type field is present —
falling back to the entry's title for `<img alt>` since Media's real `altText` still isn't
exposed publicly (a separate, smaller, deliberately-undecided question — see `docs/ASTRO.md`).
Two other things intentionally left alone rather than silently built: a public
content-type-metadata endpoint, and SSR/webhook revalidation for the Astro example — both
real product decisions, not defects, flagged as open in `docs/ASTRO.md` rather than resolved
unilaterally.

**v0.7 (2026-08-27)** — Phase 8's local Astro integration (§15/§20), scoped strictly to local
development per the phase boundary — no production deployment attempted or claimed.

- **`@kenresoft-cms/astro`** (new `integrations/astro/` workspace package) — a typed client
  (`createKenresoftClient`) wrapping the public API's two entry routes
  (`entries.list`/`entries.get`). Deliberately thin: no `contentTypes.list()`, since the public
  API has no content-type-metadata endpoint to back one (only the admin API does). Types come
  from `@kenresoft-cms/contracts`' `Entry` via a type-only import, so they're erased at compile
  time and never pull zod into a consumer's runtime bundle — same discipline as the zod-bundle
  lesson recorded in the v0.6 entry below, applied to a new package.
- **`examples/astro-site`** rebuilt on top of that client (previously a hand-rolled `fetch`
  wrapper) — verified end-to-end against a real local deployment: created a draft entry via the
  admin API, confirmed the public API 404s it, published it, confirmed the public API and
  `astro dev` both serve it immediately, edited it, confirmed a previously-built static `dist/`
  correctly still shows the pre-edit content, then confirmed a rebuild picks up the edit.
- **Repository structure change**: `pnpm-workspace.yaml` now includes `integrations/*` and
  `examples/*` (previously only `apps/*`/`packages/*`). `examples/astro-site` had briefly been
  kept deliberately outside the workspace (needing `pnpm install --ignore-workspace`) to mimic
  an external consumer with no monorepo access — reversed once `@kenresoft-cms/astro` existed and
  needed a real, friction-free consumption path from that example; a real SDK's own example app
  living in the SDK's own monorepo is the standard pattern, and preserving the workaround past
  the point it served a purpose would have been awkward tooling for its own sake.
- **New `docs/ASTRO.md`** — the full guide (architecture, local dev, environment variables,
  static-vs-SSR rationale, known limitations, future work). §15 below is now a summary pointing
  to it rather than the sole source.
- **Known gap surfaced by this work, not yet fixed**: there is no public, unauthenticated route
  for serving R2-backed media files (only the admin-gated `GET /api/v1/admin/media/:id/file`
  exists), so a `media`-type field can't be rendered by any public consumer — Astro or
  otherwise — yet.

**v0.6 (2026-08-27)** — Completes Phase 6's last item: `packages/contracts` is populated and
`apps/api` fully migrated to `@hono/zod-openapi`, closing the largest concrete gap found in a
product-direction audit (Kenresoft CMS is no longer scoped as one customer's bespoke CMS but as
a reusable, eventually open-source platform other developers would adopt — see the roadmap
framing in §2 and the non-goals in §19, both of which already anticipated this).

- **API contracts (§8)** — every route's request/response Zod schema now lives in
  `packages/contracts/schemas/*.ts`, the single source of truth shared between `apps/api`
  (runtime validation) and `apps/admin` (TypeScript types, zero runtime cost). Deleted
  `apps/api/src/validators/` and its hand-rolled `parseJsonBody` helper entirely. Two routes
  — media upload (multipart, validated by sniffing file bytes) and public form submissions
  (validated dynamically per-form) — don't fit a static request schema and stay outside
  `.openapi()`'s validation, but are still registered for documentation via
  `openAPIRegistry.registerPath()` so the generated doc stays complete.
- **Generated OpenAPI document and reference UI** — `GET /api/v1/openapi.json` and a Scalar
  reference page at `GET /api/v1/docs` (chosen over Swagger UI for a more premium/modern
  presentation, matching the product's developer-experience bar). Required a scoped CSP
  exception for exactly the `/docs` path — the security-headers middleware's strict
  `default-src 'none'` (§9) otherwise blocks Scalar's own assets outright.
- **Architectural lesson worth recording** — a `packages/contracts` schema file that defines
  both a plain runtime-value enum array and Zod schemas built from it cannot be safely
  tree-shaken: Rollup can't prove a third-party `z.object(...)` call is side-effect-free, so
  importing just the enum still pulls the whole module (zod included) into any bundle that
  imports it. Runtime-value enums now live in `packages/contracts/schemas/enums.ts` with zero
  zod import, and `apps/admin` imports that file via an explicit `exports` subpath
  (`@kenresoft-cms/contracts/schemas/enums`) rather than the package's main barrel, which still
  entangled things even after the enums moved out. Confirmed by grepping the built admin
  bundle for `ZodError`/`ZodObject`/`ZodType` before and after the fix.

**v0.5 (2026-08-26)** — Removed the multi-tenant/shared-installation assumption. Kenresoft
CMS is now a **single-site-per-deployment** CMS: every deployment (its own Cloudflare
account, D1 database, R2 bucket, Worker) backs exactly one website, deployed from the same
open-source codebase rather than run as a shared installation serving multiple clients from
one running instance. Decided after review surfaced two problems with the shared-tenant
model this document previously left open (old §11): (1) it is incompatible with handing a
finished site fully off to a client to run independently, since a shared installation would
still hold other clients' data alongside theirs; (2) `project_id`-scoped queries introduce a
real cross-tenant data-leak risk class — one missing filter in one repository or route leaks
another tenant's content — that a fully isolated deployment removes by construction instead
of by convention.

- **Domain model (§6)** — removed the `Project` entity and every `project_id` foreign key.
  Reusability is preserved at the codebase level (fork/redeploy the same open-source project
  to a new Cloudflare account per site) rather than at the running-instance level. The
  `Setting` entity added in v0.4 is renamed `Settings` and is now a **singleton per
  deployment** (name, contact email, social links, feature flags) rather than
  scoped to a project, since there is no longer a project to scope it to.
- **Deployment model (§11)**, retitled from "Multi-Client / Multi-Tenant Strategy" to
  "Deployment Model: Single Site Per Instance" — now documents the single-site-per-instance
  model directly (fork/clone → provision that client's own Cloudflare resources →
  `wrangler deploy`), rather than hedging between a shared D1 database and per-tenant
  databases.
- **API routes (§8)** — public content routes no longer take a `:project` path segment
  (`GET /api/v1/public/:contentType` instead of `GET /api/v1/public/:project/:contentType`);
  the admin `GET /api/v1/admin/projects` route is removed.
- **Non-goals (§19)** — added "operating a shared multi-tenant hosting service for multiple
  clients from one running installation" as an explicit non-goal, so this isn't silently
  reopened later.
- **Scalability (§12) and risk table (§23)** — `project_id`-based sharding language removed;
  every deployment is already a single-tenant database by construction, not a scaling
  technique applied within a shared one.

**v0.4 (2026-08-26)** — Three gaps identified from a SonicJS feature comparison during Phase 3
admin UI work.

- **Domain model (§6)** now includes a **Setting** entity — key/value configuration scoped to
  a project (contact email, social links, feature flags), editable from the admin UI without a
  redeploy. This was already implied by the Settings box in §11's multi-tenant diagram but
  never captured as a real entity.
- **Scalability (§12)** and **Phase 6** now specify a caching layer in front of the public
  content API — the Cloudflare Cache API for edge caching, with Workers KV as a read-through
  cache for content needing cross-colo consistency or longer TTLs, invalidated on publish/
  unpublish (§13) rather than left to expire blindly. D1 is single-threaded and had no cache
  story documented anywhere before this.
- **Content Lifecycle (§13)** and **Phase 4** now include optional scheduled publishing: a
  nullable `publishAt` timestamp on Entry, with a Cloudflare Cron Trigger periodically
  transitioning entries whose `publishAt` has elapsed to Published.

**v0.3 (2026-08-26)** — Two gaps identified by reviewing `FORK-CHANGES.md` from a prior
Hono+D1+Workers CMS project (flarecms, a SonicJS fork) before archiving it. That project had
to cherry-pick both of these in as post-hoc security patches after shipping without them —
cheaper to build in from the start here.

- **Security Architecture (§9)** now explicitly names a **CORS allow-list** (never default
  to `*`) and a **security headers middleware** (CSP, `X-Frame-Options`,
  `X-Content-Type-Options`, HSTS, `Referrer-Policy`, `Permissions-Policy`) as required
  controls, rather than leaving them implied by "established technologies."
- **Migrations pipeline (§16)** now includes a **staging D1 database** step between local
  verification and production apply — migrations are proven against a real D1 instance
  before touching production, not just tested locally.

**v0.2 (2026-08-26)** — Revised from v0.1 to lock several previously-open decisions to
concrete, currently-maintained libraries, per the v0.1 policy that "any change should be
recorded so the document remains synchronized with the implementation." No architectural
boundary changed; the layered structure, domain model, and non-goals from v0.1 stand as-is.

- **Authentication** locked to **better-auth** with its D1/Drizzle adapter, instead of an
  unspecified "portable strategy." better-auth is actively maintained, has first-class
  Cloudflare Workers + D1 + Drizzle support, ships secure session/cookie handling and CSRF
  protection out of the box, and avoids hand-rolled crypto — consistent with the v0.1
  principle "use established technologies; do not reinvent authentication." Cloudflare
  Access remains available as an optional additional layer for self-hosted/internal
  deployments (§10).
- **Rich text editor** locked to **Tiptap** (ProseMirror-based, headless, React-friendly) for
  the `rich_text` field type (§6.1).
- **API contract generation** locked to **`@hono/zod-openapi`** — OpenAPI is generated
  directly from the same Zod schemas used for runtime validation, so the contract can never
  drift from the implementation (§8).
- **Admin data/routing layer** specified as **TanStack Query** (server-state caching,
  mutations, optimistic updates) and **React Router** — the original spec named "React +
  Vite" but left data-fetching and routing unspecified, which are real architectural
  decisions for an admin SPA (§3).
- **Rate limiting** specified as the native **Cloudflare Workers Rate Limiting binding**
  for auth and public form endpoints, rather than a hand-rolled KV counter (§9).
- **Testing** specified to use **`@cloudflare/vitest-pool-workers`** for repository/API-layer
  tests, so tests run inside the real `workerd` runtime against real D1/R2 bindings instead
  of mocks — directly serving the v0.1 principle that revision/recovery and security
  boundaries must be provable, not assumed (§17).
- **Migrations pipeline** made explicit: `drizzle-kit generate` → review SQL → `wrangler d1
  migrations apply` (local, then remote), both scripted in `packages/database` (§16).
- Stack Decision table (§25) updated to reflect the above as LOCKED.

Everything else below carries forward from v0.1 unchanged.

---

## 1. Executive Decision

Kenresoft CMS is a reusable content-management platform whose first production
implementation will power a real corporate website. It is not a dashboard specific to that one
deployment. The core platform must be designed so additional clients can run the same CMS by
deploying their own instance of it — the same open-source codebase, not a rewrite and not a
new tenant inside that first deployment (§11).

The platform is Cloudflare-native and database-backed rather than Git-based. Content lives in
Cloudflare D1, media lives in Cloudflare R2, the API runs on Cloudflare Workers, and the
admin application communicates with the API rather than directly accessing the database.

### 1.1 Is this realistic?

Yes. The architecture is realistic for corporate websites, blogs, service directories,
portfolios, documentation sites, landing pages, team directories, FAQs, case studies, events
and similar content-driven applications. It is not intended initially to replace enterprise
CMS products such as Adobe Experience Manager, Sitecore, or a full WordPress ecosystem.

Cloudflare's D1 limits make this architecture practical for the intended workload class:
Workers Paid supports up to 50,000 D1 databases per account by default, each D1 database can
hold up to 10 GB, and Cloudflare explicitly describes D1 as suitable for horizontal
scale-out using one dedicated database per site — which is the default shape here (§11), not
an optimization applied later. R2 provides effectively unlimited bucket storage and supports
objects up to 5 TiB. Workers Paid provides no request-count limit and supports up to 5
minutes of CPU time per invocation. These limits are adequate for the target workload,
provided each deployment uses proper indexing, pagination and caching.

### 1.2 Can it handle forms?

Yes. Forms are a first-class use case. The CMS supports structured content forms generated
from field definitions, plus public website forms (contact, inquiry, newsletter/signup,
application/enquiry) through a separate form-submission model and API. Public submissions
must be isolated from administrative content and protected by validation, rate limiting,
spam protection and appropriate security controls.

### 1.3 Can it serve multiple clients?

Yes — as independent deployments, not as one shared installation. Each client gets their own
deployment of the same open-source codebase: its own Cloudflare account (or account-scoped
environment), its own D1 database, its own R2 bucket, its own Worker. There is no
`project_id`-scoped shared database and no cross-tenant boundary to defend inside a
deployment, because there is no second tenant inside it (§11). V1 launches with one
production deployment; additional clients get their own deployment from the same
codebase, not a new tenant inside that first one's.

---

## 2. Product Vision

Kenresoft CMS should become a lightweight, developer-friendly, Cloudflare-native CMS for
modern websites. Its differentiator is not maximum feature count. Its differentiator is
clean architecture, excellent Astro integration, simple deployment, strong content
modeling, predictable migrations, client-friendly administration and low infrastructure
friction.

### 2.1 Core principles

- Build small in scope, but never disposable in architecture.
- Content is stored in a database, not in Git.
- The CMS manages content; Astro manages presentation.
- The public API is a first-class product surface.
- Admin UI never accesses D1 directly.
- Every schema change is versioned through migrations.
- Backups and recovery are part of the platform, not afterthoughts.
- Security boundaries must exist before any deployment goes to production.
- Use established technologies; do not reinvent authentication, cryptography or database
  engines.
- Keep the core extensible without prematurely building an enterprise feature set.

---

## 3. Technology Stack

| Layer | Technology | Purpose |
|---|---|---|
| Language | TypeScript | Application and shared type safety |
| Backend runtime | Cloudflare Workers | API and server-side runtime |
| Backend framework | Hono | HTTP routing, middleware and API composition |
| Database | Cloudflare D1 | Relational SQL content database |
| Database tooling | Drizzle ORM + Drizzle Kit | Typed schema, queries and migrations |
| Media storage | Cloudflare R2 | Images, documents and other objects |
| Admin frontend | React + Vite | CMS administration application (SPA) |
| Admin routing | React Router | Client-side routing for the admin SPA |
| Admin server-state | TanStack Query | Caching, mutations, optimistic updates against the API |
| UI | Tailwind CSS + shadcn/ui | Consistent accessible admin UI |
| Rich text editor | Tiptap | `rich_text` field authoring (ProseMirror-based, headless) |
| Validation | Zod | Runtime request/content validation |
| API | REST + OpenAPI via `@hono/zod-openapi` | Public/admin API contract generated from Zod, not hand-authored |
| Authentication | better-auth (D1/Drizzle adapter) | Session-based admin auth, extensible to OAuth |
| Rate limiting | Cloudflare Workers Rate Limiting binding | Throttling for auth and public form endpoints |
| Testing | Vitest + `@cloudflare/vitest-pool-workers` | Unit and integration tests inside real `workerd` runtime |
| E2E | Playwright | Browser workflow testing |
| Package management | pnpm | Monorepo dependency management |
| Repository | pnpm workspaces monorepo | Shared packages and applications |
| CI | GitHub Actions | Test/build/check automation |
| Frontend consumer | Astro | Website presentation layer |

### 3.1 Cloudflare-native architecture

Cloudflare Workers, D1 and R2 form the infrastructure foundation. Astro has an official
Cloudflare adapter and current Astro documentation supports deployment to Cloudflare
Workers, including server rendering, sessions and Cloudflare bindings. Astro 6 development
can use Cloudflare's workerd runtime, which improves local/production runtime parity.

---

## 4. High-Level Architecture

```
                        KENRESOFT CMS
                             |
              +--------------+--------------+
              |                             |
       Admin Application               Content API
              |                             |
              +--------------+--------------+
                             |
                     Cloudflare Workers
                             |
              +--------------+--------------+
              |                             |
              v                             v
       Cloudflare D1                 Cloudflare R2
     Structured data                  Media/files
              |
              v
   Migrations / Revisions /
   Content Types / Entries
```

Astro websites consume the Content API:

```
Astro -> CMS API -> D1/R2
```

### 4.1 Boundary rules

- Admin UI communicates with the API; it does not contain database credentials.
- Public websites consume the public API or an SDK; they do not connect directly to D1.
- D1 stores structured metadata/content; R2 stores binary media.
- The API is responsible for validation, authorization, business rules and database access.
- Presentation remains outside the CMS core.
- CMS core must not contain any single deployment's specific business logic.

---

## 5. Repository Structure

```
kenresoft-cms/
├── apps/
│   ├── api/
│   │   └── src/
│   │       ├── routes/
│   │       ├── middleware/
│   │       ├── controllers/
│   │       ├── services/
│   │       ├── repositories/
│   │       ├── validators/
│   │       └── lib/
│   └── admin/
│       └── src/
│           ├── components/
│           ├── features/
│           ├── layouts/
│           ├── pages/
│           ├── routes/
│           └── lib/
├── packages/
│   ├── database/
│   │   ├── schema/
│   │   ├── migrations/
│   │   ├── seed/
│   │   └── src/
│   ├── contracts/
│   │   ├── schemas/
│   │   └── api/
│   ├── types/
│   └── config/
├── integrations/
│   └── astro/        — @kenresoft-cms/astro, the first-class Astro client (§15)
├── docs/
├── examples/
│   └── astro-site/   — reference Astro consumer built on @kenresoft-cms/astro
├── tests/
├── .github/
│   └── workflows/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.json
└── README.md
```

---

## 6. Core Domain Model

| Entity | Purpose |
|---|---|
| Settings | Singleton per-deployment **operational** configuration (deployment identity name, feature flags, Live Preview URL template) — never exposed to the public API. Used to also carry `contactEmail`/`socialLinks`; both were removed once Global Variables, and later Structured Settings, gave that kind of data a real home (see §6.2/Changelog). |
| StructuredSettings | Singleton, typed, schema-validated **site** configuration — one row per module (`general`/`contact`/`social`/`navigation`/`footer`/`seo`), each validated against its own Zod schema (`packages/contracts/schemas/structured-settings.ts`). Publicly readable per module at `GET /api/v1/public/settings/:module` (§6.2). |
| GlobalVariable | Generic, arbitrary key/value configuration with no fixed schema — feature flags, plugin/app variables, and anything genuinely schema-less. Publicly readable as a flat map at `GET /api/v1/public/global-variables`. Not the home for structured site content once a Structured Settings module exists for it (§6.2). |
| User | Administrative identity |
| Role | Authorization role; initially simple, extensible later |
| ContentType | Defines a reusable type such as Blog Post or Service |
| FieldDefinition | Defines fields belonging to a content type |
| Entry | Actual content instance |
| EntryRevision | Historical version of an entry |
| Media | Metadata for R2 objects |
| Form | Definition of a public or administrative form |
| FormSubmission | Captured form submission; separate from CMS content |
| AuditLog | Security/administrative activity history |
| APIKey | Future programmatic access mechanism |

### 6.2 Settings vs. Structured Settings vs. Global Variables

Three distinct places exist for "configuration," each with a clear boundary — picking the wrong
one for a given value is the mistake this section exists to prevent:

- **Use a Content Type/Entry** when the data is repeatable, editorial, or domain content (blog
  posts, services, portfolio items) — anything with more than one instance, or that benefits
  from drafts/revisions/scheduling.
- **Use Structured Settings** when the data is *singleton* configuration with a *stable schema*
  that a frontend needs to render — a site name, a set of social links, primary navigation, a
  footer, SEO defaults. Each module's shape is a real Zod schema, not a free-form blob, so a
  frontend integration (e.g. `@kenresoft-cms/astro`'s `cms.settings.*`) gets real TypeScript types
  instead of parsing string keys.
- **Use a Global Variable** when the value is genuinely arbitrary, low-level, or plugin/
  application-specific and doesn't justify a stable schema — a feature flag, a one-off custom
  value a specific deployment needs that isn't part of any Structured Settings module.
- **Use the CMS-internal `Settings` singleton** only for deployment-*operational* configuration
  that the admin itself needs to function (its own display name, feature flags,
  the Live Preview URL template) — never for anything a public frontend renders. This table
  briefly also carried `contactEmail`/`socialLinks`, removed once this distinction existed to
  hold them properly instead.

A value migrating from Global Variables into a new Structured Settings module (as `contact`/
`social`/`footer` did, §16) is expected as the CMS's schema-worthy configuration surface grows —
Global Variables remains the correct home for anything that never earns a stable schema.

### 6.3 Field presentation metadata (schema-driven frontend, Phase 1)

**Status: implemented.** `field_definitions` has a nullable `presentation` JSON column
(migration `0035_glorious_wendell_rand.sql`), deliberately kept separate from `fieldType`,
`required`, and `config` — those three describe the field's *data shape and validation*;
`presentation` describes only how a value is *displayed*, and is never consulted by
validation, storage, or the admin field-editing form itself. A field with `presentation:
null` (every field created before this change, and any created without setting it) renders
exactly as it always has.

`presentation` is an optional object of plain strings (`renderer`, `format`, `label`,
`displayMode`, `variant`, `alignment`), validated by `fieldPresentationSchema`
(`packages/contracts/schemas/field-definitions.ts`) with `.strict()` so an unrecognized key is
rejected at write time rather than silently ignored. `renderer` is the one field a frontend
consults today: `@kenresoft-cms/astro`'s `resolveFieldRenderer()` (`integrations/astro/src/
render/field-renderers.ts`) resolves it, in order, against (1) a developer-registered
renderer under that name, (2) the built-in default renderer for the field's `fieldType`, then
(3) a safe stringifying fallback — never code execution: a renderer name is only ever a `Map`
lookup key into a registry of already-compiled, developer-registered functions, so an admin
entering an arbitrary string as `presentation.renderer` can at most cause a fallback to the
default renderer, never arbitrary behavior. See `docs/ASTRO.md`'s "Field rendering (Phase 1)"
section for the full renderer API and precedence rules.

This is Phase 1 of the larger schema-driven-frontend/site-builder initiative tracked in
`docs/SITE_BUILDER.md` — that document is the architecture plan for Pages, Blocks, Templates,
and dynamic routing; **none of those exist yet**. Phase 1 only establishes the field-level
renderer-registry foundation those later phases will build on. There is not yet a public API
endpoint exposing a content type's field definitions (including `presentation`) to a
frontend — `docs/ASTRO.md`'s Known limitations already flags the absence of a public content-
type-metadata endpoint; this phase doesn't change that, it only makes the renderer registry
itself ready to consume field descriptors once such an endpoint (or a future Page/Block
system) supplies them.

### 6.4 Dynamic content routing (schema-driven frontend, Phase 2)

**Status: implemented.** A content type can declare a nullable `routePattern` column (e.g.
`/blog/{slug}`, migration `0036_right_stardust.sql`) so a frontend's route resolver can
recognize a URL as belonging to that content type without a developer hardcoding a route for
it. V1 supports **exactly one required `{slug}` parameter and nothing richer** — no multiple
parameters, optional segments, wildcards, regex, or localization segments (a deliberate,
resolved decision, `docs/SITE_BUILDER.md` §14 decision #2) — validated by
`routePatternSchema` (`packages/contracts/schemas/routing.ts`): leading slash, lowercase
alphanumeric-and-hyphen literal segments only, `{slug}` as the pattern's final segment
(satisfying "no trailing slash" by construction), no reserved first segment
(`RESERVED_ROUTE_PREFIXES`: `api`, `admin`), and no duplicate pattern across content types
(enforced both at the API layer, for a clear 400, and by a DB unique index as defense-in-
depth — a unique index over a nullable column allows any number of `NULL`s, so content types
with no route of their own never collide with each other).

A new, deliberately narrow public endpoint, `GET /api/v1/public/route-patterns`, exposes only
`{contentTypeSlug, routePattern}` pairs — **this is explicitly not the "public content-type
metadata" endpoint** flagged as an unresolved product decision in `docs/ASTRO.md`'s Known
limitations (that question is about exposing a content type's *field definitions*, which
would reveal internal content-modeling structure; a route pattern reveals only a URL shape a
visitor could already discover by requesting the page). Edge-cached and invalidated the same
way `global-variables` is (`invalidatePublicRoutePatternsCache()`,
`apps/api/src/lib/public-cache.ts`).

`@kenresoft-cms/astro`'s `resolveRoute(pathname, patterns)`/`matchRoutePattern(pattern,
pathname)` (`integrations/astro/src/render/resolve-route.ts`) are pure functions — given the
patterns from `client.routePatterns.list()`, they resolve a pathname to
`{kind: 'entry', contentTypeSlug, slug}` or `{kind: 'notFound'}`. The result type is a
discriminated union specifically so a `page` variant can be added later (Phase 3+) without
breaking existing callers. Resolution is deterministic regardless of pattern array order,
since the server-side uniqueness constraint above guarantees at most one pattern can ever
match a given pathname.

**What this does not do yet**: no Pages exist (Phase 3+, not started), and `examples/astro-
site` has not been wired to use `resolveRoute()` — the SDK primitive is built and unit-tested
(`integrations/astro/test/resolve-route.test.ts`) as a foundation, the same scope discipline
Phase 1 applied to `renderField()`. See `docs/SITE_BUILDER.md` §17 for the full Phase 2
implementation record.

### 6.5 Pages and Blocks (schema-driven frontend, Phase 3)

**Status: implemented (data model, admin, public API) — not yet rendered by a frontend.** A
Page (`pages` table) is a routed, block-composed unit distinct from Entries: `route` (a literal
path like `/about` or `/services/design` — no `{slug}` parameter, unlike a content type's
`routePattern`), `title`, `status`/`publishAt` (reusing `ENTRY_STATUSES` and the existing
scheduled-publish sweep verbatim), a `blocks` JSON tree, and an optional page-scoped `seo`
override. `page_revisions` is a structural mirror of `entry_revisions` — every write snapshots
the pre-write state first, so restore is always available (`GET`/`POST .../revisions/
{id}/restore`).

**Blocks are code-defined, not admin-definable** (`packages/contracts/schemas/blocks.ts`,
`BLOCK_TYPES`: `hero`, `richText`, `image`, `cta`, `columns`, `spacer`) — an admin can configure
an *instance* of a registered block type, never introduce a new one, which is the direct answer
to "a block's behavior is trusted code, its content is admin-authored data" (mirrors the same
trust boundary rich-text's `dangerouslySetInnerHTML`/`set:html` already establishes). Each
block type has its own Zod config schema, validated server-side (`validateBlockTree()`) in
addition to the envelope shape `blockInstanceSchema` checks. The tree is deliberately **capped
at two tiers** (a block, and that block's own non-nesting children) rather than a true
recursive structure — `@hono/zod-openapi`'s document generator cannot serialize a
self-referential `z.lazy()` schema from a plain (non-`@hono/zod-openapi`) zod instance without
infinitely expanding it, confirmed empirically when the OpenAPI doc route crashed outright with
the first, fully-recursive version of this schema. Only `columns` (§ container block types)
carries `children`; every other built-in type is a leaf. This is a scope narrowing forced by a
real tooling constraint, not a design preference — revisit if a future block type genuinely
needs deeper nesting.

**Route-collision checks run in both directions** at write time: creating/renaming a Page
checks every content type's `routePattern` for a shape match against the literal route
(`doesRoutePatternMatchLiteralRoute()`, `packages/contracts/schemas/routing.ts` — segment
counts must match, with `{slug}` matching any literal segment), and setting a content type's
`routePattern` checks every existing Page's route the same way. Either direction 400s on a
match, keeping route resolution deterministic once a frontend needs to choose between "is this
a Page or a content-type entry" (Phase 7).

Admin routes (`/api/v1/admin/pages`) are gated `admin`/`editor` — the same floor as content-type
field management, since a Page's composition is closer to structure than day-to-day entry
editing. Public routes (`GET /api/v1/public/pages` — id/route/title only, never the full block
tree; `GET /api/v1/public/pages/by-route?route=...` — a query param, not a path param, since a
route can contain slashes that would otherwise compete with the content-type catch-all's own
wildcard) reuse the exact draft-is-nonexistent 404 convention `routes/public/content.ts`
established, edge-cached and invalidated (`invalidatePublicPageCache()`,
`apps/api/src/lib/public-cache.ts`) the same way.

The admin editor (`apps/admin/src/pages/PageEditorPage.tsx`,
`apps/admin/src/pages/blocks/BlockTreeEditor.tsx`) now supports drag-and-drop reordering,
duplicate, and undo/redo (Phase 8, §6.5.4) — per `docs/SITE_BUILDER.md` §14 decision #3, this
replaced only the editing UI itself, never the underlying block-tree data model or rendering
architecture.

A Page can be created and composed in the admin UI, previewed (§6.5.1, Phase 5), linked to from
Navigation (§6.5.2, Phase 6), fetched via the public API, and — as of Phase 7 (§6.5.3) — rendered
as an actual web page by `examples/astro-site`. See `docs/SITE_BUILDER.md` §19 for the full
Phase 3 implementation record.

#### 6.5.1 Page Live Preview (Phase 5)

**Status: implemented.** `preview-token.ts` (§1.3) needed zero changes — its signing/
verification pair was already id-agnostic despite an internal field literally named `entryId`.
`GET /api/v1/admin/pages/:id/preview-token` and `GET /api/v1/public/preview/pages?route=...
&token=...` mirror the equivalent entry-preview routes exactly, including the same
"any failure collapses to one 404" convention. A new `settings.pagePreviewUrl` template
(distinct from `previewUrl`, since a Page has only a literal `route`, not a content-type/slug
pair) backs a "Live Preview" button on the Page Editor. Honestly incomplete on its own: opening
a preview link renders nothing until a frontend actually implements Page rendering at all
(Phase 7) — this phase ships the complete backend/admin-UI half only. See
`docs/SITE_BUILDER.md` §21 for the full implementation record.

#### 6.5.2 Navigation `pageId` reference (Phase 6)

**Status: implemented.** Structured Settings' `navigation` module (§6.2) accepts either a
literal `url` or a `pageId` referencing a Page — `navigationItemSchema` is a `z.union()` of two
shapes sharing common fields (`label`/`visible`/`order`/`external`/`newTab`), one requiring
`url`, the other `pageId`; a nav item can never carry both or neither, enforced structurally by
the schema rather than by convention. No database migration — `structured_settings.data` is
already a JSON blob. A frontend resolves a `pageId` to that Page's `route` via the new
`resolveNavigationItems()` pure helper in `@kenresoft-cms/astro`, paired with a new
`client.pages.list()` wrapper over the existing `GET /api/v1/public/pages`; a `pageId` with no
matching page (the Page was deleted after the nav item referenced it) resolves to `href: null`
rather than throwing. See `docs/SITE_BUILDER.md` §22 for the full implementation record.

#### 6.5.3 Astro rendering (Phase 7)

**Status: implemented.** `resolveSiteRoute(pathname, pages, patterns)`
(`integrations/astro/src/render/resolve-route.ts`) resolves an incoming request path to a Page
(exact-match on `route`), an entry (via the existing, unchanged Phase 2 `resolveRoute()`), or
`notFound`. `@kenresoft-cms/astro` deliberately stays framework-agnostic (Phase 1's
`field-renderers.ts` established this precedent) — it exposes only a developer-override block-
renderer registry (`registerBlockRenderer()`/`resolveBlockRenderer()`, holding overrides in a
map separate from an app's own built-in map so an explicit override always wins regardless of
import order, per §6's requirement), never real Astro components. The actual rendering lives in
`examples/astro-site`: `<PageRenderer>`/`<BlockRenderer>` and one component per built-in block
type (`HeroBlock`, `RichTextBlock`, `ImageBlock`, `CtaBlock`, `ColumnsBlock`, `SpacerBlock`), a
`BUILT_IN_BLOCKS` map checked only after `resolveBlockRenderer()` finds no override, and a
`[...route].astro` catch-all that 404s on `notFound`, renders a Page match, and deliberately
still 404s on an `entry` match (this example already has purpose-built per-content-type
templates, so generic entry rendering would double-render). Astro's own routing precedence
(static/named routes always win over a rest-parameter catch-all) means this addition can't break
any existing hand-authored page; the one caveat — a Page at a route colliding with an existing
static file is silently unreachable — is documented, not silently accepted.

A `reusableBlockRef` block (§6.6) is resolved by `BlockRenderer.astro` fetching the referenced
block's current type/config through a new `GET /api/v1/public/reusable-blocks/:id` route
(edge-cached, invalidated on write) — closing a gap no earlier phase had needed to close, since
only admin-authenticated CRUD for reusable blocks existed before. See `docs/SITE_BUILDER.md` §23
for the full implementation record.

#### 6.5.4 Drag-and-drop block editor (Phase 8)

**Status: implemented.** `BlockTreeEditor.tsx` (the shared component `PageEditorPage.tsx` and
`TemplatesPage.tsx` both compose a block tree through) gained drag-and-drop reordering via
dnd-kit — one `DndContext` wraps the whole tree, with an independent `SortableContext` for
top-level blocks and another per container block's own children; a dragged block never moves
between the two, matching the two-tier nesting cap (§6.5) that already forbids that shape.
Duplicate deep-clones a block (and, if it has one, its children) with fresh ids, inserted
directly after the original. Undo/redo is a `history`/`future` snapshot stack owned entirely
inside `BlockTreeEditor`, scoped to the current editing session — every mutation funnels
through one `emitChange()` so the component's `(blocks, onChange)` contract to its parent is
unchanged. No API, contract, or database change. See `docs/SITE_BUILDER.md` §24 for the full
implementation record.

### 6.6 Reusable Blocks and Templates (schema-driven frontend, Phase 4)

**Status: implemented.** Two related but distinct mechanisms for reusing block content, both
admin-editable data (§3.4/§3.5) rather than a separate "theme" concept:

- **Reusable Blocks** (`reusable_blocks` table) are a *live reference* — a Page embeds one via a
  `{type: "reusableBlockRef", config: {reusableBlockId}}` node in its own block tree (a new leaf
  `BLOCK_TYPES` entry), and editing the reusable block updates every page embedding it
  immediately, since nothing is ever copied. A `reusable_blocks` row's own `type` is restricted
  to leaf, non-container, non-referencing block types (`REUSABLE_BLOCK_TYPES`) — never
  `columns` (this table has no column to hold children) and never `reusableBlockRef` itself (no
  reference chains). The cost of the live-reference model: updating or deleting one
  conservatively purges the *entire* Pages public-cache namespace (queued through the existing
  `cache_purge_jobs` mechanism, §12), since there's no cheap way yet to know which pages
  actually embed a given block — accepted as correctness-over-precision, matching how rarely
  reusable-block edits are expected relative to page edits.
- **Templates** (`templates` table) are the opposite: a default block composition **copied
  once** into a new Page at creation time (`pages.templateId` records which template, purely as
  bookkeeping — never a live link), optionally scoped to one content type
  (`contentTypeId`, nullable = general-purpose) with an `isDefault` flag for future
  auto-selection. Editing a template afterward has zero effect on pages already created from it.

Both ship with straightforward admin CRUD (`admin`/`editor` gated, matching Pages) and no
revision history — neither has the same "point-in-time published state" concept a Page or Entry
does. See `docs/SITE_BUILDER.md` §20 for the full Phase 4 implementation record.

### 6.1 Initial content field types

- text
- textarea
- rich_text (Tiptap-authored)
- number
- boolean
- date
- datetime
- slug
- email
- url
- select
- multi_select
- image/media
- reference

Future field types may include repeatable groups, relations, localized fields, JSON/object
fields and custom components. These should be added only after the core content model is
stable.

---

## 7. Forms Architecture

Forms are explicitly within scope. There are two distinct form categories.

| Form category | Purpose | Examples |
|---|---|---|
| CMS/editor forms | Create and edit structured content | Blog Post, Service, Team Member |
| Public website forms | Collect user submissions | Contact, enquiry, application, newsletter |

Public forms should not simply write arbitrary JSON into content entries. A Form definition
describes its fields and validation rules, while FormSubmission stores the submitted values,
timestamps, status and relevant metadata. Public forms must include rate limiting, input
validation, spam protection, submission size limits and a configurable retention strategy.

---

## 8. API Design

The API is versioned from the beginning.

```
https://cms.example.com/api/v1/
```

**Public:**
```
GET /api/v1/public/:contentType
GET /api/v1/public/:contentType/:slug
```

**Admin:**
```
GET    /api/v1/admin/content-types
POST   /api/v1/admin/content-types
GET    /api/v1/admin/entries
POST   /api/v1/admin/entries
PATCH  /api/v1/admin/entries/:id
DELETE /api/v1/admin/entries/:id
```

**Media:**
```
POST   /api/v1/admin/media
DELETE /api/v1/admin/media/:id
```

**Forms:**
```
GET  /api/v1/admin/forms
POST /api/v1/public/forms/:slug/submissions
```

Exact routes are provisional and may be revised during implementation. Route handlers are
defined with `@hono/zod-openapi`, so the same Zod schema validates the request at runtime
and generates the OpenAPI document — the contract cannot drift from the implementation.
`packages/contracts` holds the shared Zod schemas consumed by the API, the admin app, and
(later) the SDK.

---

## 9. Security Architecture

- Never expose D1 credentials or bindings to the browser.
- Validate all external input with Zod.
- Use parameterized database queries.
- Apply authorization at the API/service layer, not only in the UI.
- Separate public read operations from administrative write operations.
- Protect admin applications with a robust authentication mechanism (better-auth, §10).
- Use secure, HttpOnly, SameSite cookies for browser sessions (handled by better-auth).
- Implement CSRF protection for cookie-authenticated state-changing requests (handled by
  better-auth).
- Apply the Cloudflare Workers Rate Limiting binding to authentication, public form
  submissions and other sensitive endpoints.
- Restrict CORS to an explicit allow-list of known origins (admin app, Astro sites); never
  default to `*`. Configure per-environment via a `CORS_ORIGINS` binding/var.
- Apply a security headers middleware to all responses: `Content-Security-Policy`,
  `X-Frame-Options`, `X-Content-Type-Options`, `Strict-Transport-Security`,
  `Referrer-Policy`, `Permissions-Policy`.
- Sanitize all public form submission input before persisting it, to prevent stored XSS —
  do not trust that Zod validation alone makes content safe to render later.
- Validate upload MIME types, file sizes and object keys before writing to R2.
- Never trust filename extensions or browser-provided MIME types alone.
- Record security-sensitive administrative actions in an audit log.
- Use least-privilege API keys/service credentials.
- Keep secrets in Cloudflare secrets/environment bindings, never in Git.
- Perform dependency and security audits in CI.
- Use Cloudflare Access where appropriate for private/internal administration; if Access
  JWTs are used, validate the JWT signature at the origin.

**Important:** Cloudflare Access is an additional identity-aware security layer, not a
reason to remove application-level authorization. A public/open-source CMS must retain its
own authorization model so it can operate in environments that do not use Cloudflare Access.

---

## 10. Authentication and Authorization

Authentication uses **better-auth** with its D1/Drizzle adapter — an established,
actively-maintained library rather than custom cryptography, satisfying the v0.1 principle
of not reinventing authentication. better-auth provides session management, secure
HttpOnly/SameSite cookies, CSRF protection, and a path to OAuth/social providers later
without a rewrite. It is portable: it does not depend on Cloudflare Access, so the CMS
remains deployable in environments that don't use Cloudflare's identity layer.

Cloudflare Access can additionally protect the admin origin for self-hosted/internal
deployments — an extra identity-aware layer in front of the application, not a replacement
for it.

Authorization is represented separately from authentication, as a fixed role stored on the
`user` row (`role: 'owner' | 'admin' | 'editor' | 'author' | 'viewer'`, see the v0.9 and v0.10
changelog entries above for how this set grew from an initial two-role Owner/Editor split, then
gained a real Owner role distinct from Admin). Roles form a strict hierarchy — each satisfies
every check the ones below it satisfy (`ROLE_RANK`/`roleAtLeast()` in
`packages/contracts/schemas/enums.ts`), not five independent, unrelated sets of permissions:

- **Owner** — everything Admin can do, plus is immune to every other role's user-management
  actions: no Admin can demote, delete, or disable the Owner, and role/ownership changes to or
  from Owner only ever happen through the dedicated ownership-transfer flow, never the general
  role-change route. Represents ownership of *this specific installation* — not a Kenresoft or
  any other external account (§11 restates why no such account exists). A fresh installation
  starts with no Owner and no users at all; ordinary public signup can never claim the role.
  The Owner is created exactly once through a one-time installation bootstrap
  (`POST /api/v1/system/bootstrap/request` then `.../bootstrap/complete`, see the Changelog's
  "Secure first-owner bootstrap" entry) — a randomly generated, hashed, 30-minute token that's
  logged only to this deployment's own server output, never returned over HTTP or hardcoded
  anywhere.
- **Admin** — everything: structure (content types, forms, their fields), users and roles
  (except touching the Owner), settings, cache purge, plus everything Editor and Author can do.
- **Editor** — any entry (not just their own), form submission triage, media, and
  content-type/form field management. No structure creation/rename, no user or role
  management, no settings.
- **Author** — can create entries freely, but may only edit or delete entries they themselves
  created; read access is unrestricted. No media, forms, or structure management.
- **Viewer** — read-only across every admin route; no writes anywhere.

Two invariants hold regardless of who's acting: the deployment can never end up with zero
Owners *and* zero Admins at once (demoting, deleting, or disabling the last one is rejected),
and the Owner can never be touched by anyone but themself. Disabling an Admin — as opposed to a
lower role — additionally requires the acting Owner/Admin to re-verify their password in the
last few minutes (`POST /api/v1/admin/security/elevate`), so a merely-open admin session isn't
by itself enough to disable a peer.

The data model remains extensible toward more granular, per-resource permissions if a fixed
role set stops being enough, and toward multiple simultaneous Owners if that's ever needed —
the guard logic already counts Owners generically rather than assuming exactly one; only the
transfer endpoint's swap-not-grant semantics currently assume a single Owner.

### 10.1 Account recovery

Three independent, self-service-first layers, from least to most privileged access required
(see the v0.11 changelog entry above for full implementation detail):

1. **Password reset** — `POST /api/v1/public/password-reset/{request,confirm}`, unauthenticated,
   email-based. `request` always responds with the same generic message whether or not the
   email matches an account. The reset token is a random 48-character string; only its SHA-256
   hash is ever stored (in better-auth's own `verification` table, under a bespoke identifier
   scheme — not better-auth's own reset routes, which store the token in plaintext), expires in
   1 hour, and is single-use. Requires the deployment to have an email provider configured
   (`EMAIL_PROVIDER` — see docs/DEPLOYMENT.md for setup); if unset, requests still succeed but no email is
   actually sent (`apps/api/src/lib/email/noop.ts` logs instead).
2. **Recovery codes** — `POST /api/v1/public/recovery/redeem`, unauthenticated, no email
   required. Ten single-use hashed codes the Owner generates for themselves ahead of time
   (Settings → Users & Permissions, elevation-gated) and stores somewhere safe — shown once,
   never re-displayed, never stored in plaintext. Exists specifically for "forgot my password
   *and* lost my email" — the one gap password reset alone can't cover.
3. **Owner recovery** — for the Owner having neither their password nor a recovery code. Two
   independent mechanisms, both operating directly on the database rather than through the
   normal auth routes: `apps/api/scripts/recover-owner.mjs` (an operator-run CLI against a real
   `wrangler` session — preferred whenever this kind of deployment access exists, since it needs
   no standing secret at all), and `POST /api/v1/system/recover-owner` (a break-glass HTTP
   endpoint, gated by an `OWNER_RECOVERY_SECRET` Worker secret that's absent by default — the
   route 404s, indistinguishable from not existing, until an operator deliberately enables it).

Every one of these shares a single conservative rate limiter (`RECOVERY_RATE_LIMITER`, 3/60s per
IP) — the tightest in this API, since success at any of them changes a password — and every
successful credential change is recorded in `audit_log` regardless of which path performed it.

---

## 11. Deployment Model: Single Site Per Instance

Kenresoft CMS is not operated as a shared, multi-tenant installation. Every deployment backs
exactly one website. A second client does not become a second tenant inside an existing
deployment — they get their own deployment of the same open-source codebase.

```
kenresoft-cms (codebase)
      |
      +--> Client A's deployment   → its own Cloudflare account, D1, R2, Worker
      +--> Client B's deployment   → its own Cloudflare account, D1, R2, Worker
      +--> Client C's deployment   → its own Cloudflare account, D1, R2, Worker
```

Standing up a new instance:

1. Fork or clone the `kenresoft-cms` repository.
2. Provision that client's own Cloudflare resources: a D1 database, an R2 bucket, and (if
   used) a KV namespace.
3. Configure that deployment's environment/secrets — `CORS_ORIGINS`, `BETTER_AUTH_SECRET`,
   `BETTER_AUTH_URL` — and its site-level values in the `Settings` table (§6).
4. Run migrations against that client's D1 database (§16) and `wrangler deploy`.

This is deliberately the same shape as other self-hosted open-source CMS products (Strapi,
Directus, Payload, SonicJS itself) rather than a hosted SaaS model: the product is the
codebase, not a running multi-tenant service Kenresoft operates on clients' behalf. This
choice was made specifically because finished sites are sometimes handed off to a
non-technical client to run independently — a shared installation cannot be handed off
without exposing other clients' data, and a fully isolated deployment can.

Reusability is unaffected by dropping multi-tenancy: `packages/contracts`,
`packages/database`, `apps/api` and `apps/admin` remain fully generic and must never contain
any single deployment's specific business logic (§4.1) — the same codebase is what gets
redeployed per client, not a shared runtime.

This isolation is why Kenresoft holds no master or backdoor account into any deployment, and
why the codebase must never grow one: each installation's D1 database, secrets
(`BETTER_AUTH_SECRET` and any future recovery secret), and Owner account (§10) are entirely
local to that one deployment. There is no shared identity layer, no cross-deployment lookup,
and no code path that references a "Kenresoft account" at all — Client A's Owner has exactly
zero access to Client B's installation, the same as any two unrelated Strapi/Directus
installations would.

---

## 12. Scalability Assessment

The platform is scalable for the intended CMS workload, but scalability here is not a claim
of unlimited enterprise throughput. D1 has a 10 GB per-database limit on Workers Paid and
each individual D1 database is single-threaded. The architecture must use efficient
queries, indexes, pagination and, at higher scale, read replication where appropriate.
Because every deployment already has its own dedicated database (§11), there is no
cross-tenant sharding concern to design for — scale is managed per site, not across a shared
installation.

For the expected corporate-site workload — pages, services, blogs, FAQs, team records, forms
and media metadata — these constraints are not a practical blocker. R2 is the appropriate
place for large files because its object storage is designed for very large-scale media
storage.

A caching layer sits in front of the public content API (§8) to keep D1's single-threaded
limit from becoming a bottleneck under read load: the Cloudflare Cache API for per-colo edge
caching of anonymous GET responses, with Cloudflare Workers KV as a read-through cache where
cross-colo consistency or a longer TTL than the Cache API provides is needed. Cache entries
are invalidated on publish/unpublish (§13) rather than left to expire blindly, so editors see
their changes reflected promptly instead of waiting out a TTL.

**Bounded, resumable cache-purge queue.** A single Worker invocation has a hard cap on the
number of subrequests it may make — `cache.delete()` counts against this the same as `fetch()`
— 50 per invocation on Cloudflare's Free plan, 10,000+ on Paid. A single entry/media write only
ever needs 1–2 cache-key deletes and stays a direct, synchronous call, but three call sites need
an unbounded number of them: the manual "Purge Cache" admin action (every kind of cached public
response: entry lists and details, pages, reusable blocks, media files and metadata, media
folders, global variables, structured settings and route patterns), a bulk entry import (file
size is caller-controlled), and the scheduled auto-publish sweep (however many entries have a
due `publishAt` in one 5-minute tick). All three enqueue their cache keys into a `cache_purge_
jobs` D1 table instead of invalidating them all in one `Promise.all()` — `apps/api/src/lib/
cache-purge.ts`'s `processCachePurgeJobBatch()` then drains a fixed, conservative batch
(`CACHE_PURGE_BATCH_SIZE`, currently 25 — comfortably under the Free-plan cap regardless of
which plan a given deployment is actually on, since the queue's correctness doesn't depend on
knowing) per call: once synchronously from whichever route enqueued the job (so a normal-sized
catalog finishes in that same request), and once more per tick from the existing 5-minute Cron
Trigger (`index.ts`'s `scheduled` handler) to keep draining anything left over. A job's `cursor`
column makes this resumable by construction — re-running a batch that already ran (say, after a
mid-batch throw) is always safe, since deleting an already-deleted or never-cached key is a
harmless no-op. A public request with a query parameter the route doesn't know is answered without
the cache, so there is never a cached variant that a purge can't name. This is a bounded-batching architecture, not a Free-vs-Paid code path: nothing
here ever checks which plan a deployment is on, and a Paid deployment gets faster convergence
purely by raising the one `CACHE_PURGE_BATCH_SIZE` constant, never by a different mechanism.

---

## 13. Content Lifecycle

```
Draft
  |
  +--> Edit
  |
  +--> Save revision
  |
  +--> Preview
  |
  +--> Schedule (optional; publishAt set, still Draft)
  |
  +--> Publish (immediate, or automatically once publishAt elapses)
  |
  +--> Published
  |
  +--> Unpublish / Archive
  |
  +--> Restore previous revision
```

Revision history is part of the safety model. A client should be able to recover from an
accidental edit without contacting a developer.

Scheduled publishing is optional: an entry may carry a nullable `publishAt` timestamp while
still in Draft or Preview. A Cloudflare Cron Trigger periodically scans for entries whose
`publishAt` has passed and transitions them to Published, so editors can queue content ahead
of time (an announcement, a dated blog post) without keeping a session open until go-live.

---

## 14. Media Architecture

- Binary objects live in R2.
- D1 stores media metadata and the R2 object key.
- Use stable object keys generated by the application.
- Validate content type and size before upload.
- Generate/record dimensions for supported image types, and dimensions and length for videos.
- Store accessibility metadata such as alt text.
- Support deletion and orphan cleanup.
- Use direct or multipart R2 uploads when file size/performance requires it.
- Do not store large media blobs in D1.
- **Videos** are watched, not handed out: signed two-hour playback links, no permanent file address, Range
  support, never edge-cached (Changelog v0.25).
- **File serving** (images): `GET /api/v1/admin/media/:id/file` (admin-gated) and `GET
  /api/v1/public/media/:id/file` (public, unauthenticated, edge-cached for a year since media
  is immutable — create/delete only, no edit endpoint). Media has no draft/published concept,
  so the public route has no status to hide: once uploaded, any id is servable, the same trust
  model as any CDN-backed asset URL. Alt text/dimensions are also public, via `GET
  /api/v1/public/media/:id` → `{ altText, contentType, width, height }` — everything an `<img>`
  needs beyond the file bytes above (docs/ASTRO.md's `media.get()`).

---

## 15. Astro Integration

Astro is a first-class, officially supported frontend target — not a requirement. The CMS is
frontend-agnostic; the public API (§8) is the only integration boundary, and any framework
(Next.js, Vue, Flutter, ...) can call it directly with a plain `fetch()`. Astro gets a typed
client, `@kenresoft-cms/astro` (`integrations/astro/`), so Astro developers don't have to hand-roll
`fetch()` calls or know the API's internal shape — but the CMS core never imports anything
Astro-specific, and nothing about the client is actually Astro-specific at the code level
either (it's a plain fetch wrapper any JS/TS project could use — see
`integrations/astro/README.md`).

```
Astro site
   |
   +--> @kenresoft-cms/astro
              |
              v
        Kenresoft CMS public API   (GET /api/v1/public/...)
              |
              +--> D1
              +--> R2   (not yet — see docs/ASTRO.md's Known Limitations)
```

**Status (2026-08-27): Phase 1 (local integration) is done, including public media serving**
— see `docs/ASTRO.md` for the full guide, and `examples/astro-site/` for a working reference
consumer verified against a real local deployment (build + dev server, real published entries,
draft/publish enforcement confirmed end-to-end, featured images served via the public media
route). Phase 2 (production deployment of an Astro site alongside a Kenresoft CMS deployment)
is not started; §20's Phase 8 tracks it.

Astro's official Cloudflare adapter currently supports deployment to Cloudflare Workers and
provides access to Cloudflare platform capabilities. Astro 6 uses Cloudflare's workerd
runtime for development, useful for production-parity testing.

---

## 16. Migrations, Backup and Recovery

- Every schema change must be represented by a new migration.
- Applied migrations must never be edited retroactively.
- Migration pipeline: `drizzle-kit generate` (author schema change in
  `packages/database/schema`, generate SQL) → review generated SQL → `wrangler d1
  migrations apply kenresoft-cms-db --local` (verify locally) → apply to a staging D1
  database and verify against a staging Worker deployment → `--remote` (production, via
  documented deployment process). Never apply a migration to production without a staging
  verification pass first.
- Migration tests run against realistic seeded data.
- Destructive migrations must have a recovery/rollback strategy.
- D1 Time Travel/backups are part of the operational recovery plan.
- Export/restore procedures are documented and tested.
- Media backup strategy accounts for R2 objects separately from D1 metadata.

---

## 17. Testing Strategy

| Layer | Test focus |
|---|---|
| Unit | Validation, services, utility functions, content rules |
| Repository/integration | D1 queries, transactions, migrations — run via `@cloudflare/vitest-pool-workers` against real bindings, not mocks |
| API | Authentication, authorization, CRUD, validation, error responses |
| E2E | Login, create/edit/publish, media upload, form submission |
| Migration | Upgrade seeded databases across migration versions |
| Security | Authorization boundaries, injection attempts, upload validation, rate limiting |
| Frontend | Dynamic form rendering and key admin workflows |

---

## 18. Form System — Initial Requirements

- Dynamic form definitions.
- Field types and validation rules.
- Required/optional fields.
- Text, textarea, email, URL, number, select, checkbox and date fields initially.
- Submission storage with timestamps and status.
- Admin view for submissions.
- Spam/rate-limit protection.
- Configurable retention/deletion.
- Optional notification/webhook integration later.
- No arbitrary executable content from form submissions.

---

## 19. Explicit Non-Goals for V1

- Visual website/page builder.
- E-commerce engine.
- CRM.
- Newsletter delivery platform.
- Enterprise workflow engine.
- Plugin marketplace.
- Full localization platform.
- Real-time collaborative editing.
- Operating a shared multi-tenant hosting service for multiple clients from one running
  installation (§11) — each client gets their own deployment instead.
- Custom authentication/cryptography implementation.
- Replacement for every feature of WordPress, Drupal, Directus or enterprise CMS products.

---

## 20. Implementation Roadmap

| Phase | Deliverable |
|---|---|
| 0 | Architecture, repository and domain model |
| 1 | Worker + Hono + D1 + Drizzle + migrations |
| 2 | Content types + fields + entries |
| 3 | Admin authentication (better-auth) + dashboard + dynamic editor |
| 4 | Draft/publish + scheduled publishing + revisions + restore |
| 5 | R2 media library |
| 6 | Public/admin REST API + OpenAPI (`@hono/zod-openapi`) + public API caching (Cache API/KV) |
| 7 | Forms + submissions + spam/rate limiting |
| 8 | Astro integration (local: done, §15) and a real production integration (not started) |
| 9 | Testing, security hardening, backups and migration testing |
| 10 | Open-source documentation, examples and release process |

### 20.1 First vertical slice

The first complete vertical slice should be a Blog Post because it exercises content
modeling, dynamic forms, rich text, slugs, media, draft/publish state, API delivery and
Astro rendering.

```
Create Blog Post
      ↓
Save as Draft
      ↓
Edit / validate
      ↓
Upload cover image
      ↓
Publish
      ↓
API returns published post
      ↓
Astro renders the post
```

---

## 21. Development Practices

The architecture, security model, database boundaries, migration policy and API contracts are
changed deliberately and reviewed, never as a side effect of other work.

- This document is the architectural source of truth for anyone working on the project.
- Require small, reviewable commits.
- Require tests for new business logic.
- Never change the database schema without a migration.
- Review authentication and authorization code manually.
- Use CI to enforce type-checking, linting, tests and builds.
- Write documentation alongside implementation.

---

## 22. Open-Source Readiness

- MIT license (adopted at repository init — see `LICENSE`).
- README with architecture and quick start.
- CONTRIBUTING.md.
- SECURITY.md with vulnerability-reporting process.
- CODE_OF_CONDUCT.md.
- CHANGELOG.md.
- Versioned releases.
- Example Astro project.
- API documentation.
- Database migration documentation.
- Deployment documentation for Cloudflare.

(These are Phase 10 deliverables; not all exist yet at Phase 0.)

---

## 23. Major Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Scope explosion | Strict V1 non-goals and vertical-slice delivery |
| D1 single-threaded database | Indexes, efficient queries, caching, pagination, future database sharding |
| 10 GB per D1 database | Each deployment already has its own dedicated database (§11) and R2 for media; monitor storage |
| Authentication mistakes | better-auth (established library) + security review, not custom crypto |
| Data loss | D1 recovery/export procedures, revisions and tested migrations |
| Open-source maintenance burden | Modular architecture, tests, documentation and semantic versioning |
| Architectural drift | Source-of-truth specification and code review |
| Client misuse | Simple admin UX, validation, confirmations, revisions and role controls |
| Vendor lock-in | Repository abstraction, standard SQL concepts, REST/OpenAPI and portable content model |

---

## 24. Final Recommendation

Proceed with Kenresoft CMS. The project is technically realistic and strategically
worthwhile if its scope is controlled and the architecture remains modular. The first
production target is one specific customer deployment, but that customer's specifics must not
be embedded into the CMS core.

The objective is not to immediately compete feature-for-feature with every CMS on the
market. The objective is to create a reliable, Cloudflare-native, developer-friendly CMS
that is excellent at modern content-driven websites and can progressively expand into a
broader open-source platform.

The architecture should be ambitious while the implementation remains incremental.

---

## 25. Current Stack Decision

| Decision | Status |
|---|---|
| TypeScript | LOCKED |
| Cloudflare Workers | LOCKED |
| Hono | LOCKED |
| D1 | LOCKED |
| Drizzle ORM | LOCKED |
| R2 | LOCKED for media |
| React + Vite admin | LOCKED |
| React Router | LOCKED |
| TanStack Query | LOCKED |
| Tailwind + shadcn/ui | LOCKED |
| Tiptap (rich text) | LOCKED |
| Zod | LOCKED |
| REST + OpenAPI via `@hono/zod-openapi` | LOCKED |
| better-auth | LOCKED |
| Cloudflare Rate Limiting binding | LOCKED |
| Cloudflare Cache API + Workers KV (public API caching) | LOCKED |
| Cloudflare Cron Triggers (scheduled publishing) | LOCKED |
| `@cloudflare/vitest-pool-workers` | LOCKED |
| pnpm monorepo | LOCKED |
| Astro integration | FIRST-CLASS TARGET |
| First production deployment | LAUNCHED |
| Open source | LONG-TERM INTENT |

---

## 26. Current Technical References

- Cloudflare D1 Limits: https://developers.cloudflare.com/d1/platform/limits/
- Cloudflare D1 Pricing: https://developers.cloudflare.com/d1/platform/pricing/
- Cloudflare Workers Limits: https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare R2 Limits: https://developers.cloudflare.com/r2/platform/limits/
- Cloudflare R2 Uploads: https://developers.cloudflare.com/r2/objects/upload-objects/
- Cloudflare D1 API via Worker: https://developers.cloudflare.com/d1/tutorials/build-an-api-to-access-d1/
- Astro Cloudflare Adapter: https://docs.astro.build/en/guides/integrations-guide/cloudflare/
- Cloudflare Access Applications: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/
- Cloudflare Access JWT Validation: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
- Cloudflare Workers Rate Limiting: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
- Cloudflare Cache API: https://developers.cloudflare.com/workers/runtime-apis/cache/
- Cloudflare Workers KV: https://developers.cloudflare.com/kv/
- Cloudflare Cron Triggers: https://developers.cloudflare.com/workers/configuration/cron-triggers/
- Vitest Cloudflare Workers Integration: https://developers.cloudflare.com/workers/testing/vitest-integration/
- better-auth: https://www.better-auth.com/
- Hono Zod OpenAPI: https://hono.dev/examples/zod-openapi

---

## 27. Specification Status

This is Version 0.6. It is an implementation-oriented architectural baseline, not an
immutable contract. Database schema details, exact API routes and deployment topology may
still be refined as later phases land. Any change should be recorded in the Changelog above
so this document stays synchronized with the implementation.
