import { createHash } from 'node:crypto';
import { type Database, firstRow, type Transaction } from '@kwikbus/db';
import { sql } from '@kwikbus/db/schema';
import { expireTripHolds } from './expiry';
import { timed } from './telemetry';

export type Result = { status: number; body: Record<string, unknown> };
export const failure = (
  code: string,
  detail: string,
  status = 409,
): Result => ({
  status,
  body: { code, detail },
});

// The trip row is the serialization boundary for every inventory mutation.
// Read clock_timestamp only AFTER acquiring it: transaction now() can be stale.
export async function lockTrip(tx: Transaction, tripId: string) {
  await tx.execute(sql`SET LOCAL lock_timeout='2s'`);
  await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
  const trip = await timed('tripLock', () =>
    firstRow<{ sales_state: string; sales_close_at: string }>(
      tx,
      sql`SELECT sales_state,sales_close_at::text FROM trips WHERE id=${tripId} FOR UPDATE`,
    ),
  );
  if (!trip) return null;
  const { timestamp } = await firstRow<{ timestamp: string }>(
    tx,
    sql`SELECT clock_timestamp()::text AS timestamp`,
  );
  await expireTripHolds(tx, tripId, timestamp);
  return { ...trip, timestamp };
}

// Find the customer's own booking, then lock its trip. Null when it isn't theirs.
export async function lockOwnedTrip(
  tx: Transaction,
  userId: string,
  bookingId: string,
) {
  const booking = await firstRow<{ tripId: string }>(
    tx,
    sql`SELECT trip_id AS "tripId" FROM bookings WHERE id=${bookingId} AND user_id=${userId}`,
  );
  const trip = booking && (await lockTrip(tx, booking.tripId));
  return trip ? { ...trip, tripId: booking.tripId } : null;
}

export const recordEvent = (tx: Transaction, bookingId: string, type: string) =>
  tx.execute(
    sql`INSERT INTO booking_events(id,booking_id,type) VALUES(${crypto.randomUUID()},${bookingId},${type}) ON CONFLICT DO NOTHING`,
  );

// Caller holds the trip lock and has checked that the booking is still active.
export async function endBooking(tx: Transaction, id: string) {
  await tx.execute(sql`UPDATE bookings SET status='CANCELLED' WHERE id=${id}`);
  await tx.execute(sql`DELETE FROM seat_allocations WHERE booking_id=${id}`);
  await recordEvent(tx, id, 'CANCELLED');
}

export async function idempotent(
  db: Database,
  userId: string,
  route: string,
  key: string,
  payload: unknown,
  operation: (tx: Transaction) => Promise<Result>,
) {
  const hash = createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
  return timed('command', () =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='2s'`);
      await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
      const claim = await tx.execute(sql`
      INSERT INTO idempotency_keys(principal_id,scope,key,request_hash) VALUES(${userId},${route},${key},${hash})
      ON CONFLICT DO NOTHING RETURNING key`);
      if (!claim.rowCount) {
        // A separate statement takes a fresh READ COMMITTED snapshot after a competing INSERT commits.
        const saved = await firstRow<{
          request_hash: string;
          http_status: number;
          response: Record<string, unknown>;
        }>(
          tx,
          sql`SELECT request_hash,http_status,response FROM idempotency_keys
          WHERE principal_id=${userId} AND scope=${route} AND key=${key}`,
        );
        if (!saved || saved.http_status === null)
          throw new Error('Incomplete idempotency record');
        if (saved.request_hash !== hash)
          return failure(
            'IDEMPOTENCY_KEY_REUSED',
            'This request key was used for different details.',
            422,
          );
        return { status: saved.http_status, body: saved.response };
      }
      const result = await operation(tx);
      await tx.execute(sql`UPDATE idempotency_keys SET http_status=${result.status},response=${JSON.stringify(result.body)}::jsonb
      WHERE principal_id=${userId} AND scope=${route} AND key=${key}`);
      return result;
    }),
  );
}

export async function validStops(
  tx: Transaction,
  tripId: string,
  pickup: string,
  drop: string,
) {
  const pair =
    await tx.execute(sql`SELECT p.id FROM trip_stops p JOIN trip_stops d ON d.trip_id=p.trip_id
    WHERE p.trip_id=${tripId} AND p.id=${pickup} AND d.id=${drop} AND p.role='PICKUP' AND d.role='DROP'
    AND p.sequence<d.sequence AND p.scheduled_at<d.scheduled_at`);
  return Boolean(pair.rowCount);
}
