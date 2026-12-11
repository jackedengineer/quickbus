import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { holdSeats, listSeats } from '../../packages/backend/src/booking';
import { tripDetails } from '../../packages/backend/src/catalog';
import {
  claimPaymentJob,
  StalePaymentLease,
} from '../../packages/backend/src/payment-jobs';
import { paymentStatus } from '../../packages/backend/src/payment-status';
import { runPaymentJobs } from '../../packages/backend/src/payment-worker';
import { saveReservationDetails } from '../../packages/backend/src/reservation-details';
import {
  drainTripCancellation,
  requestTripCancellation,
  tripCancellationStatus,
} from '../../packages/backend/src/trip-cancellation';
import { createCustomers, holdInput } from '../support/fixtures';
import { claimed, paymentScenario } from '../support/scenario';

const actor = 'fixture-operator';
test('trip cancellation stops sales immediately, drains bounded batches, replays once and refunds a captured booking', async () => {
  const f = await paymentScenario();
  const cancelTrip = (max: number) =>
    requestTripCancellation(f.db, f.trip, actor, 'OPERATOR_CANCELLED', max);
  const progress = () => tripCancellationStatus(f.db, f.trip);
  const hold = async (userId: string, seat: string) =>
    (await holdSeats(f.db, userId, randomUUID(), holdInput(f.trip, [seat])))
      .status;
  await f.observe(f.payment);
  await f.run`INSERT INTO trip_seats(trip_id,seat_label,position,fare_minor) SELECT ${f.trip},'extra-'||n,n+1,74900 FROM generate_series(1,4) n`;
  f.users.push(...(await createCustomers(f.owner, 3)));
  for (let n = 1; n <= 4; n++)
    expect(await hold(f.users[n].id, `extra-${n}`)).toBe(201);
  await expect(cancelTrip(4)).rejects.toThrow('reviewed maximum');
  expect((await progress())?.sales_state).toBe('OPEN');
  await cancelTrip(5);
  expect((await cancelTrip(5)).alreadyRequested).toBe(true);
  const unpaid =
    await f.value`SELECT id FROM bookings WHERE trip_id=${f.trip} AND user_id=${f.stranger}`;
  const edit = await saveReservationDetails(
    f.db,
    f.stranger,
    unpaid,
    randomUUID(),
    1,
    {
      pickupStopId: randomUUID(),
      dropStopId: randomUUID(),
      passengers: [{ seatLabel: 'extra-1', name: 'Stopped trip fixture' }],
      contactPhone: null,
    },
  );
  expect(edit.body.code).toBe('RESERVATION_ENDED');
  expect(await tripDetails(f.db, f.trip)).toBeNull();
  expect(await listSeats(f.db, f.trip)).toEqual([]);
  expect(await paymentStatus(f.db, {}, f.customer, f.booking)).toMatchObject({
    tripCancelled: true,
    canStart: false,
  });
  expect(await hold(f.customer, 'extra-1')).toBe(409);
  const job = await claimed(claimPaymentJob(f.db, f.trip));
  expect(job.kind).toBe('TRIP_CANCEL');
  expect(await drainTripCancellation(f.db, job)).toBe(3);
  expect(await progress()).toMatchObject({
    processed_bookings: 3,
    remaining_bookings: 2,
    completed_at: null,
  });
  // Simulate another invocation after the short batch delay.
  await f.run`UPDATE payment_jobs SET available_at=clock_timestamp() WHERE kind='TRIP_CANCEL' AND resource_id=${f.trip}`;
  // No provider credentials: unpaid drain must still progress; no money POST.
  expect(await runPaymentJobs(f.db, {}, 1, f.trip)).toBe(1);
  const final = await progress();
  expect(final).toMatchObject({
    processed_bookings: 5,
    remaining_bookings: 0,
    job_state: 'DONE',
    outstanding_refunds: 1,
  });
  expect(final?.completed_at).not.toBeNull();
  const audit = await f.row`SELECT
      (SELECT count(*)::int FROM seat_allocations WHERE trip_id=${f.trip}) allocations,
      (SELECT count(*)::int FROM booking_cancellations WHERE booking_id IN(SELECT id FROM bookings WHERE trip_id=${f.trip}) AND source='TRIP') cancellations,
      (SELECT count(*)::int FROM payment_refunds WHERE payment_id=${f.payment.id}) refunds`;
  expect(audit).toEqual({ allocations: 0, cancellations: 5, refunds: 1 });
  // Duplicate captured observation cannot resurrect a cancelled seat.
  await f.observe(f.payment);
  expect(await f.bookingStatus()).toBe('CANCELLED');
});

test('a stale drain cannot commit and a replacement lease resumes; late capture is fully compensated', async () => {
  const f = await paymentScenario();
  const progress = () => tripCancellationStatus(f.db, f.trip);
  await requestTripCancellation(f.db, f.trip, actor, 'DEMO_RECOVERY', 1);
  const stale = await claimed(claimPaymentJob(f.db, f.trip));
  await f.run`UPDATE payment_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=${stale.id}`;
  await expect(drainTripCancellation(f.db, stale)).rejects.toBeInstanceOf(
    StalePaymentLease,
  );
  expect((await progress())?.processed_bookings).toBe(0);
  // Capture arrives after sales have stopped, before the next drain.
  await f.observe(f.payment);
  expect(
    await f.value`SELECT disposition FROM provider_payments WHERE id=${f.payment.id}`,
  ).toBe('REFUND');
  const replacement = await claimed(claimPaymentJob(f.db, f.trip));
  await drainTripCancellation(f.db, replacement);
  expect(await progress()).toMatchObject({
    remaining_bookings: 0,
    job_state: 'DONE',
    outstanding_refunds: 1,
  });
  expect(await f.count('payment_refunds', { payment_id: f.payment.id })).toBe(
    1,
  );
  expect(await f.count('seat_allocations', { trip_id: f.trip })).toBe(0);
});
