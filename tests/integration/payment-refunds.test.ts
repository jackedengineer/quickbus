import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { releaseHold } from '../../packages/backend/src/booking';
import { claimPaymentJob } from '../../packages/backend/src/payment-jobs';
import { executeRefund } from '../../packages/backend/src/payment-refunds';
import { listOf, providerConfig } from '../support/provider';
import {
  claimed,
  loseRefundResponse,
  paymentScenario,
  stubFetch,
} from '../support/scenario';

// A capture that arrives after its hold was released, so it must be refunded.
async function owedRefund() {
  const f = await paymentScenario();
  await releaseHold(f.db, f.customer, randomUUID(), f.booking);
  await f.observe(f.payment);
  return f;
}

test('refund success with lost response recovers by fetch and never sends a second POST', async () => {
  const f = await owedRefund();
  const first = await claimed(claimPaymentJob(f.db));
  const provider = loseRefundResponse(f);
  await executeRefund(f.db, providerConfig, first);
  const refund =
    await f.row`SELECT id,state FROM payment_refunds WHERE payment_id=${f.payment.id}`;
  expect(refund.state).toBe('UNKNOWN');
  expect(provider.posts[0].key).toBe(refund.id);
  expect(provider.posts[0].body).toEqual({ amount: 74900 });
  await f.run`UPDATE payment_jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=${first.id}`;
  const retry = await claimed(claimPaymentJob(f.db));
  await executeRefund(f.db, providerConfig, retry);
  expect(provider.posts).toHaveLength(1);
  expect(
    await f.row`SELECT state,provider_id FROM payment_refunds WHERE id=${refund.id}`,
  ).toEqual({ state: 'PROCESSED', provider_id: provider.refund.id });
  expect(await f.count('seat_allocations', { booking_id: f.booking })).toBe(0);
  expect(
    await f.value`SELECT state FROM payment_cases WHERE checkout_id=${f.checkout}`,
  ).toBe('RESOLVED');
});

test('refund crash before receiving a response remains read-only when provider lookup is empty', async () => {
  const f = await owedRefund();
  await f.run`UPDATE payment_refunds SET state='PROCESSING',started_at=clock_timestamp() WHERE payment_id=${f.payment.id}`;
  const job = await claimed(claimPaymentJob(f.db));
  const fetcher = stubFetch((url) =>
    Response.json(url.endsWith('/refunds') ? listOf() : f.payment),
  );
  await executeRefund(f.db, providerConfig, job);
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [, init] of fetcher.mock.calls) expect(init.method).toBe('GET');
  expect(
    await f.value`SELECT state FROM payment_refunds WHERE payment_id=${f.payment.id}`,
  ).toBe('UNKNOWN');
});
