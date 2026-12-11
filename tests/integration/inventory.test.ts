import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { runSchedule } from '../support/http';
import {
  cleanUpAfterTest,
  failInserts,
  ownerClient,
} from '../support/scenario';

test('scheduled publication is atomic, bounded and duplicate-safe; incomplete layouts fail visibly', async () => {
  const owner = await ownerClient();
  const service = `fixture-${randomUUID()}`;
  const renewInventory = () => runSchedule('17+21+*+*+*');
  const published = () => owner.count('trips', { source_service_id: service });
  cleanUpAfterTest(owner, async () => {
    await owner.run`DELETE FROM trip_seats WHERE trip_id IN(SELECT id FROM trips WHERE source_service_id=${service})`;
    await owner.run`DELETE FROM trips WHERE source_service_id=${service}`;
    await owner.run`DELETE FROM inventory_service_seats WHERE service_id=${service}`;
    await owner.run`DELETE FROM inventory_services WHERE id=${service}`;
  });
  await owner.run`INSERT INTO inventory_services(id,origin,destination,operator_name,vehicle_label,departure_local_time,travel_minutes,sales_lead_minutes,seat_count)
    VALUES(${service},'Fixture origin','Fixture destination','Fixture service','AC Seater (2+2)','20:00',600,30,2)`;
  expect((await renewInventory()).status).toBeGreaterThanOrEqual(500);
  expect(await published()).toBe(0);
  await owner.run`INSERT INTO inventory_service_seats(service_id,label,position,fare_minor) VALUES(${service},'1A',1,74900),(${service},'1B',2,74900)`;
  const results = await Promise.all([renewInventory(), renewInventory()]);
  expect(results.every((r) => r.ok)).toBe(true);
  const counts =
    await owner.row`SELECT count(*)::int trips, count(DISTINCT departure_at)::int departures,
      bool_and((SELECT count(*) FROM trip_seats s WHERE s.trip_id=t.id)=2) complete
      FROM trips t WHERE source_service_id=${service}`;
  expect(counts.trips).toBeGreaterThan(0);
  // Daily renewal repeats bounded batches to catch up, never past the horizon.
  expect(counts.trips).toBeLessThanOrEqual(30);
  expect(counts.departures).toBe(counts.trips);
  expect(counts.complete).toBe(true);
  // Renewal now catches up to the full horizon, so free the last departures to
  // give the faulted run something to publish.
  await owner.run`DELETE FROM trip_seats WHERE trip_id IN(SELECT id FROM trips WHERE source_service_id=${service} ORDER BY departure_at DESC LIMIT 5)`;
  await owner.run`DELETE FROM trips WHERE id IN(SELECT id FROM trips WHERE source_service_id=${service} ORDER BY departure_at DESC LIMIT 5)`;
  // Fault is scoped to this synthetic service only; guard prevents production.
  await failInserts(
    owner,
    'trip_seats',
    `NEW.seat_label='1B' AND EXISTS(SELECT 1 FROM trips WHERE id=NEW.trip_id AND source_service_id='${service}')`,
  );
  expect((await renewInventory()).status).toBeGreaterThanOrEqual(500);
  expect(await published()).toBe(counts.trips - 5);
  expect(
    await owner.value`SELECT last_failed_at IS NOT NULL FROM maintenance_jobs WHERE name='inventory'`,
  ).toBe(true);
}, 60000);
