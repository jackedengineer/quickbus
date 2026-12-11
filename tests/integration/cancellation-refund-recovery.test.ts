import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { cancelCustomerBooking } from '../../packages/backend/src/cancellation';
import { claimPaymentJob } from '../../packages/backend/src/payment-jobs';
import { executeRefund } from '../../packages/backend/src/payment-refunds';
import { providerConfig, providerId } from '../support/provider';
import {
  claimed,
  failInserts,
  loseRefundResponse,
  paymentScenario,
} from '../support/scenario';

test('paid cancellation with a lost refund response recovers read-only and never revives its seats', async () => {
  const f = await paymentScenario();
  await f.observe(f.payment);
  await cancelCustomerBooking(f.db, f.customer, f.booking, randomUUID(), 1);
  const refundId =
    await f.value`SELECT id FROM payment_refunds WHERE payment_id=${f.payment.id}`;
  const job = await claimed(claimPaymentJob(f.db, refundId));
  const provider = loseRefundResponse(f);
  await executeRefund(f.db, providerConfig, job);
  expect(provider.posts[0].key).toBe(refundId);
  expect(
    await f.value`SELECT state FROM payment_refunds WHERE id=${refundId}`,
  ).toBe('UNKNOWN');
  await f.run`UPDATE payment_jobs SET available_at=clock_timestamp() WHERE id=${job.id}`;
  const retry = await claimed(claimPaymentJob(f.db, refundId));
  await executeRefund(f.db, providerConfig, retry);
  await f.observe({
    ...f.payment,
    status: 'refunded',
    amount_refunded: 74900,
  });
  expect(provider.posts).toHaveLength(1);
  expect(
    await f.row`SELECT state,provider_id FROM payment_refunds WHERE id=${refundId}`,
  ).toEqual({ state: 'PROCESSED', provider_id: provider.refund.id });
  expect(await f.bookingStatus()).toBe('CANCELLED');
  expect(await f.count('seat_allocations', { booking_id: f.booking })).toBe(0);
});

test('cancellation fault after refund intent rolls back money, seats and command replay together', async () => {
  const f = await paymentScenario(),
    key = randomUUID();
  await f.observe(f.payment);
  const repair = await failInserts(
    f.owner,
    'booking_cancellations',
    `NEW.booking_id='${f.booking}'::uuid`,
    '23514',
  );
  await expect(
    cancelCustomerBooking(f.db, f.customer, f.booking, key, 1),
  ).rejects.toThrow();
  const audit =
    await f.row`SELECT b.status,p.disposition,(SELECT count(*)::int FROM seat_allocations WHERE booking_id=b.id) allocations,
    (SELECT count(*)::int FROM payment_refunds WHERE payment_id=p.id) refunds,(SELECT count(*)::int FROM idempotency_keys WHERE key=${key}) commands
    FROM bookings b JOIN payment_intents i ON i.booking_id=b.id JOIN provider_payments p ON p.intent_id=i.id WHERE b.id=${f.booking}`;
  expect(audit).toEqual({
    status: 'CONFIRMED',
    disposition: 'FULFILLED',
    allocations: 1,
    refunds: 0,
    commands: 0,
  });
  await repair();
  expect(
    (await cancelCustomerBooking(f.db, f.customer, f.booking, key, 1)).status,
  ).toBe(200);
});

test('a second captured attempt refunds separately before and after whole-booking cancellation', async () => {
  const f = await paymentScenario(),
    second = randomUUID();
  const extra = {
    ...f.payment,
    id: providerId('pay'),
    order_id: providerId('order'),
  };
  await f.run`UPDATE checkout_attempts SET state='FAILED' WHERE id=${f.checkout}`;
  await f.run`INSERT INTO checkout_attempts(id,intent_id,number,state,order_id) VALUES(${second},${f.intent},2,'READY',${extra.order_id})`;
  await f.observe(f.payment);
  await f.observe(extra, second);
  expect(await f.bookingStatus()).toBe('CONFIRMED');
  await cancelCustomerBooking(f.db, f.customer, f.booking, randomUUID(), 1);
  await f.observe(extra, second);
  const audit =
    await f.row`SELECT count(*)::int refunds,sum(r.amount)::int total FROM payment_refunds r JOIN provider_payments p ON p.id=r.payment_id WHERE p.intent_id=${f.intent}`;
  expect(audit).toEqual({ refunds: 2, total: 149800 });
  const confirmation = { booking_id: f.booking, type: 'CONFIRMED' };
  expect(await f.count('booking_events', confirmation)).toBe(1);
  expect(await f.count('seat_allocations', { booking_id: f.booking })).toBe(0);
});
