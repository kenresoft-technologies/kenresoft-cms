import { SELF, env } from 'cloudflare:test';
import { createDb, entries, media } from '@kenresoft-cms/database';
import { describe, expect, it } from 'vitest';

import { attachmentDisposition } from '../src/lib/content-disposition';
import { createContentType } from '../src/repositories/content-types';
import { createMediaAttachment } from '../src/repositories/media-attachments';
import { createMedia } from '../src/repositories/media';
import { signUpVerifiedAndGetCookie } from './helpers/auth';

const db = createDb(env.DB);
const ADMIN = 'https://example.com/api/v1/admin';

const send = (method: string, url: string, cookie: string, body?: unknown) =>
  SELF.fetch(url, {
    method,
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const owner = () => signUpVerifiedAndGetCookie('files-owner@example.test');
const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF');

const mediaRow = (i: number | string, visibility: 'public' | 'private' = 'public') => ({
  key: `media/${i}.png`,
  filename: `${i}.png`,
  // The column's type only lists the public image formats; a private file may also be a document.
  contentType: (visibility === 'public' ? 'image/png' : 'application/pdf') as 'image/png',
  size: 1,
  width: null,
  height: null,
  altText: null,
  folderId: null,
  visibility,
});

describe('moving many items at once (real D1)', () => {
  it('moves as many media items as the API accepts', async () => {
    const cookie = await owner();
    const folder = await (await send('POST', `${ADMIN}/media-folders`, cookie, { name: 'Big', slug: 'big' })).json<{ id: string }>();
    const ids: string[] = [];
    for (let start = 0; start < 200; start += 10) {
      const rows = await db.insert(media).values(Array.from({ length: 10 }, (_, i) => mediaRow(start + i))).returning({ id: media.id });
      ids.push(...rows.map((row) => row.id));
    }

    const response = await send('POST', `${ADMIN}/media/move`, cookie, { mediaIds: ids, folderId: folder.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ moved: 200 });
    const moved = await env.DB.prepare('SELECT COUNT(*) AS n FROM media WHERE folder_id = ?').bind(folder.id).first<{ n: number }>();
    expect(moved?.n).toBe(200);
    // And back out again, which has to look up the folders they came from.
    expect(await (await send('POST', `${ADMIN}/media/move`, cookie, { mediaIds: ids, folderId: null })).json()).toEqual({ moved: 200 });
  });

  it('moves many entries, ignoring repeated and unknown ids', async () => {
    const cookie = await owner();
    const type = await createContentType(db, { name: 'Post', slug: 'post' });
    const folder = await (await send('POST', `${ADMIN}/entry-folders?contentTypeId=${type.id}`, cookie, { name: 'Big' })).json<{ id: string }>();
    const ids: string[] = [];
    for (let start = 0; start < 200; start += 10) {
      const values = Array.from({ length: 10 }, (_, i) => ({ contentTypeId: type.id, slug: `p-${start + i}`, status: 'draft' as const, data: {} }));
      ids.push(...(await db.insert(entries).values(values).returning({ id: entries.id })).map((row) => row.id));
    }

    const response = await send('POST', `${ADMIN}/entry-folders/move`, cookie, { entryIds: [...ids, ids[0], 'nope'], folderId: folder.id });
    expect(response.status).toBe(200);
    const moved = await response.json<{ folderId: string }[]>();
    expect(moved).toHaveLength(200);
    expect(moved.every((entry) => entry.folderId === folder.id)).toBe(true);
  });
});

describe('entry folders (real D1)', () => {
  it('refuses to move a folder next to another with the same name', async () => {
    const cookie = await owner();
    const type = await createContentType(db, { name: 'Post', slug: 'post' });
    const create = async (name: string, parentId: string | null) =>
      (await send('POST', `${ADMIN}/entry-folders?contentTypeId=${type.id}`, cookie, { name, parentId })).json<{ id: string }>();
    const parent = await create('Parent', null);
    await create('News', null);
    const nested = await create('News', parent.id);

    const response = await send('PATCH', `${ADMIN}/entry-folders/${nested.id}`, cookie, { parentId: null });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'A folder with that name already exists here' });
    expect((await send('PATCH', `${ADMIN}/entry-folders/${nested.id}`, cookie, { parentId: null, name: 'Old news' })).status).toBe(200);
  });
});

