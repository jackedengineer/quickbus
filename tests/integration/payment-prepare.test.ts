import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  holdSeats,
  listSeats,
  releaseHold,
} from '../../packages/backend/src/booking';
import { preparePayment } from '../../packages/backend/src/payment-prepare';
import { saveReservationDetails } from '../../packages/backend/src/reservation-details';
import { createTripStops, holdInput } from '../support/fixtures';
import { providerConfig } from '../support/provider';
import {
  bookingScenario,
  cleanUpAfterTest,
  runtimeDatabase,
} from '../support/scenario';

test('checkout freezes a complete owned quote, replays once, and enforces the payment buffer', async () => {
  const { owner, customers, trip } = await bookingScenario({ customers: 2 });
  const db = runtimeDatabase();
  const [customer, stranger] = customers.map((c) => c.id);
  const stops = await createTripStops(owner, trip);
  const hold = await holdSeats(db, customer, randomUUID(), {
    ...holdInput(trip),
    ...stops,
  });
  expect(hold.status).toBe(201);
  const booking = String(hold.body.id);
  cleanUpAfterTest(owner, async () => {
    await owner.run`DELETE FROM payment_jobs WHERE resource_id IN(SELECT c.id FROM checkout_attempts c JOIN payment_intents i ON i.id=c.intent_id WHERE i.booking_id=${booking})`;
    await owner.run`DELETE FROM checkout_attempts WHERE intent_id IN(SELECT id FROM payment_intents WHERE booking_id=${booking})`;
    await owner.run`DELETE FROM payment_intents WHERE booking_id=${booking}`;
  });
  const prepare = (user = customer, version = 2, key = randomUUID()) =>
    preparePayment(db, providerConfig, user, booking, key, version);
  const saveDetails = (version: number) =>
    saveReservationDetails(db, customer, booking, randomUUID(), version, {
      ...stops,
      contactPhone: null,
      passengers: [{ seatLabel: '1A', name: 'Sandbox Traveller' }],
    });
  const seatAvailable = async () =>
    (await listSeats(db, trip)).find((s) => s.label === '1A')?.available;
  expect((await prepare(stranger)).status).toBe(404);
  expect((await prepare(customer, 1)).body.code).toBe('DETAILS_INCOMPLETE');
  expect((await saveDetails(1)).status).toBe(200);
  expect((await prepare(customer, 1)).status).toBe(412);
  await owner.run`UPDATE bookings SET expires_at=clock_timestamp()+interval '89 seconds' WHERE id=${booking}`;
  expect((await prepare()).body.code).toBe('PAYMENT_DEADLINE');
  await owner.run`UPDATE bookings SET expires_at=clock_timestamp()+interval '9 minutes' WHERE id=${booking}`;
  const key = randomUUID(),
    first = await prepare(customer, 2, key),
    second = await prepare(customer, 2, key);
  expect(first.status).toBe(202);
  expect(second).toEqual(first);
  expect((await prepare()).body.checkoutId).toBe(first.body.checkoutId);
  expect((await saveDetails(2)).status).toBe(409);
  expect(await seatAvailable()).toBe(false);
  expect(await owner.count('payment_intents', { booking_id: booking })).toBe(1);
  await owner.run`UPDATE bookings SET status='CONFIRMED' WHERE id=${booking}`;
  expect(
    (await releaseHold(db, customer, randomUUID(), booking)).body.code,
  ).toBe('PAID_CANCELLATION_REQUIRED');
  expect(await seatAvailable()).toBe(false);
});
