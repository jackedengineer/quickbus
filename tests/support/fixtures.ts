import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';

type Query = [text: TemplateStringsArray, ...values: unknown[]];
// Adds tagged-template queries: each ${value} is bound as a parameter, never
// spliced into the SQL, so a statement reads with its own values in place.
export class OwnerClient extends pg.Client {
  rows = async (...[text, ...values]: Query) => {
    const sql = text.reduce((query, part, i) => `${query}$${i}${part}`);
    return (await this.query(sql, values)).rows;
  };
  row = async (...query: Query) => (await this.rows(...query))[0];
  // The first column of the first row; throws when nothing matched.
  value = async (...query: Query) =>
    Object.values<any>(await this.row(...query))[0];
  run = async (...query: Query) => {
    await this.rows(...query);
  };
  // How many rows of `table` have exactly these column values.
  count = async (table: string, where: Record<string, unknown>) => {
    const columns = Object.keys(where).map((name, i) => `${name}=$${i + 1}`);
    const result = await this.query(
      `SELECT count(*)::int n FROM ${table} WHERE ${columns.join(' AND ')}`,
      Object.values(where),
    );
    return result.rows[0].n;
  };
}

export async function fixtureClient() {
  if (
    process.env.DEPLOYMENT_ENV !== 'local' ||
    process.env.ALLOW_DEV_FIXTURES !== 'true' ||
    !['/quickbus', '/quickbus_ci'].includes(
      new URL(process.env.MIGRATION_DATABASE_URL ?? '').pathname,
    )
  ) {
    throw new Error(
      'Synthetic fixtures require local mode and ALLOW_DEV_FIXTURES=true.',
    );
  }
  const client = new OwnerClient({
    connectionString: process.env.MIGRATION_DATABASE_URL,
    connectionTimeoutMillis: 8000,
    query_timeout: 10000,
  });
  await client.connect();
  return client;
}

// Test-only signed sessions for synthetic users, matching the pinned Better Auth
// HMAC cookie format. The deployed API still validates the real session normally.
export async function createCustomers(client: pg.Client, count: number) {
  const customers = Array.from({ length: count }, () => ({
    id: randomUUID(),
    token: randomUUID(),
  }));
  await client.query(
    `INSERT INTO "user" (id,name,email,email_verified) SELECT id,'Concurrency fixture',id || '@quickbus.test',true FROM unnest($1::text[]) AS id`,
    [customers.map((c) => c.id)],
  );
  await client.query(
    `INSERT INTO "session" (id,user_id,token,expires_at,updated_at) SELECT id,id,token,now()+interval '1 day',now() FROM unnest($1::text[],$2::text[]) AS t(id,token)`,
    [customers.map((c) => c.id), customers.map((c) => c.token)],
  );
  return customers.map((c) => ({
    id: c.id,
    cookie: `better-auth.session_token=${encodeURIComponent(
      `${c.token}.${createHmac('sha256', process.env.AUTH_SECRET ?? '')
        .update(c.token)
        .digest('base64')}`,
    )}`,
  }));
}

export async function createTrip(
  client: pg.Client,
  seats = ['1A', '1B', '1C'],
) {
  const id = randomUUID();
  await client.query(
    `INSERT INTO trips(id,origin,destination,operator_name,departure_at,arrival_at,sales_close_at) VALUES ($1,'Bengaluru','Hyderabad','KwikBus Preview',now()+interval '1 day',now()+interval '32 hours',now()+interval '23 hours')`,
    [id],
  );
  await client.query(
    `INSERT INTO trip_seats(trip_id,seat_label,position,fare_minor) SELECT $1,label,ord,74900 FROM unnest($2::text[]) WITH ORDINALITY AS t(label,ord)`,
    [id, seats],
  );
  return id;
}

// Copies the demo service's stops to a trip. Returns its first pickup and last
// drop, ready to spread into a hold or a details edit.
export async function createTripStops(client: OwnerClient, tripId: string) {
  await client.run`INSERT INTO trip_stops(id,trip_id,source_stop_id,city_id,name,address,role,sequence,scheduled_at)
    SELECT gen_random_uuid(),t.id,st.id,st.city_id,st.name,st.address,d.role,d.sequence,t.departure_at+d.offset_minutes*interval '1 minute'
    FROM trips t,inventory_service_stops d JOIN stops st ON st.id=d.stop_id WHERE t.id=${tripId} AND d.service_id='demo-blr-hyd-20'`;
  const stops =
    await client.rows`SELECT id FROM trip_stops WHERE trip_id=${tripId} ORDER BY sequence`;
  return { pickupStopId: stops[0].id, dropStopId: stops[3].id };
}

// A hold request at the fare createTrip publishes.
export const holdInput = (tripId: string, seatLabels = ['1A']) => ({
  tripId,
  seatLabels,
  expectedTotalMinor: 74900 * seatLabels.length,
  currency: 'INR' as const,
});

export async function cleanupFixtures(
  client: pg.Client,
  tripIds: string[],
  customerIds: string[],
) {
  await client.query('BEGIN');
  try {
    for (const table of [
      'booking_cancellations',
      'booking_notifications',
      'booking_events',
    ])
      await client.query(
        `DELETE FROM ${table} WHERE booking_id IN (SELECT id FROM bookings WHERE trip_id=ANY($1::uuid[]))`,
        [tripIds],
      );
    for (const table of [
      'seat_allocations',
      'booking_items',
      'bookings',
      'trip_seats',
      'trip_stops',
      'trip_cancellations',
    ])
      await client.query(`DELETE FROM ${table} WHERE trip_id=ANY($1::uuid[])`, [
        tripIds,
      ]);
    await client.query(
      "DELETE FROM payment_jobs WHERE kind='TRIP_CANCEL' AND resource_id=ANY($1::uuid[])",
      [tripIds],
    );
    await client.query('DELETE FROM trips WHERE id=ANY($1::uuid[])', [tripIds]);
    await client.query(
      'DELETE FROM idempotency_keys WHERE principal_id=ANY($1::text[])',
      [customerIds],
    );
    await client.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [
      customerIds,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
