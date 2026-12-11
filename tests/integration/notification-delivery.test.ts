import { expect, test } from 'vitest';
import { claimBookingNotification } from '../../packages/backend/src/notification-queue';
import { deliverBookingNotification } from '../../packages/backend/src/notifications';
import { applyPaymentObservation } from '../../packages/backend/src/payment-state';
import { sql } from '../../packages/db/src/schema';
import { claimed, paymentScenario, stubFetch } from '../support/scenario';

const env = {
  DEPLOYMENT_ENV: 'production',
  APP_ORIGIN: 'https://kwikbus.example',
  EMAIL_FROM: 'KwikBus <demo@kwikbus.example>',
  RESEND_API_KEY: 'fixture-sending-key',
};
// A confirmed booking whose email is claimed and ready to send.
async function ready() {
  const f = await paymentScenario();
  await f.run`UPDATE bookings SET contact_email='traveller@kwikbus.test' WHERE id=${f.booking}`;
  await f.observe(f.payment);
  const claimNext = () => claimBookingNotification(f.db, f.booking);
  const claim = await claimed(claimNext());
  return {
    ...f,
    claim,
    claimNext,
    delivery: () =>
      f.row`SELECT state,provider_id FROM booking_notifications WHERE id=${claim.id}`,
  };
}

test('lost provider response retries identical payload/key and records one accepted delivery', async () => {
  const f = await ready();
  const calls: { body: unknown; key: unknown }[] = [];
  stubFetch(async (_url, init) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ body: init.body, key: headers['Idempotency-Key'] });
    if (calls.length === 1) throw Error('lost accepted response');
    return Response.json({ id: 'fixture-message-id' });
  });
  await deliverBookingNotification(f.db, env, f.claim);
  expect(await f.delivery()).toEqual({ state: 'QUEUED', provider_id: null });
  await f.run`UPDATE booking_notifications SET available_at=clock_timestamp() WHERE id=${f.claim.id}`;
  await deliverBookingNotification(f.db, env, await claimed(f.claimNext()));
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(await f.delivery()).toEqual({
    state: 'SENT',
    provider_id: 'fixture-message-id',
  });
  await deliverBookingNotification(f.db, env, f.claim);
  expect(calls).toHaveLength(2);
  expect(await f.claimNext()).toBeUndefined();
});

test('retention expiry and changed message configuration never send again', async () => {
  const f = await ready();
  const send = stubFetch(async () => {
    throw Error('uncertain response');
  });
  await deliverBookingNotification(f.db, env, f.claim);
  expect(send).toHaveBeenCalledTimes(1);
  await f.run`UPDATE booking_notifications SET available_at=clock_timestamp() WHERE id=${f.claim.id}`;
  await deliverBookingNotification(
    f.db,
    { ...env, APP_ORIGIN: 'https://changed.example' },
    await claimed(f.claimNext()),
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    await f.value`SELECT failure_code FROM booking_notifications WHERE id=${f.claim.id}`,
  ).toBe('CONFIGURATION_CHANGED');
  await f.run`UPDATE booking_notifications SET state='QUEUED',available_at=clock_timestamp(),first_attempt_at=clock_timestamp()-interval '24 hours' WHERE id=${f.claim.id}`;
  await deliverBookingNotification(f.db, env, await claimed(f.claimNext()));
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    await f.row`SELECT state,failure_code FROM booking_notifications WHERE id=${f.claim.id}`,
  ).toEqual({ state: 'NEEDS_REVIEW', failure_code: 'DELIVERY_UNCERTAIN' });
});

test('stale lease cannot acknowledge a send and confirmation rollback/duplicates keep one intent', async () => {
  const f = await ready();
  await f.observe(f.payment);
  expect(
    await f.count('booking_notifications', { booking_id: f.booking }),
  ).toBe(1);
  const accepted = () => Response.json({ id: 'accepted-before-stale-fence' });
  stubFetch(async () => {
    await f.run`UPDATE booking_notifications SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=${f.claim.id}`;
    return accepted();
  });
  await deliverBookingNotification(f.db, env, f.claim);
  expect(await f.delivery()).toEqual({ state: 'RUNNING', provider_id: null });
  const replacement = await claimed(f.claimNext());
  stubFetch(accepted);
  await deliverBookingNotification(f.db, env, replacement);
  expect((await f.delivery()).state).toBe('SENT');
  // Same business transaction must roll back both capture and notification writes.
  const rolled = await paymentScenario();
  await expect(
    rolled.db.transaction(async (tx) => {
      await applyPaymentObservation(
        tx,
        rolled.checkout,
        rolled.payment,
        rolled.keyId,
      );
      await tx.execute(sql`SELECT 1/0`);
    }),
  ).rejects.toThrow();
  expect(
    await rolled.count('booking_notifications', {
      booking_id: rolled.booking,
    }),
  ).toBe(0);
});
