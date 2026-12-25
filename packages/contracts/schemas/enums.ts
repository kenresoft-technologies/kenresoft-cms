// Every enum array consumed as a runtime value somewhere (apps/admin renders several of these
// as <Select> options; apps/api's validators build z.enum(...) from them) lives in this one
// module, deliberately with zero zod import — every domain schema file below imports its enum
// from here rather than declaring it locally. Splitting this out isn't just organizational: a
// domain file that both defines an enum AND builds zod schemas from it can't be safely
// tree-shaken by Rollup — z.object(...) call expressions are opaque, non-provably-pure
// function calls, so importing just the enum from such a file still pulls the whole module
// (zod included) into whatever bundle imports it. Confirmed empirically once during the
// packages/contracts + @hono/zod-openapi migration: apps/admin's production bundle contained
// ZodError/ZodObject/ZodType even though its own code only ever did `export type` re-exports —
// the leak came from re-exporting FIELD_TYPES etc. out of files that also called z.object(...)
// at module scope. This file exists so that never happens again.

export const FIELD_TYPES = [
  'text',
  'textarea',
  'rich_text',
  'number',
  'boolean',
  'date',
  'datetime',
  'slug',
  'email',
  'url',
  'select',
  'multi_select',
  'media',
  'reference',
] as const;

export type FieldType = (typeof FIELD_TYPES)[number];

export const ENTRY_STATUSES = ['draft', 'published'] as const;

export type EntryStatus = (typeof ENTRY_STATUSES)[number];

export const FORM_FIELD_TYPES = [
  'text',
  'textarea',
  'email',
  'url',
  'number',
  'select',
  'checkbox',
  'date',
  'file',
] as const;

export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];

export const FORM_SUBMISSION_STATUSES = ['new', 'read', 'archived'] as const;

export type FormSubmissionStatus = (typeof FORM_SUBMISSION_STATUSES)[number];

// A person's own preference for which webmail app the "Reply by email" quick action opens
// (apps/admin/src/lib/mail-compose-links.ts) — stored on user.preferredMailClient
// (packages/database/schema/auth.ts), which is null/unset for "use the OS/browser default
// mailto: handler" rather than one of these values, so this list only needs the non-default
// options.
export const MAIL_CLIENTS = ['gmail', 'outlook', 'yahoo', 'zoho'] as const;

export type MailClient = (typeof MAIL_CLIENTS)[number];

// Raster image types accepted for V1 (§14) — verified against the file's actual bytes at
// upload time, not the client-supplied Content-Type (§9: never trust browser-provided MIME
// types alone). Other media (PDF/doc, etc.) is future work.
export const MEDIA_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export type MediaContentType = (typeof MEDIA_CONTENT_TYPES)[number];

// Phase 5 (Media/Forms architecture review): a separate, additive contract for content types
// only ever allowed on a *private* Media asset — kept deliberately distinct from
// MEDIA_CONTENT_TYPES (the public, image-only contract) rather than widening that union, so the
// public API's own response schema is never able to claim it might return a document. Mirrors
// apps/api/src/lib/attachment-metadata.ts's own AttachmentContentType union (that file can't be
// imported from here — it's an apps/api-only module — so the literal is duplicated, not
// re-exported).
export const MEDIA_DOCUMENT_CONTENT_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;

export type MediaDocumentContentType = (typeof MEDIA_DOCUMENT_CONTENT_TYPES)[number];

// Videos live in the same Media Library as images but are a separate list, because almost every
// place that takes an image (an avatar, a logo, an <img>) can't take a video. MP4 with H.264 is the
// one combination every browser plays, so it is the only one accepted; an iPhone's .MOV is the same
// container and is stored as video/mp4 (apps/api/src/lib/video-metadata.ts).
export const MEDIA_VIDEO_CONTENT_TYPES = ['video/mp4'] as const;

