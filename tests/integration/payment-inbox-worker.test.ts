import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { processPaymentInbox } from '../../packages/backend/src/payment-inbox-worker';
import { claimPaymentJob } from '../../packages/backend/src/payment-jobs';
import { ProviderUnavailable } from '../../packages/backend/src/razorpay';
import { paymentEvent, providerConfig, providerId } from '../support/provider';
import {
  claimed,
  deleteWebhooksAfterTest,
  type PaymentScenario,
  paymentScenario,
  receiveWebhook,
  stubFetch,
} from '../support/scenario';

const foreignOrder = {
  id: 'order_foreign',
  receipt: null,
  amount: 50000,
  currency: 'INR',
  status: 'paid',
  amount_paid: 50000,
  amount_due: 0,
  attempts: 1,
};
const foreignPayment = {
  id: 'pay_foreign',
  order_id: 'order_foreign',
  amount: 50000,
  currency: 'INR',
  status: 'captured',
  captured: true,
  amount_refunded: 0,
};
// A captured payment made outside this app, as Razorpay actually returned it.
const asOwnRecords = (url: string) =>
  Response.json(url.includes('/payments/') ? foreignPayment : foreignOrder);
// Same payment, but above the amount range this app accepts.
const outOfContract = () =>
  Response.json({ ...foreignPayment, amount: 900000000 });
const rejectedId = () =>
  Response.json({ error: { code: 'BAD_REQUEST_ERROR' } }, { status: 400 });
const outage = () => new Response(null, { status: 503 });

// Receives a capture event for this order and claims its job.
async function deliver(f: PaymentScenario, orderId: string) {
  const eventId = randomUUID();
  deleteWebhooksAfterTest(f.owner, [eventId]);
  const raw = paymentEvent({ id: providerId('pay'), order_id: orderId });
  const received = await receiveWebhook(f.db, eventId, raw);
  expect(received.status).toBe(200);
  const inboxId = String(received.body.jobResourceId);
  // Claim this event's job only: other suites may leave work in a shared queue.
  return { inboxId, job: await claimed(claimPaymentJob(f.db, inboxId)) };
}

test.each([
  ['a null order receipt', asOwnRecords],
  ['a record outside the accepted contract', outOfContract],
  ['an ID the provider rejects', rejectedId],
])(
  'a foreign payment with %s is ignored without a case or retries',
  async (_, respond) => {
    const f = await paymentScenario();
    const { inboxId, job } = await deliver(f, providerId('order'));
    stubFetch(respond);
    await processPaymentInbox(f.db, providerConfig, job);
    const state =
      await f.row`SELECT i.processed_at IS NOT NULL AS processed,j.state,
        (SELECT count(*)::int FROM payment_cases WHERE case_key=${`inbox:${inboxId}`} OR case_key=${`job:${job.id}`}) AS cases
      FROM payment_inbox i JOIN payment_jobs j ON j.resource_id=i.id WHERE i.id=${inboxId}`;
    expect(state).toEqual({ processed: true, state: 'DONE', cases: 0 });
  },
);

test.each([
  ['an unusable record for our own order', outOfContract, true],
  ['a provider outage, even for an unknown order', outage, false],
])('%s still fails so it can retry', async (_, respond, own) => {
  const f = await paymentScenario();
  const { inboxId, job } = await deliver(
    f,
    own ? f.payment.order_id : providerId('order'),
  );
  stubFetch(respond);
  await expect(
    processPaymentInbox(f.db, providerConfig, job),
  ).rejects.toBeInstanceOf(ProviderUnavailable);
  expect(
    await f.value`SELECT processed_at FROM payment_inbox WHERE id=${inboxId}`,
  ).toBeNull();
});

test('different signed event identities for one capture finalize and acknowledge once each', async () => {
  const f = await paymentScenario(),
    events = [randomUUID(), randomUUID()];
  deleteWebhooksAfterTest(f.owner, events);
  const { id, order_id } = f.payment;
  for (const event of events)
    expect(
      (await receiveWebhook(f.db, event, paymentEvent({ id, order_id })))
        .status,
    ).toBe(200);
  stubFetch((url) =>
    Response.json(url.includes('/payments/') ? f.payment : f.order('paid')),
  );
  for (let n = 0; n < 2; n++)
    await processPaymentInbox(
      f.db,
      providerConfig,
      await claimed(claimPaymentJob(f.db)),
    );
  const confirmation = { booking_id: f.booking, type: 'CONFIRMED' };
  expect(await f.count('booking_events', confirmation)).toBe(1);
  expect(
    await f.value`SELECT count(*)::int FROM payment_inbox WHERE event_id=ANY(${events}::text[]) AND processed_at IS NOT NULL`,
  ).toBe(2);
});
