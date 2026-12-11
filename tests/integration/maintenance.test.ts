import { expect, test } from 'vitest';
import { holdInput } from '../support/fixtures';
import { requestHold, runSchedule, workers } from '../support/http';
import { bookingScenario } from '../support/scenario';

test('overlapping scheduled expiry preserves live holds and expires each due party exactly once', async () => {
  const { owner, customers, trip } = await bookingScenario({ customers: 2 });
  const hold = async (index: number, seats: string[]) => {
    const { cookie } = customers[index];
    const held = await requestHold(workers[0], cookie, holdInput(trip, seats));
    expect(held.status).toBe(201);
    return ((await held.json()) as { id: string }).id;
  };
  const due = await hold(0, ['1A', '1B']),
    live = await hold(1, ['1C']);
  await owner.run`UPDATE bookings SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=${due}`;
  const expireHolds = () => runSchedule('*+*+*+*+*');
  const results = await Promise.all([expireHolds(), expireHolds()]);
  expect(results.every((r) => r.ok)).toBe(true);
  const audit = await owner.row`SELECT b.status,
      (SELECT count(*)::int FROM seat_allocations WHERE booking_id=b.id) allocations,
      (SELECT count(*)::int FROM booking_events WHERE booking_id=b.id AND type='EXPIRED') events
      FROM bookings b WHERE b.id=${due}`;
  expect(audit).toEqual({ status: 'EXPIRED', allocations: 0, events: 1 });
  expect(await owner.value`SELECT status FROM bookings WHERE id=${live}`).toBe(
    'HELD',
  );
  expect(
    await owner.value`SELECT last_succeeded_at IS NOT NULL FROM maintenance_jobs WHERE name='expiry'`,
  ).toBe(true);
}, 30000);
