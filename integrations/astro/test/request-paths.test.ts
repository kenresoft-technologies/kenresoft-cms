// The paths createKenresoftClient requests. A fake fetch — no network.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createKenresoftClient } from '../src/index.ts';

function setup() {
  const seen: string[] = [];
  const cms = createKenresoftClient({
    url: 'https://api.example.com',
    fetch: (async (input: RequestInfo | URL) => {
      // What a real fetch would request, after resolving any ".." in the path.
      seen.push(new URL(String(input)).href.replace('https://api.example.com', ''));
      return Response.json(null);
    }) as typeof fetch,
  });
  return { cms, seen };
}

describe('request paths', () => {
  it('are unchanged for ordinary slugs and ids', async () => {
    const { cms, seen } = setup();
    await cms.entries.list({ contentType: 'blog-post' });
    await cms.entries.list({ contentType: 'blog-post', featured: true });
    await cms.entries.get({ contentType: 'blog-post', slug: 'hello-world' });
    await cms.entries.get({ contentType: 'blog-post', slug: 'hello-world', previewToken: 'a b' });
    await cms.media.get({ id: '0b9f3c1e-2f4e-4c3a-9d6e-1f2a3b4c5d6e' });
    await cms.media.playback({ id: 'video-1' });
    await cms.media.byFolder({ slug: 'team' });
    await cms.reusableBlocks.get({ id: 'block-1' });
    await cms.forms.submit({ formSlug: 'contact', data: {} });
    assert.deepEqual(seen, [
      '/api/v1/public/blog-post',
      '/api/v1/public/blog-post?featured=true',
      '/api/v1/public/blog-post/hello-world',
      '/api/v1/public/preview/blog-post/hello-world?token=a%20b',
      '/api/v1/public/media/0b9f3c1e-2f4e-4c3a-9d6e-1f2a3b4c5d6e',
      '/api/v1/public/media/video-1/playback',
      '/api/v1/public/media/folders/team',
      '/api/v1/public/reusable-blocks/block-1',
      '/api/v1/public/forms/contact/submissions',
    ]);
    assert.equal(cms.media.url({ id: 'm-1' }), 'https://api.example.com/api/v1/public/media/m-1/file');
  });

  it("never leave the endpoint they are for, whatever a visitor's slug contains", async () => {
    const { cms, seen } = setup();
    for (const slug of ['../../admin/users', '../global-variables', 'a?featured=true', 'a#b', 'a/b', 'a%2Fb']) {
      await cms.entries.get({ contentType: 'blog-post', slug });
      await cms.entries.get({ contentType: 'blog-post', slug, previewToken: 't' });
      await cms.media.byFolder({ slug });
    }
    for (const path of seen) {
      assert.match(path, /^\/api\/v1\/public\/(blog-post|preview\/blog-post|media\/folders)\/[^/?#]+(\?token=t)?$/);
    }
  });
});
