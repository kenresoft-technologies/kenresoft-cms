import { SELF, env } from 'cloudflare:test';
import { createDb } from '@kenresoft-cms/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createContentType } from '../src/repositories/content-types';
import { createEntry } from '../src/repositories/entries';
import { createMedia } from '../src/repositories/media';
import { createMediaFolder } from '../src/repositories/media-folders';
import { createPage } from '../src/repositories/pages';
import { createReusableBlock } from '../src/repositories/reusable-blocks';
import { signUpVerifiedAndGetCookie } from './helpers/auth';

const db = createDb(env.DB);

async function authedCookie(email: string): Promise<string> {
  return signUpVerifiedAndGetCookie(email, { password: 'correct horse battery staple', name: 'Test User' });
}

describe('cache routes (real D1)', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM entry_revisions');
    await env.DB.exec('DELETE FROM entries');
    await env.DB.exec('DELETE FROM field_definitions');
    await env.DB.exec('DELETE FROM content_types');
    await env.DB.exec('DELETE FROM media');
    await env.DB.exec('DELETE FROM session');
    await env.DB.exec('DELETE FROM account');
    await env.DB.exec('DELETE FROM user');
  });

  it('rejects purging the cache from an editor, purges only published entries as an owner', async () => {
    const ownerCookie = await authedCookie('cache-owner@example.test');
    const editorCookie = await authedCookie('cache-editor@example.test');
    const headers = { Cookie: ownerCookie, 'Content-Type': 'application/json' };

    const contentType = await (
      await SELF.fetch('https://example.com/api/v1/admin/content-types', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Blog Post', slug: 'blog-post' }),
      })
    ).json<{ id: string }>();

    await SELF.fetch(`https://example.com/api/v1/admin/entries?contentTypeId=${contentType.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'published-one', status: 'published', data: {} }),
    });
    await SELF.fetch(`https://example.com/api/v1/admin/entries?contentTypeId=${contentType.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ slug: 'still-a-draft', status: 'draft', data: {} }),
    });

    const editorAttempt = await SELF.fetch('https://example.com/api/v1/admin/cache/purge', {
      method: 'POST',
      headers: { Cookie: editorCookie },
    });
    expect(editorAttempt.status).toBe(403);

    const response = await SELF.fetch('https://example.com/api/v1/admin/cache/purge', {
      method: 'POST',
      headers: { Cookie: ownerCookie },
    });
    expect(response.status).toBe(200);
    // The three site-wide lists (global variables, route patterns, pages), the content type's two
    // lists (all and featured) and the published entry itself. The draft is never included, since
    // only published entries have a public address at all.
    expect(await response.json()).toEqual({
      id: expect.any(String),
      totalItems: 6,
      processedItems: 6,
      done: true,
    });
  });

  it('clears every kind of cached public response', async () => {
    const cookie = await authedCookie('cache-everything@example.test');
    const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
    const type = await createContentType(db, { name: 'Post', slug: 'post', description: null });
    await createContentType(db, { name: 'Empty', slug: 'empty', description: null });
    await createEntry(db, type.id, { slug: 'hello', status: 'published', data: {}, featured: true }, null);
    await createPage(db, { route: '/about/team', title: 'Team', blocks: { blocks: [] }, status: 'published' }, null);
    const block = await createReusableBlock(db, { name: 'B', type: 'spacer', config: { size: 'md' } });
    const folder = await createMediaFolder(db, { name: 'Hero', slug: 'hero' });
    const media = await createMedia(db, {
      key: 'media/x.png', filename: 'x.png', contentType: 'image/png', size: 3, width: 1, height: 1, altText: null, folderId: folder.id, visibility: 'public',
    });
    await env.MEDIA_BUCKET.put('media/x.png', 'png');

    const paths = [
      'global-variables', 'route-patterns', 'pages', 'pages/by-route?route=/about/team', 'post', 'post?featured=true',
      'post/hello', 'empty', 'empty?featured=true', `reusable-blocks/${block.id}`, 'media/folders/hero', `media/${media.id}`, `media/${media.id}/file`,
    ];
    const stored: string[] = [];
    const put = vi.spyOn(Object.getPrototypeOf(caches.default) as Cache, 'put').mockImplementation(async (key) => {
      stored.push((key as Request).url);
    });
    for (const path of paths) {
      const response = await SELF.fetch(`https://example.com/api/v1/public/${path}`);
      expect(response.status, path).toBe(200);
      await response.arrayBuffer();
    }
    await vi.waitFor(() => expect(stored).toHaveLength(paths.length));
    put.mockRestore();

    await (await SELF.fetch('https://example.com/api/v1/admin/cache/purge', { method: 'POST', headers })).json();
    const job = await env.DB.prepare('SELECT paths FROM cache_purge_jobs').first<{ paths: string }>();
    const purged = (JSON.parse(job!.paths) as string[]).map((path) => `https://public-cache.internal${path}`);
    expect(purged.sort()).toEqual(stored.sort());
  });
});
