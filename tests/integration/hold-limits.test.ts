import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { holdInput } from '../support/fixtures';
import { requestHold, send, workers } from '../support/http';
import { bookingScenario } from '../support/scenario';

test('one account cannot hold seats on more than three trips at once, even concurrently', async () => {
  const { owner, customers, trips } = await bookingScenario({ trips: 5 });
  const [customer] = customers;
  const reserve = (trip: string) =>
    requestHold(workers[0], customer.cookie, holdInput(trip));
  // Five simultaneous holds on five different trips: the customer row lock
  // must serialise the budget, so exactly three win and two are refused.
  const results = await Promise.all(trips.map(reserve));
  const statuses = results.map((r) => r.status);
  expect([...statuses].sort()).toEqual([201, 201, 201, 429, 429]);
  const held = statuses.indexOf(201),
    refused = statuses.indexOf(429);
  expect(await results[refused].json()).toMatchObject({
    code: 'HOLD_LIMIT_REACHED',
  });
  const live = { user_id: customer.id, status: 'HELD' };
  expect(await owner.count('bookings', live)).toBe(3);

  // Releasing one frees the budget for another trip.
  const booking = (await results[held].json()) as { id: string };
  const release = await send(
    `${workers[0]}/api/v1/bookings/${booking.id}/release`,
    { cookie: customer.cookie, key: randomUUID() },
  );
  expect(release.status).toBe(200);
  expect((await reserve(trips[refused])).status).toBe(201);
});
