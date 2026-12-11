import { expect, test } from 'vitest';
import {
  maintenanceHealth,
  runMaintenance,
} from '../../packages/backend/src/maintenance';
import {
  cleanUpAfterTest,
  ownerClient,
  runtimeDatabase,
} from '../support/scenario';

test('payment worker freshness is measured by real work and remains required with admission disabled', async () => {
  const owner = await ownerClient(),
    db = runtimeDatabase();
  const prior =
    await owner.row`SELECT * FROM maintenance_jobs WHERE name='payments'`;
  cleanUpAfterTest(owner, () =>
    prior
      ? owner.run`UPDATE maintenance_jobs SET last_started_at=${prior.last_started_at},last_succeeded_at=${prior.last_succeeded_at},
          last_failed_at=${prior.last_failed_at},last_processed=${prior.last_processed} WHERE name='payments'`
      : owner.run`DELETE FROM maintenance_jobs WHERE name='payments'`,
  );
  await owner.run`INSERT INTO maintenance_jobs(name,last_succeeded_at) VALUES('payments',clock_timestamp()-interval '4 hours') ON CONFLICT(name) DO UPDATE SET last_succeeded_at=excluded.last_succeeded_at`;
  expect((await maintenanceHealth(db, true)).paymentsFresh).toBe(false);
  expect((await maintenanceHealth(db, true)).status).toBe('degraded');
  expect((await maintenanceHealth(db, false)).paymentsFresh).toBe(true);
  // No provider configured and no exposure in this fixture: a real empty pass.
  await runMaintenance(db, 'payments');
  expect((await maintenanceHealth(db, true)).paymentsFresh).toBe(true);
});
