import { expect, test } from 'vitest';
import { sql } from '../../packages/db/src/schema';
import { invariantQuery } from '../../scripts/recovery-audit';
import { paymentScenario } from '../support/scenario';

test('lifecycle audit independently detects an incomplete trip cancellation and immutable operator evidence', async () => {
  const f = await paymentScenario();
  const audit = async () => (await f.owner.query(invariantQuery)).rows[0].value;
  const permissions = await f.db.execute(sql`SELECT
      has_column_privilege(current_user,'trip_cancellations','actor','UPDATE') actor,
      has_column_privilege(current_user,'trip_cancellations','reason','UPDATE') reason,
      has_column_privilege(current_user,'trip_cancellations','processed_bookings','UPDATE') progress,
      has_table_privilege(current_user,'trip_cancellations','DELETE') delete_request,
      has_table_privilege(current_user,'booking_cancellations','UPDATE') edit_history`);
  expect(permissions.rows[0]).toEqual({
    actor: false,
    reason: false,
    progress: true,
    delete_request: false,
    edit_history: false,
  });
  const before = await audit();
  // Findings of one kind now, relative to the untouched fixture.
  const change = async (finding: string) =>
    (await audit())[finding] - before[finding];
  await f.owner.query('BEGIN');
  // Owner-only corruption remains uncommitted and is never visible to the app.
  await f.run`INSERT INTO trip_cancellations(trip_id,actor,reason,completed_at) VALUES(${f.trip},'audit-fixture','DEMO_RECOVERY',clock_timestamp())`;
  expect(await change('tripCancellationWithoutJob')).toBe(1);
  expect(await change('completedTripWithActiveBookings')).toBe(1);
  await f.run`UPDATE trips SET sales_state='CANCELLED' WHERE id=${f.trip}`;
  await f.run`INSERT INTO payment_jobs(id,kind,resource_id) VALUES(gen_random_uuid(),'TRIP_CANCEL',${f.trip})`;
  await f.run`UPDATE trip_cancellations SET completed_at=NULL WHERE trip_id=${f.trip}`;
  expect(await change('tripCancellationWithoutJob')).toBe(0);
  expect(await change('completedTripWithActiveBookings')).toBe(0);
});
