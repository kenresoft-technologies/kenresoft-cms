import { createDb } from '@kenresoft-cms/database';
import { listItemsWithDetail } from '@kenresoft-cms/plugin-ecommerce/src/repository/cart-items';
import { getGuestCart, mergeGuestCartIntoCustomerCart } from '@kenresoft-cms/plugin-ecommerce/src/repository/carts';
import { createOrder, updateOrderStatus } from '@kenresoft-cms/plugin-ecommerce/src/repository/orders';
import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

import { registerWebsiteUser, signUpVerifiedAndGetCookie } from './helpers/auth';

const ADMIN = 'https://example.com/api/plugins/commerce/v1';
const PUBLIC = 'https://example.com/api/plugins/commerce/public/v1';
const db = createDb(env.DB);

const ADDRESS = { recipientName: 'Jane Doe', line1: '1 Market Street', city: 'Lagos', postalCode: '100001', country: 'NG' };

const send = (method: string, url: string, cookie: string | null, body?: unknown, extra: Record<string, string> = {}) =>
  SELF.fetch(url, {
    method,
    headers: { ...(cookie ? { Cookie: cookie } : {}), 'Content-Type': 'application/json', ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const admin = () => signUpVerifiedAndGetCookie('commerce-edge@example.test', { password: 'correct horse battery staple', name: 'Admin' });

async function product(cookie: string, overrides: Record<string, unknown> = {}) {
  const body = { name: 'Widget', slug: `widget-${crypto.randomUUID()}`, basePrice: 1000, currency: 'NGN', status: 'published', ...overrides };
  const response = await send('POST', `${ADMIN}/products`, cookie, body);
  expect(response.status).toBe(201);
  return response.json<{ id: string }>();
}

async function variant(cookie: string, productId: string, stockQty: number) {
  return (await send('POST', `${ADMIN}/products/${productId}/variants`, cookie, { name: 'Small', stockQty })).json<{ id: string }>();
}

async function guestCart(productId: string, variantId: string | undefined, quantity: number) {
  const response = await send('POST', `${PUBLIC}/cart/items`, null, { productId, variantId, quantity });
  const cookie = /commerce_guest_cart=[^;,]+/.exec(response.headers.get('set-cookie') ?? '')![0];
  const cart = await response.json<{ items: { id: string }[] }>();
  return { cookie, id: cookie.split('=')[1]!, itemId: cart.items[0]!.id };
}

const checkout = (cookie: string) =>
  send('POST', `${PUBLIC}/checkout`, cookie, { email: 'g@example.test', name: 'Guest', shippingAddress: ADDRESS }, { 'Idempotency-Key': crypto.randomUUID() });

const stockOf = async (variantId: string) =>
  (await env.DB.prepare('SELECT stock_qty AS n FROM plugin_commerce_product_variants WHERE id = ?').bind(variantId).first<{ n: number }>())!.n;
const countOf = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

describe('commerce: order status changes', () => {
  it('puts the stock back once when two people cancel the same order together', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie);
    const { id: variantId } = await variant(cookie, productId, 5);
    const cart = await guestCart(productId, variantId, 2);
    const order = await (await checkout(cart.cookie)).json<{ id: string }>();
    expect(await stockOf(variantId)).toBe(3);

    const results = await Promise.all([updateOrderStatus(db, order.id, 'cancelled'), updateOrderStatus(db, order.id, 'cancelled')]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await stockOf(variantId)).toBe(5);
  });
});

describe('commerce: one cart, one order', () => {
  it('makes a single order when the same cart is checked out twice at once with different keys', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie);
    const { id: variantId } = await variant(cookie, productId, 10);
    const { id: cartId } = await guestCart(productId, variantId, 2);
    const cart = (await getGuestCart(db, cartId))!;
    const items = await listItemsWithDetail(db, cartId);
    const order = () =>
      createOrder(db, {
        cartId,
        customerId: null,
        customerEmail: 'g@example.test',
        customerName: 'Guest',
        currency: cart.currency,
        shippingAddress: ADDRESS,
        items,
        idempotencyKey: crypto.randomUUID(),
      });

    const results = await Promise.all([order(), order()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({ ok: false, error: 'cart_already_used' });
    expect(await countOf('plugin_commerce_orders')).toBe(1);
    expect(await countOf('plugin_commerce_order_items')).toBe(1);
    expect(await countOf('plugin_commerce_cart_items')).toBe(0);
    expect(await stockOf(variantId)).toBe(8);
  });

  it('refuses a cart holding a product whose currency was changed since', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie, { name: 'Lamp' });
    const cart = await guestCart(productId, undefined, 1);
    expect((await send('PATCH', `${ADMIN}/products/${productId}`, cookie, { currency: 'USD', basePrice: 5 })).status).toBe(200);

    const response = await checkout(cart.cookie);
    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toContain('Lamp');
    expect(await countOf('plugin_commerce_orders')).toBe(0);
  });
});

