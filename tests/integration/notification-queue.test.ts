import { expect, test } from 'vitest';
import {
  claimBookingNotification,
  enqueueBookingNotification,
  repairConfirmationNotifications,
} from '../../packages/backend/src/notification-queue';
import { paymentScenario, runtimeDatabase } from '../support/scenario';

test('notification intent rolls back, deduplicates and only one worker owns a lease', async () => {
  const f = await paymentScenario(),
    peer = runtimeDatabase();
  await expect(
    f.db.transaction(async (tx) => {
      await enqueueBookingNotification(tx, f.booking, 'CONFIRMED');
      throw new Error('injected rollback');
    }),
  ).rejects.toThrow('injected rollback');
  expect(
    await f.count('booking_notifications', { booking_id: f.booking }),
  ).toBe(0);
  await f.db.transaction(async (tx) => {
    await enqueueBookingNotification(tx, f.booking, 'CONFIRMED');
    await enqueueBookingNotification(tx, f.booking, 'CONFIRMED');
  });
  const claims = await Promise.all([
    claimBookingNotification(f.db, f.booking),
    claimBookingNotification(peer, f.booking),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const first = claims.find(Boolean);
  if (!first) throw new Error('Missing claim');
  await f.run`UPDATE booking_notifications SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=${first.id}`;
  const next = await claimBookingNotification(f.db, f.booking);
  expect(next?.id).toBe(first.id);
  expect(next?.leaseToken).not.toBe(first.leaseToken);
  expect(next?.attempts).toBe(2);
  await expect(
    f.run`UPDATE booking_notifications SET first_attempt_at=clock_timestamp(),request_hash=NULL WHERE id=${first.id}`,
  ).rejects.toMatchObject({ code: '23514' });
});

test('old-worker rollout repair fills one missing intent and preserves skipped historical deliveries', async () => {
  const f = await paymentScenario();
  const repair = () => repairConfirmationNotifications(f.db, f.booking);
  await f.observe(f.payment);
  await f.run`UPDATE booking_notifications SET state='SKIPPED',failure_code='LEGACY_NOT_SCHEDULED' WHERE booking_id=${f.booking}`;
  expect(await repair()).toBe(0);
  await f.run`DELETE FROM booking_notifications WHERE booking_id=${f.booking}`;
  const results = await Promise.all([repair(), repair()]);
  expect(results.reduce<number>((n, value) => n + (value ?? 0), 0)).toBe(1);
  expect(
    await f.rows`SELECT kind,state FROM booking_notifications WHERE booking_id=${f.booking}`,
  ).toEqual([{ kind: 'CONFIRMED', state: 'QUEUED' }]);
});
