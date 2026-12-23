import { SELF } from 'cloudflare:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { handleAppError } from '../src/lib/error-handler';
import { signUpVerifiedAndGetCookie } from './helpers/auth';

function appThrowing(error: unknown) {
  const sub = new Hono();
  sub.all('*', () => {
    throw error;
  });
  const app = new Hono();
  app.route('/', sub);
  app.onError(handleAppError);
  return app;
}

const drizzleError = (cause: string) => new Error('Failed query: insert into "secret_table"', { cause: new Error(cause) });

describe('handleAppError', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['D1_ERROR: UNIQUE constraint failed: content_types.slug: SQLITE_CONSTRAINT', 'That slug is already in use'],
    ['UNIQUE constraint failed: field_definitions.content_type_id, field_definitions.name', 'That name is already in use'],
    ['UNIQUE constraint failed: content_types.route_pattern: SQLITE_CONSTRAINT', 'That route pattern is already in use'],
    ['UNIQUE constraint failed: plugin_commerce_carts.customer_id', 'This already exists'],
  ])('answers "%s" with a 409', async (cause, message) => {
    const response = await appThrowing(drizzleError(cause)).request('/');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: message });
  });

  it('answers a missing reference with 400, or 409 when deleting', async () => {
    const app = appThrowing(drizzleError('D1_ERROR: FOREIGN KEY constraint failed: SQLITE_CONSTRAINT'));
    expect((await app.request('/', { method: 'POST' })).status).toBe(400);
    expect((await app.request('/', { method: 'DELETE' })).status).toBe(409);
  });

  it('keeps the status of a deliberate HTTP error, and its own response when it has one', async () => {
    const plain = await appThrowing(new HTTPException(413, { message: 'Too big' })).request('/');
    expect(plain.status).toBe(413);
    expect(await plain.json()).toEqual({ error: 'Too big' });

    const custom = await appThrowing(new HTTPException(401, { res: new Response('custom', { status: 401 }) })).request('/');
    expect(await custom.text()).toBe('custom');
  });

  it('logs anything else and says nothing about it to the caller', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await appThrowing(drizzleError('disk I/O error at secret')).request('/');
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/secret|Failed query/);
    expect(log).toHaveBeenCalledOnce();
  });

  it('is wired into the app: malformed JSON is a JSON 400 with CORS headers', async () => {
    const cookie = await signUpVerifiedAndGetCookie('errors@example.test');
    const response = await SELF.fetch('https://example.com/api/v1/admin/content-types', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
      body: '{not json',
    });
    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toMatch(/JSON/);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  });
});
