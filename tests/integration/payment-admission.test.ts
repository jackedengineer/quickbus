import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { preparePayment } from '../../packages/backend/src/payment-prepare';
import { createTripStops } from '../support/fixtures';
import { providerConfig } from '../support/provider';
import { paymentScenario } from '../support/scenario';

test('independent Workers share a checkout budget across trips without charging idempotent retries', async () => {
  const a = await paymentScenario(),
    b = await paymentScenario(),
    fixtures = [a, b];
  await b.run`UPDATE bookings SET user_id=${a.customer} WHERE id=${b.booking}`;
  for (const f of fixtures) {
    const { pickupStopId, dropStopId } = await createTripStops(f.owner, f.trip);
    await f.run`UPDATE bookings SET pickup_stop_id=${pickupStopId},drop_stop_id=${dropStopId},
      contact_email=(SELECT email FROM "user" WHERE id=bookings.user_id) WHERE id=${f.booking}`;
    await f.run`UPDATE booking_items SET passenger_name='Synthetic payment traveller' WHERE booking_id=${f.booking}`;
    await f.run`UPDATE checkout_attempts SET state='FAILED' WHERE id=${f.checkout}`;
  }
  // Two original attempts plus seven retained failures: one slot remains.
  for (let number = 2; number <= 8; number++)
    await a.run`INSERT INTO checkout_attempts(id,intent_id,number,state) VALUES(gen_random_uuid(),${a.intent},${number},'FAILED')`;
  // Each fixture has its own pool, like an independent Worker.
  const prepare = (index: number, key: string) => {
    const { db, booking } = fixtures[index];
    return preparePayment(db, providerConfig, a.customer, booking, key, 1);
  };
  const keys = [randomUUID(), randomUUID()];
  const result = await Promise.all(keys.map((key, i) => prepare(i, key)));
  expect(result.map((r) => r.status).sort()).toEqual([202, 429]);
  expect(result.find((r) => r.status === 429)?.body.code).toBe(
    'PAYMENT_RATE_LIMIT',
  );
  const winner = result[0].status === 202 ? 0 : 1;
  expect(await prepare(winner, keys[winner])).toEqual(result[winner]);
  // A different HTTP key also resumes the same unresolved checkout at quota.
  expect((await prepare(winner, randomUUID())).body.checkoutId).toBe(
    result[winner].body.checkoutId,
  );
  const intents = fixtures.map((f) => f.intent);
  expect(
    await a.value`SELECT count(*)::int FROM checkout_attempts WHERE intent_id=ANY(${intents}::uuid[])`,
  ).toBe(10);
  await expect(
    a.run`INSERT INTO payment_jobs(id,kind,resource_id,lease_token) VALUES(gen_random_uuid(),'ORDER',gen_random_uuid(),gen_random_uuid())`,
  ).rejects.toMatchObject({ code: '23514' });
});