export type MediaVideoContentType = (typeof MEDIA_VIDEO_CONTENT_TYPES)[number];

// Everything the public API can return: images and videos, never a document.
export const PUBLIC_MEDIA_CONTENT_TYPES = [...MEDIA_CONTENT_TYPES, ...MEDIA_VIDEO_CONTENT_TYPES] as const;

export type PublicMediaContentType = (typeof PUBLIC_MEDIA_CONTENT_TYPES)[number];

export function isVideoContentType(contentType: string): contentType is MediaVideoContentType {
  return (MEDIA_VIDEO_CONTENT_TYPES as readonly string[]).includes(contentType);
}

// 95 MiB: a video is sent in one request, and Cloudflare refuses a request body over 100 MB on its
// Free and Pro plans before the Worker ever sees it.
export const MAX_VIDEO_BYTES = 95 * 1024 * 1024;

// The full set of content types a Media row (admin-facing) can actually hold: the public types
// plus, only for a private asset, a document type.
export type AnyMediaContentType = PublicMediaContentType | MediaDocumentContentType;

// 'public' (default, every pre-existing Media row) is listed/servable by the public API exactly
// as before; 'private' is excluded from every public Media route at the repository/query layer
// (never a route-level filter an author could forget) and from the admin Media Library's default
// grid (visitor/submission attachments belong on their owning resource's own detail view, not
// mixed into the general library) — see docs/ARCHITECTURE.md's Phase 5 decisions.
export const MEDIA_VISIBILITIES = ['public', 'private'] as const;

export type MediaVisibility = (typeof MEDIA_VISIBILITIES)[number];

// owner: represents ownership of this specific installation — everything admin can do, plus
// immune to every other role's user-management actions (an admin can never demote, delete, or
// disable an owner; only the owner can transfer ownership). Not tied to Kenresoft or any
// external account — purely a per-deployment role like every other one here. admin: everything,
// including structure (content types, forms), users, roles, settings, cache — but never an
// owner. editor: everything editorial — any entry, form submission triage, media, content-type
// and form FIELDS (not the content type/form's own existence) — no structure/users/settings.
// author: entries they created only (create freely, edit/delete only their own); can't manage
// media, forms, or structure. viewer: read-only everywhere, no writes at all. The first signup
// on a deployment becomes owner (src/lib/auth.ts's bootstrap hook); everyone after defaults to
// editor. Renamed from the original two-role ('owner'/'editor') model — packages/database's
// 0011 migration rewrote every existing 'owner' row to 'admin' during the admin/editor/author/
// viewer expansion; a later migration reintroduces 'owner' as a real, distinct role above admin
// (docs/ARCHITECTURE.md §10).
export const USER_ROLES = ['owner', 'admin', 'editor', 'author', 'viewer'] as const;

export type UserRole = (typeof USER_ROLES)[number];

// One identity system for everyone (better-auth's `user`): CMS staff and normal website/
// application users (e.g. Commerce storefront customers) are the same kind of account. A website
// user simply has no CMS role — the literal `'none'`, which is also the default for every new
// account, so nothing that merely creates a user (public sign-up included) can ever yield CMS
// access. USER_ROLES above stays the closed list of real CMS roles; ROLE_RANK/roleAtLeast never
// see 'none'. Only authorized server-side code ever writes a CMS role — never the client
// (apps/api/src/lib/auth-options.ts, `input: false`).
export const NO_CMS_ACCESS = 'none' as const;

export const ACCOUNT_ROLES = [...USER_ROLES, NO_CMS_ACCESS] as const;

export type AccountRole = (typeof ACCOUNT_ROLES)[number];

export function hasCmsAccess(role: string | null | undefined): role is UserRole {
  return (USER_ROLES as readonly string[]).includes(role ?? '');
}