describe('commerce: cart lines', () => {
  it('rejects a quantity change on a sold-out variant instead of storing a quantity of 0', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie);
    const { id: variantId } = await variant(cookie, productId, 5);
    const cart = await guestCart(productId, variantId, 2);
    await send('PATCH', `${ADMIN}/products/${productId}/variants/${variantId}`, cookie, { stockQty: 0 });

    const response = await send('PATCH', `${PUBLIC}/cart/items/${cart.itemId}`, cart.cookie, { quantity: 3 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'This variant is out of stock' });
    const line = await env.DB.prepare('SELECT quantity FROM plugin_commerce_cart_items').first<{ quantity: number }>();
    expect(line?.quantity).toBe(2);
  });

  it('never orders a line that was stored with a quantity of 0', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie);
    const cart = await guestCart(productId, undefined, 1);
    await env.DB.exec('UPDATE plugin_commerce_cart_items SET quantity = 0');
    expect((await checkout(cart.cookie)).status).toBe(400);
    expect(await countOf('plugin_commerce_orders')).toBe(0);
  });

  it('merges a guest cart once when several requests arrive together after signing in', async () => {
    const cookie = await admin();
    const { id: productId } = await product(cookie, { currency: 'USD' });
    const { cookie: customer } = await registerWebsiteUser('merge@example.test');
    const customerId = (await env.DB.prepare("SELECT id FROM user WHERE email = 'merge@example.test'").first<{ id: string }>())!.id;
    await env.DB.prepare("INSERT INTO plugin_commerce_carts (id, currency, created_at, updated_at) VALUES ('guest-usd', 'USD', 0, 0)").run();
    await env.DB
      .prepare("INSERT INTO plugin_commerce_cart_items (id, cart_id, product_id, quantity, created_at, updated_at) VALUES ('line', 'guest-usd', ?, 2, 0, 0)")
      .bind(productId)
      .run();

    await Promise.all([1, 2, 3, 4, 5].map(() => mergeGuestCartIntoCustomerCart(db, 'guest-usd', customerId)));

    const cart = await (await send('GET', `${PUBLIC}/cart`, customer)).json<{ currency: string; items: { quantity: number }[] }>();
    expect(cart.items.map((item) => item.quantity)).toEqual([2]);
    // The cart made for the merge is in the currency its items are priced in.
    expect(cart.currency).toBe('USD');
    expect(await countOf('plugin_commerce_carts')).toBe(1);

    // The same again for a line that is already in the customer's cart, which is summed instead.
    await env.DB.prepare("INSERT INTO plugin_commerce_carts (id, currency, created_at, updated_at) VALUES ('guest-2', 'USD', 0, 0)").run();
    await env.DB
      .prepare("INSERT INTO plugin_commerce_cart_items (id, cart_id, product_id, quantity, created_at, updated_at) VALUES ('line-2', 'guest-2', ?, 3, 0, 0)")
      .bind(productId)
      .run();
    await Promise.all([1, 2, 3, 4, 5].map(() => mergeGuestCartIntoCustomerCart(db, 'guest-2', customerId)));
    const { results } = await env.DB.prepare('SELECT quantity FROM plugin_commerce_cart_items').all<{ quantity: number }>();
    expect(results).toEqual([{ quantity: 5 }]);
  });
});

describe('commerce: categories and slugs', () => {
  it('keeps the category tree free of loops and unknown parents', async () => {
    const cookie = await admin();
    const create = async (name: string, parentId: string | null) =>
      (await send('POST', `${ADMIN}/categories`, cookie, { name, slug: name, parentId })).json<{ id: string }>();
    const top = await create('top', null);
    const middle = await create('middle', top.id);
    const bottom = await create('bottom', middle.id);

    for (const parentId of [top.id, middle.id, bottom.id]) {
      const response = await send('PATCH', `${ADMIN}/categories/${top.id}`, cookie, { parentId });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'A category cannot be placed inside itself' });
    }
    const missing = { error: 'No parent category with that id' };
    expect(await (await send('PATCH', `${ADMIN}/categories/${top.id}`, cookie, { parentId: 'nope' })).json()).toEqual(missing);
    expect(await (await send('POST', `${ADMIN}/categories`, cookie, { name: 'x', slug: 'x', parentId: 'nope' })).json()).toEqual(missing);

    // Ordinary moves still work, including back to the top level.
    expect((await send('PATCH', `${ADMIN}/categories/${bottom.id}`, cookie, { parentId: top.id })).status).toBe(200);
    expect((await send('PATCH', `${ADMIN}/categories/${bottom.id}`, cookie, { parentId: null })).status).toBe(200);
  });

  it('refuses a rename onto a used slug, but keeps rows that already share one editable', async () => {
    const cookie = await admin();
    const first = await product(cookie, { slug: 'mug' });
    const second = await product(cookie, { slug: 'cup' });
    expect((await send('PATCH', `${ADMIN}/products/${second.id}`, cookie, { slug: 'mug' })).status).toBe(409);
    expect((await send('PATCH', `${ADMIN}/products/${first.id}`, cookie, { slug: 'mug', name: 'Mug' })).status).toBe(200);

    await env.DB.prepare("UPDATE plugin_commerce_products SET slug = 'mug' WHERE id = ?").bind(second.id).run();
    expect((await send('PATCH', `${ADMIN}/products/${second.id}`, cookie, { slug: 'mug', name: 'Cup' })).status).toBe(200);
  });
});
