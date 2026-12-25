import { z } from 'zod';

import { MEDIA_DOCUMENT_CONTENT_TYPES, MEDIA_VISIBILITIES, PUBLIC_MEDIA_CONTENT_TYPES } from './enums';

export const mediaSchema = z.object({
  id: z.string(),
  key: z.string(),
  filename: z.string(),
  // Admin-facing Media can be an image, a video or (only when `visibility` is 'private') one of
  // MEDIA_DOCUMENT_CONTENT_TYPES. publicMediaSchema below deliberately leaves documents out, since
  // it's the one contract external/public consumers see.
  contentType: z.enum([...PUBLIC_MEDIA_CONTENT_TYPES, ...MEDIA_DOCUMENT_CONTENT_TYPES]),
  size: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  // Seconds. Null for anything that isn't a video.
  duration: z.number().nullable(),
  // Whether a video has a still picture to show before it plays (GET .../media/:id/poster).
  hasPoster: z.boolean(),
  altText: z.string().nullable(),
  visibility: z.enum(MEDIA_VISIBILITIES),
  // null = unfiled/root — every media item that predates folders keeps working unmodified.
  folderId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const mediaFolderSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  // null = a top-level folder.
  parentId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const folderSlugSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers, and hyphens only');

export const createMediaFolderSchema = z.object({
  name: z.string().min(1).max(200),
  slug: folderSlugSchema,
  parentId: z.string().min(1).nullable().optional(),
});

export const updateMediaFolderSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  slug: folderSlugSchema.optional(),
  // Explicit null moves the folder to top-level; omitted leaves it where it is.
  parentId: z.string().min(1).nullable().optional(),
});

// Moving media between folders — a dedicated small request shape (a list of media ids plus the
// target folder) rather than overloading a per-item PATCH, since "move N files at once" is the
// Media Library's actual UI action.
export const moveMediaSchema = z.object({
  mediaIds: z.array(z.string().min(1)).min(1).max(200),
  folderId: z.string().min(1).nullable(),
});

// No create-request schema — upload is multipart/form-data (a file plus an optional altText
// field), validated by sniffing the file's actual bytes rather than a declared MIME type, so
// it doesn't fit a static JSON body schema. altTextSchema alone is still useful standalone
// for the one plain-string field the route does validate with Zod.
export const altTextSchema = z.string().max(500).optional();

// Renaming/re-describing an already-uploaded item — never the file's bytes/key/contentType,
// which are immutable once uploaded (§14). Hand-written, not `mediaSchema.pick({...}).partial()`
// — no field here has a `.default()` today, but every prior `.partial()`-of-a-create-schema in
// this codebase eventually got bitten by that trap once its base schema gained one (Site Builder
// Phase 10's hardening pass), so new update schemas are written by hand from day one.
export const updateMediaSchema = z.object({
  filename: z.string().min(1).max(255).optional(),
  altText: z.string().max(500).nullable().optional(),
  // Toggling visibility is allowed (e.g. marking an existing public asset private); the API
  // route rejects switching a document-content-type asset to 'public', since the public contract
  // (publicMediaSchema) never includes documents.
  visibility: z.enum(MEDIA_VISIBILITIES).optional(),
});

// The subset of Media that's safe to expose from the public API (GET /api/v1/public/media/:id)
// alongside the already-public file bytes (.../media/:id/file) — no key (the internal R2
// object path), filename, or timestamps, since those describe internal storage rather than
// how to render the file. altText/width/height close a real gap for public consumers (e.g.
// @kenresoft-cms/astro): the file route alone gives no way to set an <img alt> or avoid layout
// shift while the image loads.
export const publicMediaSchema = z.object({
  altText: z.string().nullable(),
  // A video can't be used as an <img>: check this before rendering a file picked by an editor.
  contentType: z.enum(PUBLIC_MEDIA_CONTENT_TYPES),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  // Seconds. Null for an image.
  duration: z.number().nullable(),
  // Whether GET .../media/:id/poster has a still picture for this video. Always false for an image.
  hasPoster: z.boolean(),
});

