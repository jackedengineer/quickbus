import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { providerId } from '../support/provider';
import { bookingScenario, cleanUpAfterTest } from '../support/scenario';

test('payment identities reject duplicate intents, unresolved checkouts and fulfillment', async () => {
  const { owner, customers, trip } = await bookingScenario();
  const booking = randomUUID(),
    intent = randomUUID(),
    checkout = randomUUID(),
    payment = providerId('pay');
  cleanUpAfterTest(owner, async () => {
    await owner.run`DELETE FROM payment_refunds WHERE payment_id=${payment}`;
    await owner.run`DELETE FROM provider_payments WHERE intent_id=${intent}`;
    await owner.run`DELETE FROM checkout_attempts WHERE intent_id=${intent}`;
    await owner.run`DELETE FROM payment_intents WHERE id=${intent}`;
  });
  const addIntent = (id: string) =>
    owner.run`INSERT INTO payment_intents(id,booking_id,amount,key_id) VALUES(${id},${booking},74900,'rzp_test_fixture')`;
  const addCheckout = (id: string, number: number) =>
    owner.run`INSERT INTO checkout_attempts(id,intent_id,number) VALUES(${id},${intent},${number})`;
  const addFulfillment = (id: string) =>
    owner.run`INSERT INTO provider_payments(id,checkout_id,intent_id,amount,currency,state,disposition) VALUES(${id},${checkout},${intent},74900,'INR','captured','FULFILLED')`;
  const addRefund = () =>
    owner.run`INSERT INTO payment_refunds(id,payment_id,amount) VALUES(${randomUUID()},${payment},74900)`;
  const duplicate = { code: '23505' };

  await owner.run`INSERT INTO bookings(id,trip_id,user_id,reference,total_minor,expires_at) VALUES(${booking},${trip},${customers[0].id},${booking},74900,clock_timestamp()+interval '10 minutes')`;
  await addIntent(intent);
  await expect(addIntent(randomUUID())).rejects.toMatchObject(duplicate);
  await addCheckout(checkout, 1);
  await expect(addCheckout(randomUUID(), 2)).rejects.toMatchObject(duplicate);
  await expect(
    owner.run`UPDATE checkout_attempts SET state='READY' WHERE id=${checkout}`,
  ).rejects.toMatchObject({ code: '23514' });
  await addFulfillment(payment);
  await expect(addFulfillment(providerId('pay'))).rejects.toMatchObject(
    duplicate,
  );
  await addRefund();
  await expect(addRefund()).rejects.toMatchObject(duplicate);
  await owner.run`UPDATE checkout_attempts SET state='FAILED' WHERE id=${checkout}`;
  await addCheckout(randomUUID(), 2);
});
