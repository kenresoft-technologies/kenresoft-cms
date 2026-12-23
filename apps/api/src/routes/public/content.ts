import { createRoute } from '@hono/zod-openapi';
import { entrySchema } from '@kenresoft-cms/contracts';
import type { Entry, EntryStatus } from '@kenresoft-cms/contracts';
import { z } from 'zod';

import { loadRichTextFields, sanitizeEntryData } from '../../lib/entry-html';
import type { RichTextFieldMap } from '../../lib/entry-html';
import { getDb } from '../../lib/db';
import type { Bindings } from '../../lib/env';
import { createOpenApiApp } from '../../lib/openapi';
import { cacheablePath, publicCacheControlHeader, publicCacheKey } from '../../lib/public-cache';
import { getContentTypeBySlug } from '../../repositories/content-types';
import { getPublishedEntryBySlug, listPublishedEntriesForContentType } from '../../repositories/entries';
import type { Entry as DbEntry } from '@kenresoft-cms/database';

export const publicContentRoute = createOpenApiApp<{ Bindings: Bindings }>();

const notFoundSchema = z.object({ error: z.string() });
const contentTypeParamSchema = z.object({ contentType: z.string().min(1) });
const entryParamSchema = z.object({ contentType: z.string().min(1), slug: z.string().min(1) });
// Omitted = every published entry; 'true' = featured only — backs
// `cms.entries.list({ contentTypeId, featured: true })` for a "featured post" homepage spot.
const listQuerySchema = z.object({ featured: z.enum(['true']).optional() });

function toEntry(row: DbEntry, richText: RichTextFieldMap): Entry {
  return {
    id: row.id,
    contentTypeId: row.contentTypeId,
    slug: row.slug,
    status: row.status as EntryStatus,
    data: sanitizeEntryData(richText, row.contentTypeId, row.data),
    publishAt: row.publishAt ? row.publishAt.toISOString() : null,
    featured: row.featured,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// Edge-caches anonymous GETs on this router (§12) — a miss falls through to the handler,
// which returns a normal c.json() response; this only adds the Cache-Control header and
// stores a copy in the Cache API, it never changes what gets returned on a miss.
publicContentRoute.get('*', async (c, next) => {
  const cache = caches.default;
  // `featured` is the list route's only query parameter, and must not share a cached copy with
  // the unfiltered list. This lookup runs before the route validates the query, but only an OK
  // response is ever stored, so an invalid value never has a cached copy to match.
  const url = new URL(c.req.url);
  const isList = url.pathname.split('/').length === 5; // /api/v1/public/{contentType}
  const path = cacheablePath(url, isList ? 'featured' : null);
  if (path === null) return next();
  const cacheKey = publicCacheKey(path);

  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  await next();

  if (c.res.ok) {
    c.res.headers.set('Cache-Control', publicCacheControlHeader());
    c.executionCtx.waitUntil(cache.put(cacheKey, c.res.clone()));
  }
});

publicContentRoute.openapi(
  createRoute({
    method: 'get',
    path: '/{contentType}',
    tags: ['Public content'],
    summary: 'List published entries for a content type',
    request: { params: contentTypeParamSchema, query: listQuerySchema },
    responses: {
      200: {
        description: 'Every published entry for this content type, or only the featured ones with ?featured=true.',
        content: { 'application/json': { schema: z.array(entrySchema) } },
      },
      404: {
        description: 'No content type with that slug.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { contentType: contentTypeSlug } = c.req.valid('param');
    const { featured } = c.req.valid('query');
    const db = getDb(c);
    const contentType = await getContentTypeBySlug(db, contentTypeSlug);
    if (!contentType) {
      return c.json({ error: 'Content type not found' }, 404);
    }

    const entries = await listPublishedEntriesForContentType(db, contentType.id, featured === 'true');
    const richText = await loadRichTextFields(db);
    return c.json(entries.map((row) => toEntry(row, richText)), 200);
  },
);

publicContentRoute.openapi(
  createRoute({
    method: 'get',
    path: '/{contentType}/{slug}',
    tags: ['Public content'],
    summary: 'Get a published entry by slug',
    request: { params: entryParamSchema },
    responses: {
      200: {
        description: 'The published entry.',
        content: { 'application/json': { schema: entrySchema } },
      },
      404: {
        description: 'No content type with that slug, or no published entry with that slug — indistinguishable from the outside, same as a draft entry.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { contentType: contentTypeSlug, slug } = c.req.valid('param');
    const db = getDb(c);
    const contentType = await getContentTypeBySlug(db, contentTypeSlug);
    if (!contentType) {
      return c.json({ error: 'Content type not found' }, 404);
    }

    const entry = await getPublishedEntryBySlug(db, contentType.id, slug);
    if (!entry) {
      return c.json({ error: 'Entry not found' }, 404);
    }

    return c.json(toEntry(entry, await loadRichTextFields(db)), 200);
  },
);
