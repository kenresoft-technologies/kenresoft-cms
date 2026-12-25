import { createRoute, z } from '@hono/zod-openapi';
import {
  isVideoContentType,
  mediaPlaybackSchema,
  publicMediaListItemSchema,
  publicMediaSchema,
} from '@kenresoft-cms/contracts';
import type { PublicMedia, PublicMediaContentType, PublicMediaListItem } from '@kenresoft-cms/contracts';
import type { Media } from '@kenresoft-cms/database';

import { getDb } from '../../lib/db';
import { createOpenApiApp } from '../../lib/openapi';
import { signPlaybackToken, verifyPlaybackToken } from '../../lib/playback-token';
import { publicCacheKey, publicMediaCacheControlHeader } from '../../lib/public-cache';
import { streamVideo } from '../../lib/video-response';
import { getMediaFolderBySlug } from '../../repositories/media-folders';
import { getPublicMediaById, listMedia } from '../../repositories/media';
import type { Bindings } from '../../lib/env';

export const publicMediaRoute = createOpenApiApp<{ Bindings: Bindings }>();

const notFoundSchema = z.object({ error: z.string() });
const idParamSchema = z.object({ id: z.string().min(1) });

function toPublicMedia(row: Media): PublicMedia {
  return {
    altText: row.altText,
    // Only a private asset can be a document, and no route here ever reads a private one.
    contentType: row.contentType as PublicMediaContentType,
    width: row.width,
    height: row.height,
    duration: row.duration,
    hasPoster: row.posterKey !== null,
  };
}

