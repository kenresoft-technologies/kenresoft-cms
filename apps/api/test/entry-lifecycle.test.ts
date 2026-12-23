import {
  createExecutionContext,
  createScheduledController,
  env,
  SELF,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { createDb } from '@kenresoft-cms/database';
import { describe, expect, it } from 'vitest';

import worker from '../src/index';
import { createContentType } from '../src/repositories/content-types';
import { createEntry, getEntryById, listEntryRevisions, publishDueEntries } from '../src/repositories/entries';
import { createPage, getPageById, listPageRevisions, publishDuePages } from '../src/repositories/pages';
import { signUpVerifiedAndGetCookie } from './helpers/auth';

const db = createDb(env.DB);
const ADMIN = 'https://example.com/api/v1/admin';
const PUBLIC = 'https://example.com/api/v1/public';
// publishAt is stored to the second.
const seconds = (offsetMs: number) => new Date(Math.floor((Date.now() + offsetMs) / 1000) * 1000);
const past = () => seconds(-60_000);
const future = () => seconds(60 * 60_000);

async function ownerHeaders(): Promise<Record<string, string>> {
  const cookie = await signUpVerifiedAndGetCookie('lifecycle-owner@example.test');
  return { Cookie: cookie, 'Content-Type': 'application/json' };
}

function send(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<Response> {
  return SELF.fetch(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController(), env, ctx);
  await waitOnExecutionContext(ctx);
}

function blogPost() {
  return createContentType(db, { name: 'Blog Post', slug: 'blog-post', description: null });
}

describe('un-publishing something that was published on a schedule (real D1)', () => {
  it('keeps an entry a draft after the next sweep, and clears the schedule that already ran', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {}, publishAt: past() }, null);
    await runScheduled();
    expect((await getEntryById(db, entry.id))?.status).toBe('published');

    const response = await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { status: 'draft' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'draft', publishAt: null });

    await runScheduled();
    expect((await getEntryById(db, entry.id))?.status).toBe('draft');
  });

  it('does the same when the editor sends the elapsed date back, as the entry editor does', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const publishAt = past();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'published', data: {}, publishAt }, null);

    const response = await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, {
      status: 'draft',
      publishAt: publishAt.toISOString(),
    });
    expect(await response.json()).toMatchObject({ status: 'draft', publishAt: null });

    await runScheduled();
    expect((await getEntryById(db, entry.id))?.status).toBe('draft');
  });

  it('still honours a new, future schedule set while un-publishing', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'published', data: {}, publishAt: past() }, null);
    const next = future();

    const response = await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, {
      status: 'draft',
      publishAt: next.toISOString(),
    });
    expect(await response.json()).toMatchObject({ status: 'draft', publishAt: next.toISOString() });
  });

  it('still publishes a draft given a date in the past, and keeps the date on publish', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {} }, null);
    const publishAt = past();
    await (await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { publishAt: publishAt.toISOString() })).json();

    await runScheduled();
    expect(await getEntryById(db, entry.id)).toMatchObject({ status: 'published', publishAt });
  });

  it('keeps an entry a draft after restoring a draft revision of it', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {}, publishAt: past() }, null);
    await runScheduled();
    const draftRevision = (await listEntryRevisions(db, entry.id)).find((revision) => revision.status === 'draft')!;

    const response = await send('POST', `${ADMIN}/entries/${entry.id}/revisions/${draftRevision.id}/restore`, headers);
    expect(await response.json()).toMatchObject({ status: 'draft' });

    await runScheduled();
    expect((await getEntryById(db, entry.id))?.status).toBe('draft');
  });

  it('keeps a page a draft after the next sweep', async () => {
    const headers = await ownerHeaders();
    const page = await createPage(
      db,
      { route: '/about', title: 'About', blocks: { blocks: [] }, status: 'draft', publishAt: past() },
      null,
    );
    await runScheduled();
    expect((await getPageById(db, page.id))?.status).toBe('published');

    const response = await send('PATCH', `${ADMIN}/pages/${page.id}`, headers, { status: 'draft' });
    expect(await response.json()).toMatchObject({ status: 'draft', publishAt: null });

    await runScheduled();
    expect((await getPageById(db, page.id))?.status).toBe('draft');
  });
});

