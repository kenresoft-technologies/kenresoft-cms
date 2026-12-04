import { env } from 'cloudflare:test';
import { createDb } from '@kenresoft-cms/database';
import { beforeEach, describe, expect, it } from 'vitest';

import { retryFailedWebhookDeliveries } from '../src/lib/webhooks';
import { createWebhook, listWebhookDeliveries, recordWebhookDelivery } from '../src/repositories/webhooks';

// One cron tick, waiting for everything it handed to waitUntil.
async function tick(): Promise<void> {
  const pending: Promise<unknown>[] = [];
  await retryFailedWebhookDeliveries(createDb(env.DB), { waitUntil: (p) => void pending.push(p) });
  await Promise.all(pending);
}

async function failedWebhook(failures: number) {
  const db = createDb(env.DB);
  const webhook = await createWebhook(db, {
    url: 'http://webhook-test-target.invalid/hook', // .invalid is IANA-reserved to never resolve
    events: ['entry.created'],
    contentTypeId: null,
    enabled: true,
    allowPrivateDestinations: false,
    secret: 'test-secret',
  });
  for (let i = 0; i < failures; i += 1) {
    await recordWebhookDelivery(db, {
      webhookId: webhook.id,
      event: 'entry.created',
      payload: { n: i },
      responseStatus: null,
      success: false,
      attempt: 1,
    });
  }
  return webhook;
}

describe('webhook retries (real D1)', () => {
  beforeEach(async () => {
    await env.DB.exec('DELETE FROM webhook_deliveries');
    await env.DB.exec('DELETE FROM webhooks');
  });

  it('attempts one failed event at most five times, one retry per run', async () => {
    const webhook = await failedWebhook(1);
    for (let run = 0; run < 8; run += 1) await tick();

    const deliveries = await listWebhookDeliveries(createDb(env.DB), webhook.id);
    expect(deliveries.map((d) => d.attempt).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('does not retry the same attempt twice when two runs overlap', async () => {
    const webhook = await failedWebhook(1);
    await Promise.all([tick(), tick()]);

    expect(await listWebhookDeliveries(createDb(env.DB), webhook.id)).toHaveLength(2);
  });

  it('retries no more than 20 deliveries in one run', async () => {
    const webhook = await failedWebhook(25);
    await tick();

    expect(await listWebhookDeliveries(createDb(env.DB), webhook.id, 100)).toHaveLength(45);
  });

  it('prunes log rows older than 30 days', async () => {
    const webhook = await failedWebhook(1);
    await env.DB.exec(`UPDATE webhook_deliveries SET created_at = unixepoch() - ${31 * 24 * 60 * 60}`);
    await tick();

    expect(await listWebhookDeliveries(createDb(env.DB), webhook.id)).toHaveLength(0);
  });
});