// Higher number = more privilege. Centralizes what used to be ~19 hand-copied exact-string
// role comparisons across apps/api and apps/admin into one ranked comparison — requireRole()
// (apps/api/src/middleware/require-role.ts) and apps/admin's roleAtLeast() both key off this,
// so introducing 'owner' above 'admin' didn't require touching every one of those call sites:
// any check already written as "admin or above" (every requireRole('admin', ...) site verified
// to be a contiguous top slice, never a non-contiguous set) automatically admits owner too.
export const ROLE_RANK: Record<UserRole, number> = {
  viewer: 0,
  author: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

export function roleAtLeast(role: UserRole, minimum: UserRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

// Structured Settings (docs/ARCHITECTURE.md §6): singleton, typed, schema-validated site
// configuration — distinct from both Global Variables (arbitrary, schema-less key/value) and
// the CMS-internal `settings` table (deployment-operational config: name, CORS, feature flags,
// preview URL). One row per module in the `structured_settings` table; the module name itself
// is plain text at the DB layer (no CHECK constraint — this codebase validates enum-shaped
// columns at the API/Zod layer everywhere else too, e.g. entries.status, user.role) but kept
// as a real TS union here so route/repository code can't typo a module name past the compiler.
// Deliberately not a plugin-extensible registry yet (no concrete second consumer exists) —
// adding one later only means widening this union/union-keyed record, not a schema rewrite.
export const STRUCTURED_SETTINGS_MODULES = ['general', 'contact', 'social', 'navigation', 'footer', 'seo', 'emailBranding'] as const;

export type StructuredSettingsModule = (typeof STRUCTURED_SETTINGS_MODULES)[number];

// Known platforms get their own enum value (admin UI can show a real icon/label for each);
// 'custom' is the escape hatch so a future platform never needs a migration or a contracts
// release to be added — an operator just picks 'custom' and supplies their own label.
export const KNOWN_SOCIAL_PLATFORMS = [
  'twitter',
  'linkedin',
  'github',
  'instagram',
  'facebook',
  'medium',
  'hashnode',
  'youtube',
  'tiktok',
  'discord',
] as const;

export const SOCIAL_PLATFORMS = [...KNOWN_SOCIAL_PLATFORMS, 'custom'] as const;

export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

// Every transactional email this CMS itself sends, each with a real send call site
// (apps/api/src/lib/auth.ts's two branches, apps/api/src/routes/public/password-reset.ts) —
// a closed set, not a free-form admin-created registry. Deliberately not extensible from the
// admin UI: a template with no send call site behind it would just be dead configuration, and
// this codebase's own standing rule is not to build speculative extensibility ahead of a
// concrete second consumer (docs/ARCHITECTURE.md's Workers-KV precedent). Adding a new
// transactional email later (e.g. a real "welcome" send once one is deliberately added) means
// widening this union plus one entry in apps/api/src/lib/email-templates/defaults.ts, not a
// schema rewrite.
export const EMAIL_TEMPLATE_KEYS = ['email_verification', 'email_verification_staff', 'password_reset', 'form_submission_update'] as const;

export type EmailTemplateKey = (typeof EMAIL_TEMPLATE_KEYS)[number];

// 'standard': the admin edits heading/body text/CTA label/fine print through plain fields, never
// HTML — the shipped design registry (below) renders it. 'developer': the admin edits raw
// bodyHtml directly (the original, pre-refactor behavior). Per-template-row, not global, so an
// existing deployment's one customized template (say, password_reset) can stay in developer mode
// while the other two remain standard — see packages/database/schema/email-templates.ts's own
// comment for how a legacy row (mode column still null) is classified into one of these on first
// read.
export const EMAIL_TEMPLATE_MODES = ['standard', 'developer'] as const;

export type EmailTemplateMode = (typeof EMAIL_TEMPLATE_MODES)[number];

// The built-in, non-editable (from a standard-mode admin's perspective) email designs — one
// active design applies to every system email at once (the emailBranding Structured Settings
// module's own `designId`), not chosen per template key, so verification/password-reset/etc.
// always look like they came from the same system. Registry metadata (name/description) lives
// in apps/api/src/lib/email-templates/designs.ts; adding a 6th design later means one more entry
// there plus in this array, nothing else.
export const EMAIL_DESIGN_IDS = ['modern-minimal', 'cloudflare-inspired', 'corporate', 'elegant', 'simple'] as const;

export type EmailDesignId = (typeof EMAIL_DESIGN_IDS)[number];

// Fired from apps/api/src/routes/admin/entries.ts at the route layer (not the repository),
// since only the route handler has both the pre-update and post-update entry to compare
// statuses against — "updated" always fires alongside "published"/"unpublished" on a status-
// changing update, so a webhook subscriber who only wants "anything changed" has one reliable
// event to listen for without also having to know about the more specific ones.
export const WEBHOOK_EVENTS = ['entry.created', 'entry.updated', 'entry.published', 'entry.unpublished', 'entry.deleted'] as const;

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

// Phase 2 of the schema-driven frontend work (docs/SITE_BUILDER.md): a content type's
// `routePattern` (e.g. "/blog/{slug}") lets a frontend's route resolver recognize a URL as
// belonging to that content type without a hardcoded route. Its first literal path segment
// may never be one of these — reserved for the CMS's own API surface (`api`) and a possible
// future proxied admin path (`admin`); this is the same reserved-path convention §7/§11 of
// docs/SITE_BUILDER.md documents for the later Pages feature, kept here since route patterns
// are the first thing in this codebase that needs it.
export const RESERVED_ROUTE_PREFIXES = ['api', 'admin'] as const;

// Phase 3 of the schema-driven frontend work (docs/SITE_BUILDER.md §3.3/§5): a Page's
// composition tree is built from a small, code-defined set of block types — never an
// admin-definable type — so a block's *behavior* is always a trusted, developer-registered
// component and only its *content* (config) is admin-authored (§7 security model). Matches
// §5's example list without over-building. Extending this set (or letting a plugin contribute
// one, §9) is additive later — never a breaking change to an existing page's stored blocks.
// Phase 4 (docs/SITE_BUILDER.md §3.4) added "reusableBlockRef" — a leaf block whose config is
// `{reusableBlockId}`, resolving to a live reference to a `reusable_blocks` row (never a copy)
// at render time. It's never itself the *type* of a reusable_blocks row (no reference chains)
// and never allowed to carry children (see BLOCK_TYPES_ALLOWING_CHILDREN below).
// "rawHtml" is a leaf block holding pasted HTML, kept behind a feature flag, admin-only writes and
// server-side sanitising (apps/api/src/lib/raw-html-guard.ts). It is never a reusable block type.
export const BLOCK_TYPES = [
  'hero',
  'richText',
  'image',
  'cta',
  'columns',
  'spacer',
  'reusableBlockRef',
  'rawHtml',
] as const;

export type BlockType = (typeof BLOCK_TYPES)[number];

// Only container-shaped block types may hold a `children` array (§3.3) — everything else is a
// leaf. Checked at the API layer (blocks.ts's validateBlockTree) so an admin can never nest
// content under a block type that has nowhere to render it.
export const BLOCK_TYPES_ALLOWING_CHILDREN: readonly BlockType[] = ['columns'];

// A reusable_blocks row's own `type` column (Phase 4, docs/SITE_BUILDER.md §3.4) is restricted
// to leaf, non-referencing block types: never "columns" (this table has no column to store
// children in) and never "reusableBlockRef" itself (which would allow a reference chain a
// renderer would have to detect and break). Kept as a literal tuple (not widened to
// `readonly BlockType[]`) so `z.enum(REUSABLE_BLOCK_TYPES)` infers the exact literal union
// rather than a plain `string`.
export const REUSABLE_BLOCK_TYPES = ['hero', 'richText', 'image', 'cta', 'spacer'] as const;
