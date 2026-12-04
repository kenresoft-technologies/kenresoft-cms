import type { WebhookEvent } from '@kenresoft-cms/contracts';
import type { Database, Webhook } from '@kenresoft-cms/database';

import {
  claimDeliveryForRetry,
  deleteWebhookDeliveriesBefore,
  listDeliveriesToRetry,
  listEnabledWebhooksForContentType,
  recordWebhookDelivery,
} from '../repositories/webhooks';
import { checkWebhookUrl } from './ssrf-guard';

// Only the one method this module actually uses, rather than the full Cloudflare
// `ExecutionContext` type — two different `@cloudflare/workers-types` versions coexist in this
// monorepo's dependency tree (confirmed via `pnpm install`'s own peer-dependency warnings), and
// Hono's `c.executionCtx` resolves to a structurally different one (`tracing`/`abort` fields)
// than the plain global `ExecutionContext` used in index.ts's `scheduled` handler. Both actual
// values satisfy this minimal shape regardless of which package version typed them.
type WaitUntilContext = Pick<ExecutionContext, 'waitUntil'>;

// Never client-supplied (routes/admin/webhooks.ts) — a webhook secret's entire purpose is
// proving a delivery actually came from this deployment, so it has to be something a caller
// can't pick or guess. Web Crypto's getRandomValues, not Math.random, for the same reason
// BETTER_AUTH_SECRET is generated this way in scripts/setup.mjs.
export function generateWebhookSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function signPayload(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const MAX_DELIVERY_ATTEMPTS = 5;
const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const RETRY_BATCH_SIZE = 20;
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Bounds how much of a subscriber's response we ever read into memory — this codebase only ever
// needs the status code, but `fetch`'s own default body handling would otherwise happily buffer
// an arbitrarily large response from an endpoint an admin doesn't control.
const MAX_RESPONSE_BYTES = 1024;

// Fetches with `redirect: 'manual'` and re-validates every hop's Location against the same
// SSRF guard before following it — the same URL an admin configured (and this deployment
// approved at creation time) could otherwise redirect to a blocked destination at delivery
// time, and Cloudflare's own `fetch` would otherwise follow that transparently.
async function fetchWithGuardedRedirects(
  url: string,
  init: RequestInit,
  allowPrivateDestinations: boolean,
): Promise<Response> {
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = checkWebhookUrl(currentUrl, allowPrivateDestinations);
    if (!check.ok) {
      throw new Error(`Blocked webhook destination: ${check.error}`);
    }
    const response = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('Location');
      if (!location) return response;
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    return response;
  }
  throw new Error('Too many redirects');
}

// Attempts a single delivery and records the outcome as a new webhook_deliveries row — never
// throws, since a subscriber's endpoint being down/slow/broken must never affect the entry
// write that triggered this. Called via ctx.waitUntil() from the route handler, so its own
// duration doesn't hold up the response the editor is waiting on.
async function attemptDelivery(
  db: Database,
  webhook: Pick<Webhook, 'id' | 'url' | 'secret' | 'allowPrivateDestinations'>,
  event: WebhookEvent,
  payload: Record<string, unknown>,
  attempt: number,
): Promise<void> {
  const body = JSON.stringify({ event, data: payload, timestamp: new Date().toISOString() });
  let responseStatus: number | null = null;
  let success = false;

  try {
    // Re-checked immediately before dispatch, not just at creation time — defense in depth
    // against a webhook created before a hostname was blocklisted, or one whose target changed
    // meaning since it was configured.
    const urlCheck = checkWebhookUrl(webhook.url, webhook.allowPrivateDestinations);
    if (!urlCheck.ok) {
      throw new Error(`Blocked webhook destination: ${urlCheck.error}`);
    }

    const signature = await signPayload(webhook.secret, body);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS);
    try {
      const response = await fetchWithGuardedRedirects(
        webhook.url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Kenresoft-Event': event,
            'X-Kenresoft-Signature': signature,
          },
          body,
          signal: controller.signal,
        },
        webhook.allowPrivateDestinations,
      );
      responseStatus = response.status;
      success = response.ok;
      // Bounded read-and-discard so a subscriber can't hold this Worker invocation open by
      // streaming an unbounded response body — we never use the body, only the status.
      if (response.body) {
        const reader = response.body.getReader();
        let readBytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          readBytes += value.byteLength;
          if (readBytes >= MAX_RESPONSE_BYTES) {
            await reader.cancel();
            break;
          }
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    // Network error, DNS failure, timeout, blocked destination, etc. — responseStatus stays
    // null, distinct from a real non-2xx response the endpoint actually returned.
  }

  try {
    await recordWebhookDelivery(db, { webhookId: webhook.id, event, payload, responseStatus, success, attempt });
  } catch (error) {
    // Recording the attempt must never throw out of here either. Confirmed live against a real
    // deployment: a webhook pointed at a URL that doesn't handle POST the way a normal receiver
    // would (here, the admin Worker's own static-assets-served /settings page) triggered
    // "A stalled HTTP response was canceled to prevent deadlock" and this insert then failed —
    // and because nothing caught it, the one write that would ever advance `attempt` kept
    // failing, so listDeliveriesToRetry found the exact same row again on every subsequent
    // 5-minute cron tick, forever, rather than the bounded MAX_DELIVERY_ATTEMPTS retries this
    // is supposed to be. Logged (visible via `wrangler tail`) rather than silently swallowed,
    // so a genuinely persistent D1 problem is still discoverable.
    console.error('Failed to record webhook delivery attempt:', error);
  }
}

// Called from routes/admin/entries.ts after a create/update/delete/status-change commits —
// looks up every enabled webhook that matches this content type (or has no content-type scope
// at all) and subscribes to this event, then fires each independently. One webhook's failure
// never affects another's delivery.
export function dispatchWebhookEvent(
  db: Database,
  ctx: WaitUntilContext,
  event: WebhookEvent,
  contentTypeId: string,
  payload: Record<string, unknown>,
): void {
  ctx.waitUntil(
    (async () => {
      const matching = await listEnabledWebhooksForContentType(db, contentTypeId);
      const subscribed = matching.filter((webhook) => webhook.events.includes(event));
      await Promise.all(subscribed.map((webhook) => attemptDelivery(db, webhook, event, payload, 1)));
    })(),
  );
}

// Called from the existing 5-minute Cron Trigger (index.ts) alongside scheduled publishing —
// re-delivers any failed attempt under MAX_DELIVERY_ATTEMPTS, reusing the original payload
// so a retry never needs to re-derive anything from the entry that triggered it (which may
// since have changed or been deleted). Each failed row is claimed before it is retried, so one
// event is attempted at most MAX_DELIVERY_ATTEMPTS times. Also prunes the old delivery log.
export async function retryFailedWebhookDeliveries(db: Database, ctx: WaitUntilContext): Promise<void> {
  await deleteWebhookDeliveriesBefore(db, new Date(Date.now() - DELIVERY_RETENTION_MS));
  const toRetry = await listDeliveriesToRetry(db, MAX_DELIVERY_ATTEMPTS, RETRY_BATCH_SIZE);
  ctx.waitUntil(
    Promise.all(
      toRetry.map(async ({ delivery, webhook }) => {
        if (!(await claimDeliveryForRetry(db, delivery.id))) return;
        await attemptDelivery(db, webhook, delivery.event, delivery.payload, delivery.attempt + 1);
      }),
    ),
  );
}