// A video has no permanent public address. This is a link that plays it for a short time, so a copied
// one stops working (apps/api/src/routes/public/media.ts).
export const mediaPlaybackSchema = z.object({
  url: z.string(),
  expiresAt: z.string(),
});

// Same shape as publicMediaSchema plus an id — needed for a folder listing, where a frontend
// developer needs to build a file URL (media.url({id})) for each item, unlike the single-item
// GET .../media/:id route where the caller already has the id.
export const publicMediaListItemSchema = publicMediaSchema.extend({ id: z.string() });

// Importing from an external stock-photo source, starting with Picsum (picsum.photos — no API
// key needed, unlike Pixabay/Unsplash-style providers). The image is downloaded server-side and
// stored in R2 like any other upload (media-service.ts's uploadMedia), never hot-linked — this
// deployment stays the only thing a visitor's request ever depends on, and the file survives
// Picsum going away or changing its own images at that seed.
//
// Pixabay (pixabay.com — free API key, configured as the PIXABAY_API_KEY Worker secret) is the
// keyword-searchable source; Picsum stays as the no-key fallback. A Pixabay import carries the
// `imageUrl` the admin UI got from the search route, which the server re-validates as a
// pixabay.com host before downloading anything (never an arbitrary URL — that would be an SSRF).
export const IMPORT_MEDIA_SOURCES = ['picsum', 'pixabay'] as const;

export const importExternalMediaSchema = z.object({
  source: z.enum(IMPORT_MEDIA_SOURCES),
  imageUrl: z.string().url().max(2000).optional(),
  width: z.number().int().min(1).max(5000),
  height: z.number().int().min(1).max(5000),
  // A specific photo id from Picsum's own /v2/list catalog (what the admin UI's browse grid
  // lets someone actually pick and preview) — takes priority over `seed` when both are present,
  // since picking a real photo by id is strictly more specific than a seed string.
  pictureId: z.string().min(1).max(50).optional(),
  // Omitted = a fresh random image each time; a fixed seed re-fetches the same image (matching
  // Picsum's own /seed/{seed}/{w}/{h} URL convention), useful for "actually, that same one".
  // Superseded by pictureId when both are given.
  seed: z.string().min(1).max(200).optional(),
  // Picsum's own real, documented query params — a genuine "more flexible" import rather than a
  // fixed width/height/seed-only request.
  grayscale: z.boolean().optional(),
  blur: z.number().int().min(1).max(10).optional(),
  altText: z.string().max(500).optional(),
  folderId: z.string().min(1).optional(),
});

export const pixabayHitSchema = z.object({
  id: z.number(),
  previewUrl: z.string(),
  imageUrl: z.string(),
  width: z.number(),
  height: z.number(),
  user: z.string(),
  pageUrl: z.string(),
  tags: z.string(),
});

// `configured: false` (no PIXABAY_API_KEY secret set) is a normal 200, not an error — the admin
// UI turns it into setup instructions rather than a broken tab.
export const pixabaySearchResponseSchema = z.object({
  configured: z.boolean(),
  total: z.number(),
  hits: z.array(pixabayHitSchema),
});

export type PixabayHit = z.infer<typeof pixabayHitSchema>;
export type PixabaySearchResponse = z.infer<typeof pixabaySearchResponseSchema>;
export type Media = z.infer<typeof mediaSchema>;
export type ImportExternalMediaInput = z.infer<typeof importExternalMediaSchema>;
export type PublicMediaListItem = z.infer<typeof publicMediaListItemSchema>;
export type PublicMedia = z.infer<typeof publicMediaSchema>;
export type MediaPlayback = z.infer<typeof mediaPlaybackSchema>;
export type MediaFolder = z.infer<typeof mediaFolderSchema>;
export type CreateMediaFolderInput = z.infer<typeof createMediaFolderSchema>;
export type UpdateMediaFolderInput = z.infer<typeof updateMediaFolderSchema>;
export type MoveMediaInput = z.infer<typeof moveMediaSchema>;
export type UpdateMediaInput = z.infer<typeof updateMediaSchema>;
