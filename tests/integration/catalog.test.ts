import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, onTestFinished, test } from 'vitest';
import { renewalPgQuery } from '../../packages/db/src/inventory';
import { seedDemoInventory } from '../../scripts/demo-inventory';
import { failInserts, ownerClient } from '../support/scenario';

test('normalized publication validates stops/layout and rolls back either snapshot failure', async () => {
  const owner = await ownerClient();
  const id = `fixture-${randomUUID()}`;
  const publish = async () => {
    const q = renewalPgQuery(1);
    return (await owner.query(q.sql, q.params)).rows[0];
  };
  // Never committed: the connection closes with this transaction still open.
  await owner.query('BEGIN');
  await owner.query('UPDATE inventory_services SET active=false');
  await owner.run`INSERT INTO inventory_services
    SELECT ${id},origin,destination,operator_name,vehicle_label,departure_local_time,travel_minutes,sales_lead_minutes,seat_count,true,route_id,operator_id,layout_id
    FROM inventory_services WHERE id='demo-blr-hyd-20'`;
  await owner.run`INSERT INTO inventory_service_seats SELECT ${id},label,position,fare_minor FROM inventory_service_seats WHERE service_id='demo-blr-hyd-20'`;
  expect(await publish()).toMatchObject({ created: 0, invalid: 1 });
  await owner.run`INSERT INTO inventory_service_stops SELECT ${id},stop_id,role,sequence,offset_minutes FROM inventory_service_stops WHERE service_id='demo-blr-hyd-20'`;
  await owner.query('SAVEPOINT valid');
  await owner.run`UPDATE inventory_service_stops SET offset_minutes=0 WHERE service_id=${id} AND sequence=2`;
  expect(await publish()).toMatchObject({ created: 0, invalid: 1 });
  await owner.query('ROLLBACK TO valid');
  await owner.run`UPDATE inventory_service_seats SET label='99A' WHERE service_id=${id} AND position=1`;
  expect(await publish()).toMatchObject({ created: 0, invalid: 1 });
  await owner.query('ROLLBACK TO valid');
  for (const table of ['trip_seats', 'trip_stops']) {
    const repair = await failInserts(owner, table, 'true');
    await owner.query('SAVEPOINT fault');
    await expect(publish()).rejects.toThrow();
    await owner.query('ROLLBACK TO fault');
    expect(await owner.count('trips', { source_service_id: id })).toBe(0);
    await repair();
  }
  expect(await publish()).toMatchObject({
    created: 1,
    invalid: 0,
    seats: 40,
    stops: 4,
  });
  expect((await publish()).created).toBe(0);
});

test('owner seed replay preserves published stop IDs, fares and journey identity', async () => {
  const owner = await ownerClient();
  const snapshot = () =>
    owner.rows`SELECT t.id,s.id stop_id,ts.seat_label,ts.fare_minor
      FROM trips t JOIN trip_stops s ON s.trip_id=t.id JOIN trip_seats ts ON ts.trip_id=t.id
      WHERE t.source_service_id='demo-blr-hyd-20' ORDER BY t.id,s.id,ts.seat_label`;
  const before = await snapshot();
  expect(before.length).toBeGreaterThan(0);
  await seedDemoInventory(owner, 7);
  expect(await snapshot()).toEqual(before);
});

test('actual runtime connection can read catalog but cannot edit its definitions', async () => {
  const runtime = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await runtime.connect();
  onTestFinished(() => runtime.end());
  expect((await runtime.query('SELECT id FROM cities LIMIT 1')).rowCount).toBe(
    1,
  );
  await expect(runtime.query('UPDATE cities SET name=name')).rejects.toThrow(
    /permission denied/,
  );
});
