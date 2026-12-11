import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  claimPaymentJob,
  enqueuePaymentJob,
  failPaymentJob,
  finishPaymentJob,
} from '../../packages/backend/src/payment-jobs';
import {
  claimed,
  cleanUpAfterTest,
  ownerClient,
  runtimeDatabase,
} from '../support/scenario';

test('payment outbox rolls back, claims once, and fences stale completion', async () => {
  const owner = await ownerClient(),
    a = runtimeDatabase(),
    b = runtimeDatabase();
  const resource = randomUUID(),
    rolledBack = randomUUID();
  cleanUpAfterTest(
    owner,
    () =>
      owner.run`DELETE FROM payment_jobs WHERE resource_id=ANY(${[resource, rolledBack]}::uuid[])`,
  );
  await expect(
    a.transaction(async (tx) => {
      await enqueuePaymentJob(tx, 'ORDER', rolledBack);
      throw new Error('injected rollback');
    }),
  ).rejects.toThrow('injected rollback');
  expect(await owner.count('payment_jobs', { resource_id: rolledBack })).toBe(
    0,
  );
  await a.transaction(async (tx) => {
    await enqueuePaymentJob(tx, 'ORDER', resource);
    await enqueuePaymentJob(tx, 'ORDER', resource);
  });
  expect(await claimPaymentJob(a, rolledBack)).toBeUndefined();
  const claims = await Promise.all([
    claimPaymentJob(a, resource),
    claimPaymentJob(b, resource),
  ]);
  const job = claims.find((j) => j?.resourceId === resource);
  expect(job).toBeDefined();
  expect(claims.filter((j) => j?.resourceId === resource)).toHaveLength(1);
  if (!job) throw new Error('Missing claim');
  await owner.run`UPDATE payment_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=${job.id}`;
  expect(await a.transaction((tx) => finishPaymentJob(tx, job))).toBe(false);
  const replacement = await claimed(claimPaymentJob(b, resource));
  expect(replacement.id).toBe(job.id);
  expect(replacement.leaseToken).not.toBe(job.leaseToken);
  await failPaymentJob(a, job, 'PROCESSING_FAILED');
  expect(await b.transaction((tx) => finishPaymentJob(tx, replacement))).toBe(
    true,
  );
  expect(
    await owner.row`SELECT state,attempts,lease_token FROM payment_jobs WHERE id=${job.id}`,
  ).toEqual({ state: 'DONE', attempts: 2, lease_token: null });
});
