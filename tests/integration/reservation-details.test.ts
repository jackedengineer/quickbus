import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { ReservationReview } from '../../packages/contracts/src';
import { createTripStops, holdInput } from '../support/fixtures';
import { appOrigin, requestHold, send, workers } from '../support/http';
import { bookingScenario } from '../support/scenario';

const bookingUrl = (id: string, api = appOrigin) =>
  `${api}/api/v1/bookings/${id}`;

test('owned passenger review serializes edits, replays the same intent and rejects expiry/cross-trip stops', async () => {
  const { owner, customers, trips } = await bookingScenario({
    customers: 2,
    trips: 2,
  });
  const [{ id: customerId, cookie }, stranger] = customers;
  const stops = await createTripStops(owner, trips[0]),
    foreignStops = await createTripStops(owner, trips[1]);
  const held = await requestHold(appOrigin, cookie, {
    ...holdInput(trips[0], ['1A', '1B']),
    ...stops,
  });
  expect(held.status).toBe(201);
  const booking = (await held.json()) as { id: string; expiresAt: string };
  const url = bookingUrl(booking.id);
  const read = (as = cookie) => fetch(url, { headers: { Cookie: as } });
  const review = async () => (await (await read()).json()) as ReservationReview;
  const details = {
    ...stops,
    contactPhone: '+919876543210',
    passengers: [
      { seatLabel: '1A', name: 'Demo Traveller' },
      { seatLabel: '1B', name: 'नमूना यात्री' },
    ],
  };
  // A new command each time, unless the test repeats its key.
  const save = async (version?: number, changes = {}, key = randomUUID()) => {
    const body = { ...details, ...changes };
    const edit = { method: 'PATCH', cookie, key, version, body };
    return (await send(`${url}/details`, edit)).status;
  };
  expect((await read(stranger.cookie)).status).toBe(404);
  expect(await save(undefined)).toBe(428);
  expect(await save(1, { contactEmail: 'attacker@example.test' })).toBe(400);
  const key = randomUUID();
  const results = await Promise.all([save(1, {}, key), save(1, {}, key)]);
  expect(results).toEqual([200, 200]);
  const saved = await review();
  expect(saved).toMatchObject({
    version: 2,
    complete: true,
    expiresAt: booking.expiresAt,
    ...stops,
  });
  expect(saved.passengers.map((p) => p.name)).toEqual(
    details.passengers.map((p) => p.name),
  );
  expect(saved.contactEmail).toBe(`${customerId}@quickbus.test`);
  expect(await save(1, { contactPhone: null }, key)).toBe(422);
  expect(await save(1)).toBe(412);
  expect(await save(2, { dropStopId: foreignStops.dropStopId })).toBe(422);
  const race = await Promise.all([
    save(2, { contactPhone: null }),
    save(2, { contactPhone: '+919999999999' }),
  ]);
  expect(race.sort()).toEqual([200, 412]);
  const edits = { booking_id: booking.id, type: 'DETAILS_SAVED' };
  expect(await owner.count('booking_events', edits)).toBe(2);
  await owner.run`UPDATE bookings SET expires_at=clock_timestamp()-interval '1 second' WHERE id=${booking.id}`;
  expect(await save(3)).toBe(409);
  expect(
    await owner.count('seat_allocations', { booking_id: booking.id }),
  ).toBe(0);
  expect(await save(1, {}, key)).toBe(200); // original result, no resurrection
  expect((await review()).status).toBe('EXPIRED');
});

test('detail edits racing release across Workers cannot retain seat ownership or half-save details', async () => {
  const { owner, customers, trip } = await bookingScenario();
  const { cookie } = customers[0];
  const stops = await createTripStops(owner, trip);
  const held = await requestHold(appOrigin, cookie, holdInput(trip));
  expect(held.status).toBe(201);
  const { id } = (await held.json()) as { id: string };
  const edit = {
    method: 'PATCH',
    cookie,
    body: {
      ...stops,
      contactPhone: null,
      passengers: [{ seatLabel: '1A', name: 'Release race fixture' }],
    },
  };
  const details = `${bookingUrl(id)}/details`;
  const origin = 'https://untrusted.invalid';
  expect((await send(details, { ...edit, origin })).status).toBe(403);
  const huge = await send(details, {
    method: 'PATCH',
    body: { unused: 'x'.repeat(17000) },
  });
  expect(huge.status).toBe(413);
  const command = { ...edit, key: randomUUID(), version: 1 };
  const [saved, released] = await Promise.all([
    send(`${bookingUrl(id, workers[0])}/details`, command),
    send(`${bookingUrl(id, workers[1])}/release`, {
      cookie,
      key: randomUUID(),
      body: {},
    }),
  ]);
  expect([200, 409]).toContain(saved.status);
  expect(released.status).toBe(200);
  const audit =
    await owner.row`SELECT b.status,b.version,b.contact_email IS NOT NULL contact,
      (SELECT count(*)::int FROM seat_allocations WHERE booking_id=b.id) allocations,
      (SELECT count(*)::int FROM booking_items WHERE booking_id=b.id AND passenger_name IS NOT NULL) names,
      (SELECT count(*)::int FROM booking_events WHERE booking_id=b.id AND type='DETAILS_SAVED') events FROM bookings b WHERE id=${id}`;
  expect(audit).toMatchObject({ status: 'CANCELLED', allocations: 0 });
  expect(audit.names).toBe(audit.events);
  expect(audit.version).toBe(1 + audit.events);
  expect(audit.contact).toBe(Boolean(audit.events));
  expect((await send(details, command)).status).toBe(saved.status);
});