describe('overlapping publish sweeps (real D1)', () => {
  it('publishes each due entry once', async () => {
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {}, publishAt: past() }, null);

    const results = await Promise.all([publishDueEntries(db), publishDueEntries(db), publishDueEntries(db)]);

    expect(results.flat().map((row) => row.id)).toEqual([entry.id]);
    // One revision from creating it, one from the single publish.
    expect(await listEntryRevisions(db, entry.id)).toHaveLength(2);
  });

  it('publishes each due page once', async () => {
    const page = await createPage(
      db,
      { route: '/about', title: 'About', blocks: { blocks: [] }, status: 'draft', publishAt: past() },
      null,
    );

    const results = await Promise.all([publishDuePages(db), publishDuePages(db), publishDuePages(db)]);

    expect(results.flat().map((row) => row.id)).toEqual([page.id]);
    expect(await listPageRevisions(db, page.id)).toHaveLength(2);
  });
});

describe('entry slug and folder conflicts (real D1)', () => {
  it('answers a taken slug with 409 on create, update and restore, and leaves no stray revision', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const first = await createEntry(db, type.id, { slug: 'first', status: 'draft', data: {} }, null);
    const second = await createEntry(db, type.id, { slug: 'second', status: 'draft', data: {} }, null);

    const create = await send('POST', `${ADMIN}/entries?contentTypeId=${type.id}`, headers, { slug: 'first', data: {} });
    expect(create.status).toBe(409);
    expect((await create.json<{ error: string }>()).error).toContain('first');

    const update = await send('PATCH', `${ADMIN}/entries/${second.id}`, headers, { slug: 'first' });
    expect(update.status).toBe(409);
    expect((await update.json<{ error: string }>()).error).toContain('first');
    expect(await listEntryRevisions(db, second.id)).toHaveLength(1);

    // first → renamed, second takes over "first", so restoring first's original revision collides.
    const original = (await listEntryRevisions(db, first.id))[0]!;
    expect((await send('PATCH', `${ADMIN}/entries/${first.id}`, headers, { slug: 'renamed' })).status).toBe(200);
    expect((await send('PATCH', `${ADMIN}/entries/${second.id}`, headers, { slug: 'first' })).status).toBe(200);
    const restore = await send('POST', `${ADMIN}/entries/${first.id}/revisions/${original.id}/restore`, headers);
    expect(restore.status).toBe(409);
    expect((await restore.json<{ error: string }>()).error).toContain('first');
    expect((await getEntryById(db, first.id))?.slug).toBe('renamed');
  });

  it('allows the same slug in another content type, and re-saving an entry under its own slug', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const other = await createContentType(db, { name: 'News', slug: 'news', description: null });
    const entry = await createEntry(db, type.id, { slug: 'same', status: 'draft', data: {} }, null);

    expect((await send('POST', `${ADMIN}/entries?contentTypeId=${other.id}`, headers, { slug: 'same', data: {} })).status).toBe(201);
    expect((await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { slug: 'same', data: { a: 1 } })).status).toBe(200);
  });

  it('404s an unknown content type and 400s an unknown folder', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {} }, null);

    const noType = await send('POST', `${ADMIN}/entries?contentTypeId=nope`, headers, { slug: 'x', data: {} });
    expect(noType.status).toBe(404);
    expect(await noType.json()).toEqual({ error: 'Content type not found' });

    const createBadFolder = await send('POST', `${ADMIN}/entries?contentTypeId=${type.id}`, headers, {
      slug: 'x',
      data: {},
      folderId: 'nope',
    });
    expect(createBadFolder.status).toBe(400);
    expect(await createBadFolder.json()).toEqual({ error: 'No entry folder with that id' });

    const updateBadFolder = await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { folderId: 'nope' });
    expect(updateBadFolder.status).toBe(400);
    await updateBadFolder.body?.cancel();
  });
});

describe('duplicate names elsewhere (real D1)', () => {
  it('answers with a JSON 409 instead of a bare 500', async () => {
    const headers = await ownerHeaders();
    const commerce = 'https://example.com/api/plugins/commerce/v1';

    const type = await (await send('POST', `${ADMIN}/content-types`, headers, { name: 'A', slug: 'a' })).json<{ id: string }>();
    const other = await (await send('POST', `${ADMIN}/content-types`, headers, { name: 'B', slug: 'b' })).json<{ id: string }>();
    const field = { name: 'title', label: 'Title', fieldType: 'text' };
    expect((await send('POST', `${ADMIN}/content-types/${type.id}/fields`, headers, field)).status).toBe(201);
    expect((await send('POST', `${ADMIN}/forms`, headers, { name: 'Contact', slug: 'contact' })).status).toBe(201);
    expect((await send('POST', `${commerce}/categories`, headers, { name: 'Books', slug: 'books' })).status).toBe(201);
    const product = { name: 'Mug', slug: 'mug', basePrice: 100, currency: 'NGN' };
    expect((await send('POST', `${commerce}/products`, headers, product)).status).toBe(201);

    const attempts: [string, string, unknown][] = [
      ['POST', `${ADMIN}/content-types`, { name: 'A again', slug: 'a' }],
      ['PATCH', `${ADMIN}/content-types/${other.id}`, { slug: 'a' }],
      ['POST', `${ADMIN}/content-types/${type.id}/fields`, field],
      ['POST', `${ADMIN}/forms`, { name: 'Contact again', slug: 'contact' }],
      ['POST', `${commerce}/categories`, { name: 'Books again', slug: 'books' }],
      ['POST', `${commerce}/products`, product],
    ];
    for (const [method, url, body] of attempts) {
      const response = await send(method, url, headers, body);
      expect(response.status, `${method} ${url}`).toBe(409);
      const { error } = await response.json<{ error: string }>();
      expect(error, `${method} ${url}`).toMatch(/already/i);
      expect(error).not.toMatch(/UNIQUE constraint|plugin_commerce|content_types/);
    }
  });
});