// Videos are watched on a website, not handed out as files, so unlike an image one has no permanent
// public address. A page asks for a playback link when a visitor presses play; the link carries a
// signed token and works for two hours, and what it points at only answers a video player. That stops
// a link being passed around, the file being opened or saved from a browser tab, and the usual
// download extensions. It can't stop someone recording their screen: nothing a website does can.
//
// Both routes are registered before the caching middleware below on purpose: neither may be cached.
publicMediaRoute.openapi(
  createRoute({
    method: 'get',
    path: '/{id}/playback',
    tags: ['Public media'],
    summary: 'Get a short-lived link that plays a video (public, unauthenticated)',
    request: { params: idParamSchema },
    responses: {
      200: {
        description: 'Set this as the `src` of a `<video>`. It works for about two hours, and only in a player.',
        content: { 'application/json': { schema: mediaPlaybackSchema } },
      },
      404: {
        description: 'No video with that id.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const row = await getPublicMediaById(getDb(c), id);
    if (!row || !isVideoContentType(row.contentType)) {
      return c.json({ error: 'Video not found' }, 404);
    }
    const { token, expiresAt } = await signPlaybackToken(c.env.BETTER_AUTH_SECRET, id);
    c.header('Cache-Control', 'no-store');
    return c.json(
      {
        url: `${new URL(c.req.url).origin}/api/v1/public/media/${encodeURIComponent(id)}/stream?token=${token}`,
        expiresAt: expiresAt.toISOString(),
      },
      200,
    );
  },
);

publicMediaRoute.get('/:id/stream', async (c) => {
  // Browsers say what a request is for. Anything but a player (a tab, a download, a script) is
  // refused; a player too old to say still has to have a valid link.
  const destination = c.req.header('sec-fetch-dest');
  const id = c.req.param('id');
  if (
    (destination && destination !== 'video' && destination !== 'audio') ||
    !(await verifyPlaybackToken(c.env.BETTER_AUTH_SECRET, c.req.query('token') ?? '', id))
  ) {
    return c.json({ error: 'This video plays on the website only, or this link has expired' }, 403);
  }

  const row = await getPublicMediaById(getDb(c), id);
  const response =
    row && isVideoContentType(row.contentType)
      ? await streamVideo(c.env.MEDIA_BUCKET, row, c.req.header('range'), 'private, no-store')
      : null;
  return response ?? c.json({ error: 'Video not found' }, 404);
});

publicMediaRoute.openAPIRegistry.registerPath({
  method: 'get',
  path: '/{id}/stream',
  tags: ['Public media'],
  summary: 'Play a video (needs a link from /{id}/playback)',
  request: { params: idParamSchema, query: z.object({ token: z.string() }) },
  responses: {
    200: { description: 'The whole video.', content: { 'video/mp4': {} } },
    206: { description: 'The part asked for with a Range header.', content: { 'video/mp4': {} } },
    403: {
      description: 'The link has expired, or something other than a video player asked for it.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
    404: { description: 'No video with that id.', content: { 'application/json': { schema: notFoundSchema } } },
  },
});

// Same Cache API pattern as publicContentRoute (§12) — Worker-originated responses aren't
// cached by Cloudflare's CDN automatically, only via an explicit Cache API put/match.
publicMediaRoute.get('*', async (c, next) => {
  const cache = caches.default;
  const cacheKey = publicCacheKey(new URL(c.req.url).pathname);

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  await next();

  if (c.res.ok) {
    c.res.headers.set('Cache-Control', publicMediaCacheControlHeader());
    c.executionCtx.waitUntil(cache.put(cacheKey, c.res.clone()));
  }
});

// Lets a frontend developer explicitly fetch a named collection ("home-page-hero") instead of
// accidentally selecting unrelated files from the flat library — mounted before the `/{id}`
// route below so "folders" is never ambiguous with a media id. Only ever returns the same
// public-safe metadata shape the single-item route below does, plus the id needed to build a
// file URL via media.url({id}).
publicMediaRoute.openapi(
  createRoute({
    method: 'get',
    path: '/folders/{slug}',
    tags: ['Public media'],
    summary: "List a media folder's items by slug (public, unauthenticated)",
    request: { params: z.object({ slug: z.string().min(1) }) },
    responses: {
      200: {
        description: "The folder's media items.",
        content: { 'application/json': { schema: z.array(publicMediaListItemSchema) } },
      },
      404: {
        description: 'No media folder with that slug.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const db = getDb(c);
    const folder = await getMediaFolderBySlug(db, c.req.valid('param').slug);
    if (!folder) {
      return c.json({ error: 'Media folder not found' }, 404);
    }
    const items = await listMedia(db, folder.id);
    const response: PublicMediaListItem[] = items.map((row) => ({ id: row.id, ...toPublicMedia(row) }));
    return c.json(response, 200);
  },
);

// The subset of Media metadata that's safe to expose publicly (docs on publicMediaSchema) —
// closes a real gap for external consumers of the file route below: without this, there's no
// way to set an <img alt> or reserve layout space while the image loads (@kenresoft-cms/astro and
// examples/astro-site currently fall back to the entry's title as alt text for exactly this
// reason — docs/ASTRO.md's Known limitations). Same no-auth trust model as the file route: once
// uploaded, a file (and now its renderable metadata) is addressable by anyone who has its id.
publicMediaRoute.openapi(
  createRoute({
    method: 'get',
    path: '/{id}',
    tags: ['Public media'],
    summary: 'Get a media file\'s public metadata (public, unauthenticated)',
    request: { params: idParamSchema },
    responses: {
      200: {
        description: 'Alt text, content type, dimensions and (for a video) length, for rendering this file.',
        content: { 'application/json': { schema: publicMediaSchema } },
      },
      404: {
        description: 'No media with that id.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const db = getDb(c);
    const row = await getPublicMediaById(db, c.req.valid('param').id);
    if (!row) {
      return c.json({ error: 'Media not found' }, 404);
    }

    return c.json(toPublicMedia(row), 200);
  },
);

// Streams the raw image bytes — not a JSON response, so this stays a plain route (with a
// docs-only registerPath below), matching the admin equivalent
// (apps/api/src/routes/admin/media.ts) this mirrors. No auth, no draft/published distinction
// to hide: Media has no status concept (§14) — once uploaded, a file is addressable by anyone
// who has (or guesses) its id, the same trust model as any CDN-backed asset URL.
publicMediaRoute.get('/:id/file', async (c) => {
  const db = getDb(c);
  const row = await getPublicMediaById(db, c.req.param('id'));
  if (!row) {
    return c.json({ error: 'Media not found' }, 404);
  }
  if (isVideoContentType(row.contentType)) {
    return c.json({ error: 'A video has no file address. Get a link that plays it from /{id}/playback' }, 403);
  }

  const object = await c.env.MEDIA_BUCKET.get(row.key);
  if (!object) {
    return c.json({ error: 'Media file missing from storage' }, 404);
  }

  // Buffered rather than passed through as object.body's ReadableStream: the cache
  // middleware above calls c.res.clone() on every ok response, and cloning a
  // stream-backed Response means teeing that stream — uploads are capped at 10MB
  // (apps/api/src/routes/admin/media.ts's MAX_UPLOAD_BYTES), so buffering costs nothing
  // real and sidesteps relying on stream-teeing behavior entirely.
  const bytes = await object.arrayBuffer();

  return new Response(bytes, {
    headers: { 'Content-Type': row.contentType },
  });
});

publicMediaRoute.openAPIRegistry.registerPath({
  method: 'get',
  path: '/{id}/file',
  tags: ['Public media'],
  summary: 'Download a media file (public, unauthenticated)',
  request: { params: idParamSchema },
  responses: {
    200: {
      description: 'The raw file bytes.',
      content: { 'image/png': {}, 'image/jpeg': {}, 'image/gif': {}, 'image/webp': {} },
    },
    403: {
      description: 'This is a video. Use /{id}/playback.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
    404: {
      description: 'No media with that id, or the file is missing from storage.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
  },
});

publicMediaRoute.get('/:id/poster', async (c) => {
  const row = await getPublicMediaById(getDb(c), c.req.param('id'));
  const object = row?.posterKey ? await c.env.MEDIA_BUCKET.get(row.posterKey) : null;
  if (!object) {
    return c.json({ error: 'No picture for that media item' }, 404);
  }
  // Buffered for the same reason as /file above.
  return new Response(await object.arrayBuffer(), {
    headers: { 'Content-Type': object.httpMetadata?.contentType ?? 'image/jpeg' },
  });
});

publicMediaRoute.openAPIRegistry.registerPath({
  method: 'get',
  path: '/{id}/poster',
  tags: ['Public media'],
  summary: "A video's still picture (public, unauthenticated)",
  request: { params: idParamSchema },
  responses: {
    200: { description: 'The image.', content: { 'image/jpeg': {}, 'image/png': {}, 'image/webp': {} } },
    404: {
      description: 'No media with that id, or it has no picture.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
  },
});
