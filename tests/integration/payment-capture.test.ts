import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { holdSeats, releaseHold } from '../../packages/backend/src/booking';
import { holdInput } from '../support/fixtures';
import { providerId } from '../support/provider';
import { paymentScenario, runtimeDatabase } from '../support/scenario';

test('concurrent capture, replay, older failure and additional capture fulfill once', async () => {
  const f = await paymentScenario(),
    peer = runtimeDatabase();
  await Promise.all(
    [f.db, peer].map((db) => f.observe(f.payment, f.checkout, db)),
  );
  await f.observe({ ...f.payment, status: 'failed', captured: false });
  const audit = await f.row`SELECT b.status,
      (SELECT count(*)::int FROM seat_allocations WHERE booking_id=b.id) allocations,
      (SELECT count(*)::int FROM booking_events WHERE booking_id=b.id AND type='CONFIRMED') events,
      (SELECT state FROM provider_payments WHERE id=${f.payment.id}) payment FROM bookings b WHERE b.id=${f.booking}`;
  expect(audit).toEqual({
    status: 'CONFIRMED',
    allocations: 1,
    events: 1,
    payment: 'captured',
  });
  const extra = { ...f.payment, id: providerId('pay') };
  for (let i = 0; i < 2; i++) await f.observe(extra);
  expect(await f.count('payment_refunds', { payment_id: extra.id })).toBe(1);
  const fulfilled = { intent_id: f.intent, disposition: 'FULFILLED' };
  expect(await f.count('provider_payments', fulfilled)).toBe(1);
});

test('late capture after expiry and reallocation compensates without stealing the seat', async () => {
  const f = await paymentScenario();
  await f.run`UPDATE bookings SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${f.booking}`;
  const replacement = await holdSeats(
    f.db,
    f.stranger,
    randomUUID(),
    holdInput(f.trip),
  );
  expect(replacement.status).toBe(201);
  for (let i = 0; i < 2; i++) await f.observe(f.payment);
  expect(await f.bookingStatus()).toBe('EXPIRED');
  expect(
    await f.value`SELECT booking_id FROM seat_allocations WHERE trip_id=${f.trip}`,
  ).toBe(replacement.body.id);
  expect(await f.count('payment_refunds', { payment_id: f.payment.id })).toBe(
    1,
  );
});

test('release before capture refunds; mismatched money opens a case and cannot fulfill', async () => {
  const f = await paymentScenario();
  await f.observe({ ...f.payment, amount: 74899 });
  expect(await f.bookingStatus()).toBe('PAYMENT_PENDING');
  expect(await f.count('payment_cases', { checkout_id: f.checkout })).toBe(1);
  expect(await f.value`SELECT count(*)::int FROM payment_refunds`).toBe(0);
  await releaseHold(f.db, f.customer, randomUUID(), f.booking);
  const capture = { ...f.payment, id: providerId('pay') };
  await f.observe(capture);
  expect(await f.bookingStatus()).toBe('CANCELLED');
  expect(
    await f.value`SELECT state FROM payment_refunds WHERE payment_id=${capture.id}`,
  ).toBe('PENDING');
});
