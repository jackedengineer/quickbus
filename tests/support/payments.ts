import { randomUUID } from 'node:crypto';
import { holdSeats } from '../../packages/backend/src/booking';
import type { ProviderPayment } from '../../packages/backend/src/razorpay';
import { createDatabase } from '../../packages/db/src/client';
import {
  cleanupFixtures,
  createCustomers,
  createTrip,
  fixtureClient,
  holdInput,
} from './fixtures';
import { providerConfig, providerId } from './provider';

export async function paymentFixture() {
  const owner = await fixtureClient(),
    users = await createCustomers(owner, 2),
    trip = await createTrip(owner, ['1A']);
  const runtime = createDatabase(
    process.env.DATABASE_URL ?? '',
    process.env.CI_DATABASE_PROXY,
  );
  const held = await holdSeats(
    runtime.db,
    users[0].id,
    randomUUID(),
    holdInput(trip),
  );
  if (held.status !== 201) throw new Error('Payment fixture hold failed');
  const booking = String(held.body.id),
    intent = randomUUID(),
    checkout = randomUUID();
  const keyId = providerConfig.RAZORPAY_KEY_ID;
  const payment: ProviderPayment = {
    id: providerId('pay'),
    order_id: providerId('order'),
    amount: 74900,
    currency: 'INR',
    status: 'captured',
    captured: true,
    amount_refunded: 0,
  };
  await owner.run`UPDATE bookings SET status='PAYMENT_PENDING' WHERE id=${booking}`;
  await owner.run`INSERT INTO payment_intents(id,booking_id,amount,key_id) VALUES(${intent},${booking},74900,${keyId})`;
  await owner.run`INSERT INTO checkout_attempts(id,intent_id,number,state,order_id) VALUES(${checkout},${intent},1,'READY',${payment.order_id})`;
  return {
    owner,
    users,
    trip,
    runtime,
    booking,
    intent,
    checkout,
    payment,
    keyId,
    async close() {
      // A test that failed inside its own transaction must not block cleanup.
      await owner.query('ROLLBACK');
      await owner.run`DELETE FROM payment_jobs WHERE resource_id IN(SELECT id FROM checkout_attempts WHERE intent_id=${intent})
        OR resource_id IN(SELECT r.id FROM payment_refunds r JOIN provider_payments p ON p.id=r.payment_id WHERE p.intent_id=${intent})`;
      await owner.run`DELETE FROM payment_cases WHERE checkout_id IN(SELECT id FROM checkout_attempts WHERE intent_id=${intent})`;
      await owner.run`DELETE FROM payment_refunds WHERE payment_id IN(SELECT id FROM provider_payments WHERE intent_id=${intent})`;
      await owner.run`DELETE FROM provider_payments WHERE intent_id=${intent}`;
      await owner.run`DELETE FROM checkout_attempts WHERE intent_id=${intent}`;
      await owner.run`DELETE FROM payment_intents WHERE id=${intent}`;
      await cleanupFixtures(
        owner,
        [trip],
        users.map((u) => u.id),
      );
      await runtime.close();
      await owner.end();
    },
  };
}
