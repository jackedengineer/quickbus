import { expect, test } from 'vitest';
import type { SearchPage } from '../../packages/contracts/src';
import { createTripStops, holdInput } from '../support/fixtures';
import { appOrigin, requestHold } from '../support/http';
import { bookingScenario } from '../support/scenario';

test('server search resolves aliases, binds cursors and filters actual live capacity', async () => {
  const { owner, customers, trips } = await bookingScenario({ trips: 2 });
  const date =
    await owner.value`SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Kolkata')::date+2)::text`;
  const search = async (changes: Record<string, string> = {}) => {
    const query = new URLSearchParams({
      from: 'Bangalore',
      to: 'Hyderabad',
      date,
      adults: '2',
      limit: '1',
      ...changes,
    });
    const response = await fetch(`${appOrigin}/api/v1/trips?${query}`);
    const body = (await response.json()) as SearchPage;
    return { status: response.status, body };
  };
  for (const [n, id] of trips.entries()) {
    const departure = `${date} ${12 + n}:00 Asia/Kolkata`;
    await owner.run`UPDATE trips SET route_id='bengaluru-hyderabad',origin_city_id='bengaluru',destination_city_id='hyderabad',operator_id='kwikbus-demo',
      departure_at=${departure}::timestamptz,arrival_at=${departure}::timestamptz+interval '10 hours',sales_close_at=${departure}::timestamptz-interval '30 minutes' WHERE id=${id}`;
    await createTripStops(owner, id);
    await owner.run`UPDATE trip_seats SET fare_minor=${50000 + n * 100} WHERE trip_id=${id}`;
  }
  const first = await search();
  expect(first.status).toBe(200);
  expect(first.body.trips.map((t) => t.id)).toEqual([trips[0]]);
  expect(first.body.nextCursor).toBeTruthy();
  const cursor = first.body.nextCursor ?? '';
  expect((await search({ cursor })).body.trips[0].id).toBe(trips[1]);
  expect((await search({ cursor, adults: '3' })).status).toBe(400);
  expect((await search({ sort: 'price' })).body.trips[0].id).toBe(trips[0]);
  const held = await requestHold(appOrigin, customers[0].cookie, {
    ...holdInput(trips[0], ['1A', '1B']),
    expectedTotalMinor: 100000,
  });
  expect(held.status).toBe(201);
  expect((await search()).body.trips[0].id).toBe(trips[1]);
  expect((await search({ adults: '1' })).body.trips[0]).toMatchObject({
    id: trips[0],
    availableSeats: 1,
  });
  const invalid: Record<string, string>[] = [
    { from: 'Unknown city' },
    { to: 'Bengaluru' },
    { date: '2026-02-30' },
    { adults: '5' },
    { cursor: 'bad!' },
  ];
  for (const changes of invalid)
    expect((await search(changes)).status).toBe(400);
  expect((await search({ to: 'Mumbai' })).body.trips).toEqual([]);
  expect((await fetch(`${appOrigin}/api/v1/trips`)).ok).toBe(true); // bounded V0 read remains compatible
});
