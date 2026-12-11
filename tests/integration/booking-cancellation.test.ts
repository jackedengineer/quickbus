import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { expect, test } from 'vitest';
import {
  cancelCustomerBooking,
  cancellationPreview,
} from '../../packages/backend/src/cancellation';
import { paymentScenario, runtimeDatabase } from '../support/scenario';

async function confirmed() {
  const f = await paymentScenario();
  await f.observe(f.payment);
  return f;
}
test('owned preview, stale-version rejection and concurrent cancellation create one refund intent', async () => {
  const f = await confirmed(),
    peer = runtimeDatabase();
  const cancel = (
    version: number,
    { user = f.customer, key = randomUUID(), db = f.db } = {},
  ) => cancelCustomerBooking(db, user, f.booking, key, version);
  expect(await cancellationPreview(f.db, f.customer, f.booking)).toMatchObject({
    eligible: true,
    version: 1,
    policyVersion: 1,
    refundableMinor: 74900,
  });
  expect(await cancellationPreview(f.db, f.stranger, f.booking)).toBeNull();
  expect((await cancel(1, { user: f.stranger })).status).toBe(404);
  expect((await cancel(2)).status).toBe(412);
  const key = randomUUID();
  const results = await Promise.all([
    cancel(1, { key }),
    cancel(1, { key, db: peer }),
  ]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(results[1].body).toEqual(results[0].body);
  expect((await cancel(1, { db: peer })).status).toBe(200);
  const audit = await f.row`SELECT b.status,
     (SELECT count(*)::int FROM seat_allocations WHERE booking_id=b.id) allocations,
     (SELECT count(*)::int FROM booking_cancellations WHERE booking_id=b.id) cancellations,
     (SELECT count(*)::int FROM booking_events WHERE booking_id=b.id AND type='CANCELLED') events,
     (SELECT count(*)::int FROM payment_refunds WHERE payment_id=${f.payment.id}) refunds,
     (SELECT count(*)::int FROM booking_notifications WHERE booking_id=b.id AND kind='CANCELLED') notifications
     FROM bookings b WHERE b.id=${f.booking}`;
  expect(audit).toEqual({
    status: 'CANCELLED',
    allocations: 0,
    cancellations: 1,
    events: 1,
    refunds: 1,
    notifications: 1,
  });
  expect(
    await f.value`SELECT disposition FROM provider_payments WHERE id=${f.payment.id}`,
  ).toBe('REFUND');
  expect((await cancel(2, { key })).status).toBe(422);
});

test('cancellation checks the cutoff after a waited trip lock, not preview or transaction start', async () => {
  const f = await confirmed();
  await f.owner.query('BEGIN');
  await f.run`SELECT id FROM trips WHERE id=${f.trip} FOR UPDATE`;
  await f.run`UPDATE trips SET departure_at=clock_timestamp()+interval '2 hours 0.8 seconds',sales_close_at=clock_timestamp()+interval '1 hour' WHERE id=${f.trip}`;
  const request = cancelCustomerBooking(
    f.db,
    f.customer,
    f.booking,
    randomUUID(),
    1,
  );
  await setTimeout(1000);
  await f.owner.query('COMMIT');
  expect((await request).body.code).toBe('CANCELLATION_CLOSED');
  expect(await f.bookingStatus()).toBe('CONFIRMED');
  expect(
    await f.count('booking_cancellations', { booking_id: f.booking }),
  ).toBe(0);
});