describe('private files (real D1 + R2)', () => {
  it("keep a form submission's attachment away from authors, who can't open the submission", async () => {
    const ownerCookie = await owner();
    const cookies = {
      author: await signUpVerifiedAndGetCookie('files-author@example.test', { role: 'author' }),
      viewer: await signUpVerifiedAndGetCookie('files-viewer@example.test', { role: 'viewer' }),
      editor: await signUpVerifiedAndGetCookie('files-editor@example.test', { role: 'editor' }),
      owner: ownerCookie,
    };
    const attached = await createMedia(db, mediaRow('cv', 'private'));
    const onReply = await createMedia(db, mediaRow('reply', 'private'));
    const ordinary = await createMedia(db, mediaRow('price-list', 'private'));
    for (const row of [attached, onReply, ordinary]) await env.MEDIA_BUCKET.put(row.key, PDF);
    await createMediaAttachment(db, { mediaId: attached.id, ownerType: 'form_submission', ownerId: 's1', fieldName: 'cv' });
    await createMediaAttachment(db, { mediaId: onReply.id, ownerType: 'form_submission_reply', ownerId: 'r1', fieldName: null });

    const status = async (role: keyof typeof cookies, id: string) => {
      const response = await SELF.fetch(`${ADMIN}/media/${id}/file`, { headers: { Cookie: cookies[role] } });
      await response.arrayBuffer();
      return response.status;
    };
    expect(await status('author', attached.id)).toBe(404);
    expect(await status('author', onReply.id)).toBe(404);
    expect(await status('author', ordinary.id)).toBe(200);
    for (const role of ['viewer', 'editor', 'owner'] as const) expect(await status(role, attached.id), role).toBe(200);
  });

  it('refuses an oversized upload with a clear message', async () => {
    const cookie = await owner();
    const form = new FormData();
    form.set('file', new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' }));
    const response = await SELF.fetch(`${ADMIN}/media`, { method: 'POST', headers: { Cookie: cookie }, body: form });
    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toContain('File must be between');
  });
});

describe('download filenames', () => {
  it('can be sent as a header whatever characters they contain', () => {
    const cases: [string, string][] = [
      ['cv.pdf', 'attachment; filename="cv.pdf"'],
      ['a"b\\c\r\nX-Evil: 1.pdf', 'attachment; filename="abcX-Evil: 1.pdf"'],
      ['简历.pdf', "attachment; filename=\"__.pdf\"; filename*=UTF-8''%E7%AE%80%E5%8E%86.pdf"],
      ["l'été (1).pdf", "attachment; filename=\"l'_t_ (1).pdf\"; filename*=UTF-8''l%27%C3%A9t%C3%A9%20%281%29.pdf"],
      ['\ud800.pdf', 'attachment; filename="_.pdf"'],
      ['"', 'attachment; filename="file"'],
    ];
    for (const [filename, expected] of cases) {
      const header = attachmentDisposition(filename);
      expect(header).toBe(expected);
      expect(() => new Response(null, { headers: { 'Content-Disposition': header } })).not.toThrow();
    }
  });

  it('download a submitted file named in another script', async () => {
    const cookie = await owner();
    const form = await (await send('POST', `${ADMIN}/forms`, cookie, { name: 'Jobs', slug: 'jobs' })).json<{ id: string }>();
    await send('POST', `${ADMIN}/forms/${form.id}/fields`, cookie, { name: 'cv', label: 'CV', fieldType: 'file', required: true });
    const body = new FormData();
    body.set('cv', new File([PDF], '简历.pdf', { type: 'application/pdf' }));
    const submitted = await SELF.fetch('https://example.com/api/v1/public/forms/jobs/submissions', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': 'files-1' },
      body,
    });
    expect(submitted.status).toBe(201);
    await submitted.text();
    const submission = await env.DB.prepare('SELECT id FROM form_submissions').first<{ id: string }>();

    const file = await SELF.fetch(`${ADMIN}/forms/${form.id}/submissions/${submission!.id}/files/cv`, { headers: { Cookie: cookie } });
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF);
    expect(file.headers.get('Content-Disposition')).toContain("filename*=UTF-8''%E7%AE%80%E5%8E%86.pdf");
  });
});
