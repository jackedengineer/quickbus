import type { Database } from '@kwikbus/db';
import { RENEWAL_BATCH, renewalQuery } from '@kwikbus/db/inventory';

// Renewal runs once a day so the database can scale to zero. Each statement adds
// at most a bounded batch, so keep going while batches are full: that catches up
// after missed days (for example while the database was unavailable).
const MAX_BATCHES = 12;

export async function renewInventory(db: Database) {
  let created = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    // One snapshot/statement publishes all seats with their trips. Repeated and
    // overlapping invocations converge on the source-service/departure constraint.
    const result = await db.execute<{ created: number; invalid: number }>(
      renewalQuery(),
    );
    if (result.rows[0].invalid)
      throw new Error(
        'An active inventory service has an incomplete seat layout.',
      );
    created += result.rows[0].created;
    if (result.rows[0].created < RENEWAL_BATCH) break;
  }
  return created;
}
