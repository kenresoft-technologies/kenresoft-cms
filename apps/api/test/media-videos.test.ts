import { SELF, env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';

import { signPlaybackToken } from '../src/lib/playback-token';
import { signPreviewToken } from '../src/lib/preview-token';
import { signUpVerifiedAndGetCookie } from './helpers/auth';
import { mp4Bytes } from './helpers/mp4';

const API = 'https://example.com/api/v1';
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 2,
]);

interface UploadedVideo {
  id: string;
  key: string;
  contentType: string;
  width: number;
  height: number;
  duration: number;
  size: number;
  hasPoster: boolean;
  filename: string;
}

const signUp = (email: string) =>
  signUpVerifiedAndGetCookie(email, { password: 'correct horse battery staple', name: 'Test User' });

const upload = (cookie: string, bytes: Uint8Array, query = 'filename=story.mp4') =>
  SELF.fetch(`${API}/admin/media/videos?${query}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'video/mp4' },
    body: bytes,
  });

const setPoster = (cookie: string, id: string, bytes: Uint8Array) =>
  SELF.fetch(`${API}/admin/media/${id}/poster`, { method: 'PUT', headers: { Cookie: cookie }, body: bytes });

const status = async (url: string, init?: RequestInit) => {
  const response = await SELF.fetch(url, init);
  await response.arrayBuffer();
  return response.status;
};

const storedKeys = async () => (await env.MEDIA_BUCKET.list()).objects.map((object) => object.key);

describe('videos in the media library (real D1 + R2)', () => {
  beforeEach(async () => {
    for (const table of ['media', 'session', 'account', 'user']) await env.DB.exec(`DELETE FROM ${table}`);
  });

  it('uploads a video and only ever plays it through a short-lived link', async () => {
    const cookie = await signUp('video-1@example.test');
    const bytes = mp4Bytes({ width: 1280, height: 720, sideways: true });
    const created = await upload(cookie, bytes, 'filename=story.mov&altText=Ada%20talks%20about%20Leeds');
    expect(created.status).toBe(201);
    const video = await created.json<UploadedVideo>();
    expect(video).toMatchObject({
      filename: 'story.mov',
      contentType: 'video/mp4',
      // Recorded sideways, so it is shown upright.
      width: 720,
      height: 1280,
      duration: 42.5,
      size: bytes.length,
      hasPoster: false,
    });

    const metadata = await (await SELF.fetch(`${API}/public/media/${video.id}`)).json();
    expect(metadata).toEqual({
      altText: 'Ada talks about Leeds',
      contentType: 'video/mp4',
      width: 720,
      height: 1280,
      duration: 42.5,
      hasPoster: false,
    });
    expect(await status(`${API}/public/media/${video.id}/file`)).toBe(403);

    const playback = await SELF.fetch(`${API}/public/media/${video.id}/playback`);
    expect(playback.headers.get('cache-control')).toBe('no-store');
    const { url, expiresAt } = await playback.json<{ url: string; expiresAt: string }>();
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 60 * 60 * 1000);

    const whole = await SELF.fetch(url, { headers: { 'Sec-Fetch-Dest': 'video' } });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('cache-control')).toBe('private, no-store');
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);

    // An iPhone asks for the first two bytes before anything else, and gives up without a 206.
    const probe = await SELF.fetch(url, { headers: { Range: 'bytes=0-1' } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get('content-range')).toBe(`bytes 0-1/${bytes.length}`);
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(bytes.slice(0, 2));

    const middle = await SELF.fetch(url, { headers: { Range: 'bytes=500-' } });
    expect(middle.status).toBe(206);
    expect(new Uint8Array(await middle.arrayBuffer())).toEqual(bytes.slice(500));

    const past = await SELF.fetch(url, { headers: { Range: `bytes=${bytes.length}-` } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe(`bytes */${bytes.length}`);
    await past.arrayBuffer();

    // Opened in a tab, downloaded or read by a script, framed.
    for (const destination of ['document', 'empty', 'iframe']) {
      expect(await status(url, { headers: { 'Sec-Fetch-Dest': destination } })).toBe(403);
    }
    // No link, a made-up one, an expired one, another video's, and a token made for something else.
    const secret = env.BETTER_AUTH_SECRET;
    const expired = (await signPlaybackToken(secret, video.id, -1)).token;
    const other = (await signPlaybackToken(secret, 'another-id')).token;
    const preview = (await signPreviewToken(secret, video.id)).token;
    for (const query of ['', '?token=abc.def', `?token=${expired}`, `?token=${other}`, `?token=${preview}`]) {
      expect(await status(`${API}/public/media/${video.id}/stream${query}`)).toBe(403);
    }

    // Hidden or deleted, a link already handed out stops working too.
    await status(`${API}/admin/media/${video.id}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    });
    expect(await status(url)).toBe(404);
    expect(await status(`${API}/public/media/${video.id}/playback`)).toBe(404);
    const shown = await SELF.fetch(`${API}/admin/media/${video.id}`, {
      method: 'PATCH',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(shown.status).toBe(200);
    await shown.arrayBuffer();
    expect(await status(url)).toBe(200);
  });

  it('keeps nothing in storage from a file it refuses', async () => {
    const cookie = await signUp('video-2@example.test');
    const before = await storedKeys();
    const refused: [Uint8Array, RegExp][] = [
      [new TextEncoder().encode('just some text, not a video'), /MP4 or MOV/],
      [PNG, /MP4 or MOV/],
      [mp4Bytes({ video: 'hvc1' }), /HEVC/],
      [mp4Bytes({ video: 'av01' }), /H\.264/],
      [mp4Bytes({ audio: 'sowt' }), /sound/],
      [mp4Bytes().slice(0, 1040), /incomplete or damaged/],
    ];
    for (const [bytes, message] of refused) {
      const response = await upload(cookie, bytes);
      expect(response.status).toBe(400);
      expect((await response.json<{ error: string }>()).error).toMatch(message);
    }
    expect(await status(`${API}/admin/media/videos`, { method: 'POST', headers: { Cookie: cookie }, body: mp4Bytes() })).toBe(400);
    const badFolder = await upload(cookie, mp4Bytes(), 'filename=a.mp4&folderId=nope');
    expect(badFolder.status).toBe(400);
    await badFolder.arrayBuffer();

    expect(await storedKeys()).toEqual(before);
    expect(await (await SELF.fetch(`${API}/admin/media`, { headers: { Cookie: cookie } })).json()).toEqual([]);

    const silent = await upload(cookie, mp4Bytes({ audio: null }));
    expect(silent.status).toBe(201);
    await silent.arrayBuffer();
  });

  it('gives a video a still picture, replaces it, and removes both files with the video', async () => {
    const cookie = await signUp('video-3@example.test');
    const before = await storedKeys();
    const video = await (await upload(cookie, mp4Bytes())).json<UploadedVideo>();
    expect(await status(`${API}/public/media/${video.id}/poster`)).toBe(404);

    const notAnImage = await setPoster(cookie, video.id, mp4Bytes());
    expect(notAnImage.status).toBe(400);
    await notAnImage.arrayBuffer();

    const set = await setPoster(cookie, video.id, PNG);
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ id: video.id, hasPoster: true });
    const poster = await SELF.fetch(`${API}/public/media/${video.id}/poster`);
    expect(poster.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await poster.arrayBuffer())).toEqual(PNG);

    const replaced = await setPoster(cookie, video.id, PNG);
    await replaced.arrayBuffer();
    // The video and its current picture; the first picture is gone.
    expect(await storedKeys()).toHaveLength(before.length + 2);

    expect(await status(`${API}/admin/media/${video.id}`, { method: 'DELETE', headers: { Cookie: cookie } })).toBe(204);
    expect(await storedKeys()).toEqual(before);
  });

  it('plays in the admin for signed-in staff, and only an editor or above can upload', async () => {
    const admin = await signUp('video-4@example.test');
    const editor = await signUp('video-5@example.test');
    const bytes = mp4Bytes();
    const created = await upload(editor, bytes);
    expect(created.status).toBe(201);
    const video = await created.json<UploadedVideo>();

    const part = await SELF.fetch(`${API}/admin/media/${video.id}/file`, {
      headers: { Cookie: admin, Range: 'bytes=10-19' },
    });
    expect(part.status).toBe(206);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.slice(10, 20));
    expect(await status(`${API}/admin/media/${video.id}/file`)).toBe(401);

    await env.DB.prepare("UPDATE user SET role = 'author' WHERE email = 'video-5@example.test'").run();
    expect((await upload(editor, bytes)).status).toBe(403);
    expect((await setPoster(editor, video.id, PNG)).status).toBe(403);
    expect((await SELF.fetch(`${API}/admin/media/videos?filename=a.mp4`, { method: 'POST', body: bytes })).status).toBe(401);
  });
});
