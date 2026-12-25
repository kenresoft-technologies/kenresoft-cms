import { createRoute, z } from '@hono/zod-openapi';
import {
  altTextSchema,
  importExternalMediaSchema,
  isVideoContentType,
  MAX_VIDEO_BYTES,
  MEDIA_VISIBILITIES,
  mediaSchema,
  moveMediaSchema,
  pixabaySearchResponseSchema,
  PUBLIC_MEDIA_CONTENT_TYPES,
  updateMediaSchema,
} from '@kenresoft-cms/contracts';
import type { Media, MediaVisibility } from '@kenresoft-cms/contracts';

import { recordAudit } from '../../lib/audit';
import { getDb } from '../../lib/db';
import { createOpenApiApp } from '../../lib/openapi';
import { fetchExternalImage, searchPixabay } from '../../lib/external-media';
import { resolvePixabayKey } from '../../lib/secret-store';
import {
  deleteMediaFile,
  MAX_UPLOAD_BYTES,
  setVideoPoster,
  UPLOAD_SIZE_ERROR,
  uploadMedia,
  uploadVideo,
} from '../../lib/media-service';
import { invalidatePublicMediaCache, invalidatePublicMediaFolderCache } from '../../lib/public-cache';
import { streamVideo } from '../../lib/video-response';
import { canReadForms } from '../../middleware/require-forms-access';
import { requireRole } from '../../middleware/require-role';
import { getMediaFolderById } from '../../repositories/media-folders';
import { countAttachmentsForMedia } from '../../repositories/media-attachments';
import { getMediaById, listFolderIdsOfMedia, listMedia, moveMediaToFolder, updateMedia } from '../../repositories/media';
import type { Bindings } from '../../lib/env';
import type { AuthedVariables } from '../../middleware/require-session';
import type { Media as DbMedia } from '@kenresoft-cms/database';

export const mediaRoute = createOpenApiApp<{ Bindings: Bindings; Variables: AuthedVariables }>();

const notFoundSchema = z.object({ error: z.string() });
const idParamSchema = z.object({ id: z.string().min(1) });

function toMedia(row: DbMedia): Media {
  return {
    id: row.id,
    key: row.key,
    filename: row.filename,
    contentType: row.contentType,
    size: row.size,
    width: row.width,
    height: row.height,
    duration: row.duration,
    hasPoster: row.posterKey !== null,
    altText: row.altText,
    visibility: row.visibility,
    folderId: row.folderId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

mediaRoute.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Media'],
    summary: 'List media items, optionally scoped to a folder',
    request: {
      query: z.object({
        // Omitted = every item regardless of folder (the default library view). "unfiled" =
        // only items with no folder. Any other value = only that folder's items.
        folderId: z.string().optional(),
      }),
    },
    responses: {
      200: {
        description: 'Matching media items, newest first.',
        content: { 'application/json': { schema: z.array(mediaSchema) } },
      },
    },
  }),
  async (c) => {
    const db = getDb(c);
    const { folderId } = c.req.valid('query');
    const scope = folderId === undefined ? undefined : folderId === 'unfiled' ? null : folderId;
    return c.json((await listMedia(db, scope)).map(toMedia), 200);
  },
);

