import { type Database, firstRow, type Transaction } from '@kwikbus/db';
import { sql } from '@kwikbus/db/schema';
import { lockTrip } from './commands';

export type JobKind =
  | 'ORDER'
  | 'RECONCILE'
  | 'REFUND'
  | 'INBOX'
  | 'TRIP_CANCEL';
export type PaymentJob = {
  id: string;
  kind: JobKind;
  resourceId: string;
  leaseToken: string;
  attempts: number;
};

export class StalePaymentLease extends Error {}
export async function requirePaymentLease(tx: Transaction, job: PaymentJob) {
  const lease =
    await tx.execute(sql`SELECT id FROM payment_jobs WHERE id=${job.id} AND state='RUNNING'
    AND lease_token=${job.leaseToken} AND lease_expires_at>clock_timestamp() FOR UPDATE`);
  if (!lease.rowCount) throw new StalePaymentLease();
}

export async function enqueuePaymentJob(
  tx: Transaction,
  kind: JobKind,
  resourceId: string,
) {
  await tx.execute(sql`INSERT INTO payment_jobs(id,kind,resource_id)
    VALUES (${crypto.randomUUID()},${kind},${resourceId})
    ON CONFLICT(kind,resource_id) DO NOTHING`);
}

// One short autocommit claim; SKIP LOCKED distributes work across invocations.
// Fencing checks expiry as well as token, so even an unreclaimed stale worker
// cannot acknowledge work after its lease. Side effects need business guards too.
export async function claimPaymentJob(
  db: Database,
  resourceId?: string,
  providerConfigured = true,
): Promise<PaymentJob | undefined> {
  return firstRow<PaymentJob>(
    db,
    sql`WITH candidate AS (
      SELECT id FROM payment_jobs WHERE attempts<32 ${providerConfigured ? sql`` : sql`AND kind='TRIP_CANCEL'`} ${resourceId ? sql`AND resource_id=${resourceId}::uuid` : sql``} AND
      ((state='QUEUED' AND available_at<=clock_timestamp()) OR
       (state='RUNNING' AND lease_expires_at<=clock_timestamp()))
      ORDER BY available_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE payment_jobs j SET state='RUNNING',attempts=j.attempts+1,
      lease_token=${crypto.randomUUID()},
      lease_expires_at=clock_timestamp()+interval '45 seconds',
      updated_at=clock_timestamp()
    FROM candidate c WHERE j.id=c.id
    RETURNING j.id,j.kind,j.resource_id AS "resourceId",
      j.lease_token AS "leaseToken",j.attempts`,
  );
}

// Call inside the same transaction as the business transition when possible.
// false means the caller must roll back its domain writes.
export async function finishPaymentJob(
  tx: Transaction,
  job: PaymentJob,
  delaySeconds?: number,
) {
  if (
    delaySeconds !== undefined &&
    (!Number.isInteger(delaySeconds) ||
      delaySeconds < 1 ||
      delaySeconds > 10800)
  )
    throw new Error('Invalid payment job delay.');
  const result = await tx.execute(sql`UPDATE payment_jobs SET
    state=${delaySeconds === undefined ? 'DONE' : 'QUEUED'},
    attempts=${delaySeconds === undefined ? sql`attempts` : 0},
    available_at=clock_timestamp()+${delaySeconds ?? 0}*interval '1 second',
    lease_token=NULL,lease_expires_at=NULL,failure_code=NULL,updated_at=clock_timestamp()
    WHERE id=${job.id} AND state='RUNNING' AND lease_token=${job.leaseToken}
    AND lease_expires_at>clock_timestamp() RETURNING id`);
  return result.rowCount === 1;
}

// Finish inside the caller's transaction, or throw so its domain writes roll back.
export async function settlePaymentJob(
  tx: Transaction,
  job: PaymentJob,
  delaySeconds?: number,
) {
  if (!(await finishPaymentJob(tx, job, delaySeconds)))
    throw new StalePaymentLease();
}

// Workers always lock the trip before checking their lease.
export const withTripLease = <T>(
  db: Database,
  tripId: string,
  job: PaymentJob,
  work: (
    tx: Transaction,
    trip: Awaited<ReturnType<typeof lockTrip>>,
  ) => Promise<T>,
) =>
  db.transaction(async (tx) => {
    const trip = await lockTrip(tx, tripId);
    await requirePaymentLease(tx, job);
    return work(tx, trip);
  });

export async function failPaymentJob(
  db: Database,
  job: PaymentJob,
  code: 'PROVIDER_UNAVAILABLE' | 'PROCESSING_FAILED',
) {
  const delay = Math.min(900, 5 * 2 ** Math.min(job.attempts, 8));
  await db.execute(sql`UPDATE payment_jobs SET
    state=${job.attempts >= 8 ? 'FAILED' : 'QUEUED'},
    failure_code=${job.attempts >= 8 ? 'RETRY_EXHAUSTED' : code},
    available_at=clock_timestamp()+${delay}*interval '1 second',
    lease_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp()
    WHERE id=${job.id} AND state='RUNNING' AND lease_token=${job.leaseToken}
    AND lease_expires_at>clock_timestamp()`);
}

export const paymentJobHealth = (db: Database) =>
  firstRow<{ pending: number; failed: number; oldestSeconds: number }>(
    db,
    sql`SELECT count(*) FILTER(WHERE state IN ('QUEUED','RUNNING'))::int AS pending,
      count(*) FILTER(WHERE state='FAILED' OR (state='RUNNING' AND attempts>=32))::int AS failed,
      coalesce(extract(epoch FROM clock_timestamp()-min(available_at)
        FILTER(WHERE state IN ('QUEUED','RUNNING'))),0)::int AS "oldestSeconds"
    FROM payment_jobs`,
  );
