import { expect, test } from 'vitest';
import { paymentEvent, providerId } from '../support/provider';
import {
  deleteWebhooksAfterTest,
  failInserts,
  ownerClient,
  receiveWebhook,
  runtimeDatabase,
} from '../support/scenario';

test('webhook intake verifies exact bytes and commits one inbox/job before ACK', async () => {
  const owner = await ownerClient(),
    db = runtimeDatabase(),
    eventId = providerId('evt');
  deleteWebhooksAfterTest(owner, [eventId]);
  const raw = paymentEvent({
    id: 'pay_fixture',
    order_id: 'order_fixture',
    email: 'discarded@example.test',
  });
  const tampered = Buffer.concat([raw, Buffer.from(' ')]);
  expect((await receiveWebhook(db, eventId, tampered, raw)).status).toBe(401);
  expect(await owner.count('payment_inbox', { event_id: eventId })).toBe(0);
  const first = await receiveWebhook(db, eventId, raw);
  expect(first.status).toBe(200);
  expect(await receiveWebhook(db, eventId, raw)).toEqual(first);
  const changed = Buffer.concat([raw, Buffer.from('\n')]);
  expect((await receiveWebhook(db, eventId, changed)).status).toBe(409);
  const rows =
    await owner.rows`SELECT i.*, (SELECT count(*)::int FROM payment_jobs WHERE resource_id=i.id) jobs FROM payment_inbox i WHERE event_id=${eventId}`;
  expect(rows).toHaveLength(1);
  expect(rows[0].jobs).toBe(1);
  expect(JSON.stringify(rows[0])).not.toContain('discarded@example.test');
});

test('a failed durable inbox write cannot return a successful webhook acknowledgement', async () => {
  const owner = await ownerClient(),
    db = runtimeDatabase(),
    eventId = providerId('evt');
  deleteWebhooksAfterTest(owner, [eventId]);
  const raw = paymentEvent(
    { id: 'pay_fixture', order_id: 'order_fixture' },
    'payment.failed',
  );
  // Fixed generated identifiers and a UUID-only match scope the fault to this
  // fixture. Other events can still be accepted while this write fails.
  const repair = await failInserts(
    owner,
    'payment_inbox',
    `NEW.event_id='${eventId}'`,
  );
  await expect(receiveWebhook(db, eventId, raw)).rejects.toThrow();
  expect(await owner.count('payment_inbox', { event_id: eventId })).toBe(0);
  await repair();
  expect((await receiveWebhook(db, eventId, raw)).status).toBe(200);
  expect(await owner.count('payment_inbox', { event_id: eventId })).toBe(1);
});
