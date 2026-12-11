import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { holdInput } from '../support/fixtures';
import { requestHold, send, workers } from '../support/http';
import { bookingScenario } from '../support/scenario';

const [api] = workers;

test('a reservation is atomic, replayable, owned, and rejects a changed request key', async () => {
  const { owner, customers, trip } = await bookingScenario({ customers: 2 });
  const key = randomUUID(),
    body = holdInput(trip, ['1A', '1B']);
  const first = await requestHold(api, customers[0].cookie, body, key);
  expect(first.status).toBe(201);
  const original = (await first.json()) as { id: string };
  const replay = await requestHold(api, customers[0].cookie, body, key);
  expect(replay.status).toBe(201);
  expect(await replay.json()).toEqual(original);
  const changed = { ...body, seatLabels: ['1C'] };
  expect(
    (await requestHold(api, customers[0].cookie, changed, key)).status,
  ).toBe(422);
  const overlap = await requestHold(
    api,
    customers[1].cookie,
    holdInput(trip, ['1B', '1C']),
  );
  expect(overlap.status).toBe(409);
  expect(await overlap.json()).toMatchObject({
    code: 'SEATS_UNAVAILABLE',
    unavailableSeatLabels: ['1B'],
  });
  const allocations =
    await owner.rows`SELECT seat_label FROM seat_allocations WHERE trip_id=${trip} ORDER BY seat_label`;
  expect(allocations.map((r) => r.seat_label)).toEqual(['1A', '1B']);
  const other = await fetch(`${api}/api/v1/bookings/${original.id}`, {
    headers: { Cookie: customers[1].cookie },
  });
  expect(other.status).toBe(404);
});

test('unpaid release is replayable and mutation routes reject anonymous and cross-origin requests', async () => {
  const { owner, customers, trip } = await bookingScenario();
  const { cookie } = customers[0];
  const holds = `${api}/api/v1/holds`,
    hold = { cookie, key: randomUUID(), body: holdInput(trip) };
  const anonymous = await send(holds, { ...hold, cookie: undefined });
  expect(anonymous.status).toBe(401);
  const origin = 'https://untrusted.example';
  expect((await send(holds, { ...hold, origin })).status).toBe(403);
  const held = await send(holds, hold);
  expect(held.status).toBe(201);
  const booking = (await held.json()) as { id: string };
  const release = { cookie, key: randomUUID(), body: {} };
  for (let i = 0; i < 2; i++)
    expect(
      (await send(`${api}/api/v1/bookings/${booking.id}/release`, release))
        .status,
    ).toBe(200);
  expect(await owner.count('seat_allocations', { trip_id: trip })).toBe(0);
  const cancellation = { booking_id: booking.id, type: 'CANCELLED' };
  expect(await owner.count('booking_events', cancellation)).toBe(1);
});

test('inverse seat ordering across two Worker instances cannot deadlock or split a party', async () => {
  const { owner, customers, trip } = await bookingScenario({ customers: 2 });
  const responses = await Promise.all(
    [
      ['1A', '1B'],
      ['1B', '1A'],
    ].map((seatLabels, i) =>
      requestHold(workers[i], customers[i].cookie, holdInput(trip, seatLabels)),
    ),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  const allocations =
    await owner.rows`SELECT booking_id,seat_label FROM seat_allocations WHERE trip_id=${trip} ORDER BY seat_label`;
  expect(allocations.map((r) => r.seat_label)).toEqual(['1A', '1B']);
  expect(new Set(allocations.map((r) => r.booking_id)).size).toBe(1);
});
