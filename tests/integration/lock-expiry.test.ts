import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { holdInput } from '../support/fixtures';
import { requestHold, workers } from '../support/http';
import {
  bookingScenario,
  cleanUpAfterTest,
  ownerClient,
} from '../support/scenario';

test('a hold expiring while another customer waits for the trip lock is reclaimed using post-lock time', async () => {
  const { owner, customers, trip } = await bookingScenario({
      customers: 2,
      seats: ['1A'],
    }),
    observer = await ownerClient();
  const reserve = (index: number) =>
    requestHold(workers[index], customers[index].cookie, holdInput(trip));
  const held = await reserve(0);
  expect(held.status).toBe(201);
  const original = (await held.json()) as { id: string };
  const blocker = await owner.value`SELECT pg_backend_pid()`;
  await owner.query('BEGIN');
  await owner.run`SELECT id FROM trips WHERE id=${trip} FOR UPDATE`;
  const waiting = reserve(1);
  // Let the blocked request finish before its trip is cleaned up.
  cleanUpAfterTest(owner, () => waiting.catch(() => {}));
  await expect
    .poll(
      () =>
        observer.value`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${blocker}::int=ANY(pg_blocking_pids(pid)))`,
      { interval: 20, timeout: 10000 },
    )
    .toBe(true);
  await owner.run`UPDATE bookings SET expires_at=clock_timestamp()+interval '0.5 seconds' WHERE id=${original.id}`;
  await delay(1000);
  await owner.query('COMMIT');
  expect((await waiting).status).toBe(201);
  expect(
    await owner.value`SELECT status FROM bookings WHERE id=${original.id}`,
  ).toBe('EXPIRED');
  const counts =
    await owner.row`SELECT (SELECT count(*)::int FROM seat_allocations WHERE trip_id=${trip}) AS allocations,
      (SELECT count(*)::int FROM bookings WHERE trip_id=${trip} AND status='HELD') AS held,
      (SELECT count(*)::int FROM booking_events WHERE booking_id=${original.id} AND type='EXPIRED') AS expirations`;
  expect(counts).toEqual({ allocations: 1, held: 1, expirations: 1 });
});
