import type { Database } from '@kwikbus/db';
import { sql } from '@kwikbus/db/schema';

// Neon's free plan suspends the compute after five idle minutes and allows 100
// CU-hours a month. A minute cron that queries every time keeps it awake around
// the clock and exhausts that allowance in about two and a half weeks. The cron
// therefore asks this gate first and connects only when work is due.
//
// The gate lives in Workers KV, which is outside the database and costs nothing
// to read. Two keys:
// - PENDING: written by any request that may have created background work.
// - NEXT_RUN: written by the cron after each pass, from the database's own view
//   of the earliest due work, capped by SAFETY_INTERVAL_MS.
//
// Ordering makes the eventually consistent store safe: a producer commits its
// database work before writing PENDING, and the cron deletes PENDING before it
// reads the next due time. A marker written before that delete belongs to work
// the read will see; a marker written after it survives (last write wins) and
// triggers another pass. A missed or stale marker can only delay work, never lose
// it: the safety pass still runs within SAFETY_INTERVAL_MS.
export const SAFETY_INTERVAL_MS = 3 * 60 * 60 * 1000;
const PENDING = 'work-pending';
const NEXT_RUN = 'next-run-at';

export type GateStore = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
};

export async function markWorkPending(store: GateStore, now = Date.now()) {
  await store.put(PENDING, String(now));
}

export async function maintenanceDue(store: GateStore, now = Date.now()) {
  const [pending, next] = await Promise.all([
    store.get(PENDING),
    store.get(NEXT_RUN),
  ]);
  if (pending !== null || next === null) return true;
  const at = Number(next);
  return !Number.isFinite(at) || at <= now;
}

export function nextRunAt(due: number | null, now: number) {
  const safety = now + SAFETY_INTERVAL_MS;
  return due === null ? safety : Math.max(now, Math.min(due, safety));
}

// The earliest moment the minute jobs have something to do: a hold that expires,
// a payment job or email that becomes due, or a crashed lease to reclaim.
export async function nextDueWork(db: Database) {
  const result = await db.execute<{ due: number | string | null }>(sql`SELECT
    (extract(epoch FROM least(
      (SELECT min(expires_at) FROM bookings WHERE status IN ('HELD','PAYMENT_PENDING')),
      (SELECT min(CASE WHEN state='RUNNING' THEN lease_expires_at ELSE available_at END)
        FROM payment_jobs WHERE state IN ('QUEUED','RUNNING') AND attempts<32),
      (SELECT min(CASE WHEN state='RUNNING' THEN lease_expires_at ELSE available_at END)
        FROM booking_notifications WHERE state IN ('QUEUED','RUNNING') AND attempts<16)
    ))*1000)::float8 AS due`);
  const due = result.rows[0]?.due;
  return due === null || due === undefined ? null : Number(due);
}

export async function scheduleNextRun(
  store: GateStore,
  db: Database,
  now = Date.now(),
) {
  await store.delete(PENDING);
  let due: number | null;
  try {
    due = await nextDueWork(db);
  } catch (error) {
    // PENDING is already gone, so ask for another pass rather than wait for the
    // safety interval with work possibly outstanding.
    await store.put(NEXT_RUN, String(now));
    throw error;
  }
  await store.put(NEXT_RUN, String(nextRunAt(due, now)));
}