// Server-side proxy so PIXABAY_API_KEY never reaches the browser. Registered before any `/:id`
// route so "external" is never read as a media id.
mediaRoute.openapi(
  createRoute({
    method: 'get',
    path: '/external/pixabay',
    tags: ['Media'],
    summary: 'Search Pixabay for stock photos to import',
    middleware: requireRole('admin', 'editor'),
    request: {
      query: z.object({
        q: z.string().max(100).optional(),
        page: z.coerce.number().int().min(1).max(100).optional(),
      }),
    },
    responses: {
      200: {
        description: 'Matching photos, or `configured: false` when no PIXABAY_API_KEY is set.',
        content: { 'application/json': { schema: pixabaySearchResponseSchema } },
      },
      502: {
        description: 'Pixabay could not be reached or rejected the request.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { q, page } = c.req.valid('query');
    const { key } = await resolvePixabayKey(getDb(c), c.env);
    const result = await searchPixabay(key ?? undefined, q?.trim() ?? '', page ?? 1);
    if (!result.ok) return c.json({ error: result.error }, 502);
    return c.json(result.result, 200);
  },
);

// Multipart upload — validates the file's actual bytes via magic-number sniffing rather than
// a declared Content-Type, so it doesn't fit a static Zod request-body schema and stays a
// plain (non-.openapi()) route. Registered with the registry directly below purely so it
// still shows up in the generated doc, since a plain route otherwise wouldn't.
// author/viewer can't manage media (§10) — everyone else (admin/editor) can.
mediaRoute.post('/', requireRole('admin', 'editor'), async (c) => {
  const form = await c.req.formData().catch(() => null);
  if (!form) {
    return c.json({ error: 'Expected multipart/form-data' }, 400);
  }

  const file = form.get('file');
  if (!(file instanceof File)) {
    return c.json({ error: 'file field is required' }, 400);
  }
  // Refused before it is copied into memory; uploadMedia checks the real bytes again.
  if (file.size > MAX_UPLOAD_BYTES) {
    return c.json({ error: UPLOAD_SIZE_ERROR }, 400);
  }

  const altTextRaw = form.get('altText');
  const altTextParsed = altTextSchema.safeParse(
    typeof altTextRaw === 'string' && altTextRaw.length > 0 ? altTextRaw : undefined,
  );
  if (!altTextParsed.success) {
    return c.json({ error: 'Validation failed', issues: altTextParsed.error.issues }, 400);
  }

  const db = getDb(c);
  const folderIdRaw = form.get('folderId');
  let folderId: string | null = null;
  let uploadFolder = null;
  if (typeof folderIdRaw === 'string' && folderIdRaw.length > 0) {
    uploadFolder = await getMediaFolderById(db, folderIdRaw);
    if (!uploadFolder) {
      return c.json({ error: 'No media folder with that id' }, 400);
    }
    folderId = folderIdRaw;
  }

  const visibilityRaw = form.get('visibility');
  let visibility: MediaVisibility = 'public';
  if (typeof visibilityRaw === 'string' && visibilityRaw.length > 0) {
    if (!(MEDIA_VISIBILITIES as readonly string[]).includes(visibilityRaw)) {
      return c.json({ error: 'visibility must be "public" or "private"' }, 400);
    }
    visibility = visibilityRaw as MediaVisibility;
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const result = await uploadMedia(db, c.env.MEDIA_BUCKET, {
    bytes,
    filename: file.name,
    altText: altTextParsed.data ?? null,
    folderId,
    visibility,
  });
  if (!result.ok) {
    return c.json({ error: result.error }, 400);
  }
  const row = result.media;
  await recordAudit(db, {
    actorUserId: c.get('user').id,
    action: 'media.uploaded',
    targetType: 'media',
    targetId: row.id,
    metadata: { filename: row.filename, contentType: row.contentType, size: row.size },
  });
  if (uploadFolder) await invalidatePublicMediaFolderCache(uploadFolder.slug);

  return c.json(toMedia(row), 201);
});

// The file itself is the request body, not a form field, so it can stream into storage without being
// held in memory; that is also why it isn't a static Zod body (documented with registerPath below).
const videoUploadQuerySchema = z.object({
  filename: z.string().trim().min(1).max(255),
  altText: altTextSchema,
  folderId: z.string().min(1).optional(),
});

mediaRoute.post('/videos', requireRole('admin', 'editor'), async (c) => {
  const query = videoUploadQuerySchema.safeParse(c.req.query());
  if (!query.success) {
    return c.json({ error: 'Validation failed', issues: query.error.issues }, 400);
  }
  const size = Number(c.req.header('content-length'));
  const body = c.req.raw.body;
  if (!body || !Number.isInteger(size)) {
    return c.json({ error: 'Send the video file as the request body' }, 400);
  }
  if (size > MAX_VIDEO_BYTES) {
    return c.json({ error: `A video can be up to ${MAX_VIDEO_BYTES / 1024 / 1024} MB` }, 413);
  }

  const db = getDb(c);
  const { filename, altText, folderId } = query.data;
  const folder = folderId ? await getMediaFolderById(db, folderId) : null;
  if (folderId && !folder) {
    return c.json({ error: 'No media folder with that id' }, 400);
  }

  const result = await uploadVideo(db, c.env.MEDIA_BUCKET, {
    body,
    size,
    filename,
    altText: altText ?? null,
    folderId: folderId ?? null,
  });
  if (!result.ok) {
    return c.json({ error: result.error }, 400);
  }
  const row = result.media;
  await recordAudit(db, {
    actorUserId: c.get('user').id,
    action: 'media.uploaded',
    targetType: 'media',
    targetId: row.id,
    metadata: { filename: row.filename, contentType: row.contentType, size: row.size },
  });
  if (folder) await invalidatePublicMediaFolderCache(folder.slug);

  return c.json(toMedia(row), 201);
});

mediaRoute.openAPIRegistry.registerPath({
  method: 'post',
  path: '/videos',
  tags: ['Media'],
  summary: 'Upload a video',
  description:
    'The file is the raw request body (not multipart), up to 95 MB, with a Content-Length. MP4 or MOV with H.264 ' +
    'video, checked by its actual bytes. Set its still picture afterwards with PUT /{id}/poster.',
  request: {
    query: videoUploadQuerySchema,
    body: { content: { 'video/mp4': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } } },
  },
  responses: {
    201: { description: 'The created media item.', content: { 'application/json': { schema: mediaSchema } } },
    400: {
      description: 'Not a video, or not one every browser can play.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
    413: { description: 'Larger than the limit.', content: { 'application/json': { schema: notFoundSchema } } },
  },
});

// The picture shown before the video plays. The admin takes it from the video itself.
mediaRoute.put('/:id/poster', requireRole('admin', 'editor'), async (c) => {
  const db = getDb(c);
  const video = await getMediaById(db, c.req.param('id'));
  if (!video || !isVideoContentType(video.contentType)) {
    return c.json({ error: 'No video with that id' }, 404);
  }
  if (Number(c.req.header('content-length')) > MAX_UPLOAD_BYTES) {
    return c.json({ error: UPLOAD_SIZE_ERROR }, 400);
  }
  const result = await setVideoPoster(db, c.env.MEDIA_BUCKET, video, new Uint8Array(await c.req.arrayBuffer()));
  if (!result.ok) {
    return c.json({ error: result.error }, 400);
  }
  await recordAudit(db, {
    actorUserId: c.get('user').id,
    action: 'media.updated',
    targetType: 'media',
    targetId: video.id,
    metadata: { filename: video.filename, changed: 'poster' },
  });
  if (video.folderId) {
    const folder = await getMediaFolderById(db, video.folderId);
    if (folder) await invalidatePublicMediaFolderCache(folder.slug);
  }
  return c.json(toMedia(result.media), 200);
});

mediaRoute.openAPIRegistry.registerPath({
  method: 'put',
  path: '/{id}/poster',
  tags: ['Media'],
  summary: "Set a video's still picture",
  description: 'The image (PNG, JPEG, GIF or WebP) is the raw request body. Replaces the previous one.',
  request: {
    params: idParamSchema,
    body: { content: { 'image/jpeg': { schema: z.string().openapi({ type: 'string', format: 'binary' }) } } },
  },
  responses: {
    200: { description: 'The updated media item.', content: { 'application/json': { schema: mediaSchema } } },
    400: { description: 'Not an image.', content: { 'application/json': { schema: notFoundSchema } } },
    404: { description: 'No video with that id.', content: { 'application/json': { schema: notFoundSchema } } },
  },
});

mediaRoute.get('/:id/poster', async (c) => {
  const row = await getMediaById(getDb(c), c.req.param('id'));
  const object = row?.posterKey ? await c.env.MEDIA_BUCKET.get(row.posterKey) : null;
  if (!object) {
    return c.json({ error: 'No picture for that media item' }, 404);
  }
  return new Response(object.body, {
    headers: {
      'Content-Type': object.httpMetadata?.contentType ?? 'image/jpeg',
      // Unlike a file, a poster can be replaced under the same address.
      'Cache-Control': 'private, no-cache',
    },
  });
});

// Downloads the image server-side and stores it exactly like a normal upload (uploadMedia) —
// never hot-linked, so this deployment doesn't depend on the external source staying up, and the
// file is sniffed/validated by the same real-bytes check as every other upload.
mediaRoute.openapi(
  createRoute({
    method: 'post',
    path: '/import-external',
    tags: ['Media'],
    summary: 'Import an image from an external source (Pixabay or Picsum) into the Media Library',
    middleware: requireRole('admin', 'editor'),
    request: { body: { content: { 'application/json': { schema: importExternalMediaSchema } } } },
    responses: {
      201: {
        description: 'The imported media item.',
        content: { 'application/json': { schema: mediaSchema } },
      },
      400: {
        description: 'The external source failed, or returned something unrecognized as an image.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const input = c.req.valid('json');
    const db = getDb(c);

    let folderId: string | null = null;
    if (input.folderId) {
      const folder = await getMediaFolderById(db, input.folderId);
      if (!folder) {
        return c.json({ error: 'No media folder with that id' }, 400);
      }
      folderId = input.folderId;
    }

    const fetched = await fetchExternalImage(input);
    if (!fetched.ok) {
      return c.json({ error: fetched.error }, 400);
    }

    const result = await uploadMedia(db, c.env.MEDIA_BUCKET, {
      bytes: fetched.bytes,
      filename: fetched.filename,
      altText: input.altText ?? null,
      folderId,
    });
    if (!result.ok) {
      return c.json({ error: result.error }, 400);
    }
    const row = result.media;
    await recordAudit(db, {
      actorUserId: c.get('user').id,
      action: 'media.imported',
      targetType: 'media',
      targetId: row.id,
      metadata: { source: input.source, filename: row.filename },
    });
    if (folderId) {
      const folder = await getMediaFolderById(db, folderId);
      if (folder) await invalidatePublicMediaFolderCache(folder.slug);
    }

    return c.json(toMedia(row), 201);
  },
);

mediaRoute.openAPIRegistry.registerPath({
  method: 'post',
  path: '/',
  tags: ['Media'],
  summary: 'Upload a media file',
  description:
    'multipart/form-data with a `file` field (required), an `altText` field (optional), and a ' +
    '`visibility` field (optional, "public" or "private" — defaults to "public"; only a ' +
    '"private" asset may be a document rather than an image). The file is accepted or rejected ' +
    'by sniffing its actual bytes, not its declared MIME type.',
  request: {
    body: {
      content: {
        'multipart/form-data': {
          schema: z.object({
            file: z.string().openapi({ type: 'string', format: 'binary' }),
            altText: z.string().optional(),
            visibility: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'The created media item.',
      content: { 'application/json': { schema: mediaSchema } },
    },
    400: {
      description: 'Missing/oversized file, or an unrecognized image format.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
  },
});

// Streams the raw image bytes — not a JSON response, so this stays a plain route too (with a
// docs-only registerPath below for the same reason as the upload route above).
mediaRoute.get('/:id/file', async (c) => {
  const db = getDb(c);
  const row = await getMediaById(db, c.req.param('id'));
  if (!row) {
    return c.json({ error: 'Media not found' }, 404);
  }
  // A private file sent in through a form belongs to that submission, which an Author can't open
  // (require-forms-access.ts), so it can't be reached around that rule by its media id either.
  if (row.visibility === 'private' && !canReadForms(c.get('user').role)) {
    const attachments = await countAttachmentsForMedia(db, row.id);
    if (attachments.some((attachment) => attachment.ownerType.startsWith('form_submission'))) {
      return c.json({ error: 'Media not found' }, 404);
    }
  }

  const cacheControl = 'private, max-age=31536000, immutable';
  if (isVideoContentType(row.contentType)) {
    const response = await streamVideo(c.env.MEDIA_BUCKET, row, c.req.header('range'), cacheControl);
    return response ?? c.json({ error: 'Media file missing from storage' }, 404);
  }

  const object = await c.env.MEDIA_BUCKET.get(row.key);
  if (!object) {
    return c.json({ error: 'Media file missing from storage' }, 404);
  }

  return new Response(object.body, {
    headers: {
      'Content-Type': row.contentType,
      'Cache-Control': cacheControl,
    },
  });
});

mediaRoute.openAPIRegistry.registerPath({
  method: 'get',
  path: '/{id}/file',
  tags: ['Media'],
  summary: 'Download a media file',
  request: { params: idParamSchema },
  responses: {
    200: {
      description: 'The raw file bytes.',
      content: { 'image/png': {}, 'image/jpeg': {}, 'image/gif': {}, 'image/webp': {} },
    },
    404: {
      description: 'No media with that id, or the file is missing from storage.',
      content: { 'application/json': { schema: notFoundSchema } },
    },
  },
});

mediaRoute.openapi(
  createRoute({
    method: 'patch',
    path: '/{id}',
    tags: ['Media'],
    summary: 'Rename a media item or update its alt text',
    description: 'Never touches the file bytes, R2 key, or content type — those are immutable once uploaded (§14).',
    middleware: requireRole('admin', 'editor'),
    request: {
      params: idParamSchema,
      body: { content: { 'application/json': { schema: updateMediaSchema } } },
    },
    responses: {
      200: {
        description: 'The updated media item.',
        content: { 'application/json': { schema: mediaSchema } },
      },
      400: {
        description: 'A document-content-type asset cannot be made public.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
      404: {
        description: 'No media with that id.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const input = c.req.valid('json');
    const db = getDb(c);

    if (input.visibility === 'public') {
      const existing = await getMediaById(db, id);
      if (!existing) {
        return c.json({ error: 'Media not found' }, 404);
      }
      if (!(PUBLIC_MEDIA_CONTENT_TYPES as readonly string[]).includes(existing.contentType)) {
        return c.json({ error: 'A document asset cannot be made public — the public Media contract only allows images and videos' }, 400);
      }
    }

    const row = await updateMedia(db, id, input);
    if (!row) {
      return c.json({ error: 'Media not found' }, 404);
    }

    await recordAudit(db, {
      actorUserId: c.get('user').id,
      action: 'media.updated',
      targetType: 'media',
      targetId: row.id,
      metadata: { filename: row.filename },
    });
    await invalidatePublicMediaCache(row.id);
    if (row.folderId) {
      const folder = await getMediaFolderById(db, row.folderId);
      if (folder) await invalidatePublicMediaFolderCache(folder.slug);
    }

    return c.json(toMedia(row), 200);
  },
);

mediaRoute.openapi(
  createRoute({
    method: 'post',
    path: '/move',
    tags: ['Media'],
    summary: 'Move one or more media items into a folder (or back to unfiled)',
    middleware: requireRole('admin', 'editor'),
    request: {
      body: { content: { 'application/json': { schema: moveMediaSchema } } },
    },
    responses: {
      200: {
        description: 'How many media items were moved.',
        content: { 'application/json': { schema: z.object({ moved: z.number().int() }) } },
      },
      400: {
        description: 'folderId does not reference a real media folder.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { mediaIds, folderId } = c.req.valid('json');
    const db = getDb(c);

    let targetFolder = null;
    if (folderId !== null) {
      targetFolder = await getMediaFolderById(db, folderId);
      if (!targetFolder) {
        return c.json({ error: 'No media folder with that id' }, 400);
      }
    }

    // Every source folder touched needs its public listing cache invalidated too, not just the
    // destination — fetched before the move so the "previous" folder is still known afterward.
    const sourceFolderIds = await listFolderIdsOfMedia(db, mediaIds);

    const moved = await moveMediaToFolder(db, mediaIds, folderId);

    const sourceFolders = await Promise.all(sourceFolderIds.map((id) => getMediaFolderById(db, id)));
    await Promise.all(
      [...sourceFolders.filter((f) => f !== undefined), targetFolder].filter((f) => f !== null && f !== undefined).map((f) => invalidatePublicMediaFolderCache(f!.slug)),
    );

    return c.json({ moved }, 200);
  },
);

mediaRoute.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['Media'],
    summary: 'Delete a media item',
    middleware: requireRole('admin', 'editor'),
    request: { params: idParamSchema },
    responses: {
      204: { description: 'The media item was deleted.' },
      404: {
        description: 'No media with that id.',
        content: { 'application/json': { schema: notFoundSchema } },
      },
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const db = getDb(c);
    const row = await deleteMediaFile(db, c.env.MEDIA_BUCKET, id);
    if (!row) {
      return c.json({ error: 'Media not found' }, 404);
    }

    await recordAudit(db, {
      actorUserId: c.get('user').id,
      action: 'media.deleted',
      targetType: 'media',
      targetId: row.id,
      metadata: { filename: row.filename },
    });
    if (row.folderId) {
      const folder = await getMediaFolderById(db, row.folderId);
      if (folder) await invalidatePublicMediaFolderCache(folder.slug);
    }

    return c.body(null, 204);
  },
);