describe('public cache after entry changes (real D1)', () => {
  const title = async (url: string) => {
    const response = await SELF.fetch(url);
    return { status: response.status, body: await response.json<unknown>() };
  };

  it('stops serving the old address as soon as an entry is renamed', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'old', status: 'published', data: {} }, null);
    expect((await title(`${PUBLIC}/blog-post/old`)).status).toBe(200);

    await (await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { slug: 'new' })).json();

    expect((await title(`${PUBLIC}/blog-post/old`)).status).toBe(404);
    expect((await title(`${PUBLIC}/blog-post/new`)).status).toBe(200);
  });

  it('never keeps a copy it could not clear: extra or oddly written parameters always get fresh content', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    const entry = await createEntry(db, type.id, { slug: 'a', status: 'published', data: { v: 1 } }, null);
    const page = await createPage(db, { route: '/about', title: 'One', blocks: { blocks: [] }, status: 'published' }, null);
    const urls = [
      'blog-post?utm_source=x', 'blog-post?featured=true&t=1', 'blog-post/a?featured=true', 'blog-post/%61',
      'pages/by-route?route=/about', 'pages/by-route?route=%2Fabout', 'pages/by-route?route=/about&utm_source=x', 'pages?route=/about',
    ].map((path) => `${PUBLIC}/${path}`);
    for (const url of urls) expect((await title(url)).status, url).toBe(200);

    await (await send('PATCH', `${ADMIN}/entries/${entry.id}`, headers, { data: { v: 2 }, featured: true })).json();
    await (await send('PATCH', `${ADMIN}/pages/${page.id}`, headers, { title: 'Two' })).json();

    for (const url of urls) {
      const text = JSON.stringify((await title(url)).body);
      expect(text, url).toMatch(/"v":2|"title":"Two"/);
    }
    // An invalid filter is still refused rather than answered from the unfiltered copy.
    expect((await title(`${PUBLIC}/blog-post`)).status).toBe(200);
    expect((await title(`${PUBLIC}/blog-post?featured=no`)).status).toBe(400);
  });

  it('shows a scheduled featured entry in the featured list as soon as it publishes', async () => {
    const type = await blogPost();
    expect((await title(`${PUBLIC}/blog-post?featured=true`)).body).toEqual([]);
    await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {}, publishAt: past(), featured: true }, null);

    await runScheduled();

    expect((await title(`${PUBLIC}/blog-post?featured=true`)).body).toMatchObject([{ slug: 'a' }]);
  });

  it('shows an imported change in the featured list, and records an import that publishes', async () => {
    const headers = await ownerHeaders();
    const type = await blogPost();
    await createEntry(db, type.id, { slug: 'a', status: 'draft', data: {}, featured: true }, null);
    expect((await title(`${PUBLIC}/blog-post?featured=true`)).body).toEqual([]);

    const response = await send('POST', `${ADMIN}/entries/import?contentTypeId=${type.id}`, headers, {
      entries: [
        { slug: 'a', status: 'published', data: {}, publishAt: null },
        { slug: 'b', status: 'draft', data: {}, publishAt: null },
      ],
    });
    expect(await response.json()).toEqual({ created: 1, updated: 1, errors: [] });

    expect((await title(`${PUBLIC}/blog-post?featured=true`)).body).toMatchObject([{ slug: 'a' }]);
    const { results } = await env.DB.prepare(
      "SELECT action, COUNT(*) AS n FROM audit_log WHERE action LIKE 'entry.%' GROUP BY action ORDER BY action",
    ).all();
    expect(results).toEqual([
      { action: 'entry.created', n: 1 },
      { action: 'entry.published', n: 1 },
      { action: 'entry.updated', n: 1 },
    ]);
  });
});
