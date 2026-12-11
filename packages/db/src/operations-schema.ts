import { sql } from 'drizzle-orm';
import { check, integer, pgTable, text } from 'drizzle-orm/pg-core';
import { instant } from './columns';

// Only bounded job names, aggregate counts and timestamps; never payloads or credentials.
export const maintenanceJobs = pgTable(
  'maintenance_jobs',
  {
    name: text('name').primaryKey(),
    lastStartedAt: instant('last_started_at'),
    lastSucceededAt: instant('last_succeeded_at'),
    lastFailedAt: instant('last_failed_at'),
    lastProcessed: integer('last_processed').notNull().default(0),
  },
  (t) => [
    check(
      'maintenance_job_name',
      sql`${t.name} IN ('expiry', 'inventory','payments','notifications')`,
    ),
  ],
);
