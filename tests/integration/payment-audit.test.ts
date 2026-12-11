import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { sql } from '../../packages/db/src/schema';
import { invariantQuery } from '../../scripts/recovery-audit';
import { paymentScenario } from '../support/scenario';

test('runtime can advance payment state but cannot rewrite financial identity or evidence', async () => {
  const f = await paymentScenario();
  const permissions = await f.db.execute(sql`SELECT
      has_column_privilege(current_user,'payment_intents','amount','UPDATE') amount,
      has_column_privilege(current_user,'payment_intents','booking_id','UPDATE') booking,
      has_column_privilege(current_user,'checkout_attempts','intent_id','UPDATE') intent,
      has_column_privilege(current_user,'checkout_attempts','state','UPDATE') checkout_state,
      has_column_privilege(current_user,'provider_payments','id','UPDATE') payment_id,
      has_column_privilege(current_user,'provider_payments','amount','UPDATE') payment_amount,
      has_column_privilege(current_user,'provider_payments','state','UPDATE') payment_state,
      has_column_privilege(current_user,'payment_refunds','payment_id','UPDATE') refund_payment,
      has_column_privilege(current_user,'payment_refunds','amount','UPDATE') refund_amount,
      has_column_privilege(current_user,'payment_refunds','state','UPDATE') refund_state,
      has_column_privilege(current_user,'payment_inbox','payload_hash','UPDATE') evidence,
      has_column_privilege(current_user,'payment_inbox','processed_at','UPDATE') processed,
      has_table_privilege(current_user,'payment_refunds','DELETE') refund_delete`);
  expect(permissions.rows[0]).toEqual({
    amount: false,
    booking: false,
    intent: false,
    checkout_state: true,
    payment_id: false,
    payment_amount: false,
    payment_state: true,
    refund_payment: false,
    refund_amount: false,
    refund_state: true,
    evidence: false,
    processed: true,
    refund_delete: false,
  });
  await expect(
    f.db.execute(
      sql`UPDATE payment_intents SET amount=100 WHERE id=${f.intent}`,
    ),
  ).rejects.toThrow();
  await f.db.execute(
    sql`UPDATE checkout_attempts SET last_checked_at=clock_timestamp() WHERE id=${f.checkout}`,
  );
  expect(
    await f.value`SELECT amount FROM payment_intents WHERE id=${f.intent}`,
  ).toBe(74900);
});

test('independent recovery audit detects missing money, wrong refunds and orphaned recovery work', async () => {
  const f = await paymentScenario();
  const audit = async (): Promise<Record<string, number>> =>
    (await f.owner.query(invariantQuery)).rows[0].value;
  const before = await audit();
  // The fixture deliberately has a READY checkout without queue entries.
  expect(before.checkoutWithoutRecovery).toBeGreaterThan(0);
  // Findings of one kind now, relative to the untouched fixture.
  const change = async (finding: string) =>
    (await audit())[finding] - before[finding];
  await f.run`INSERT INTO payment_jobs(id,kind,resource_id) VALUES(gen_random_uuid(),'RECONCILE',${f.checkout})`;
  expect(await change('checkoutWithoutRecovery')).toBe(-1);
  await f.run`UPDATE bookings SET status='CONFIRMED' WHERE id=${f.booking}`;
  expect(await change('confirmedWithoutMoney')).toBe(1);
  await f.run`INSERT INTO provider_payments(id,checkout_id,intent_id,amount,currency,state,disposition) VALUES(${f.payment.id},${f.checkout},${f.intent},74900,'INR','captured','FULFILLED')`;
  expect(await change('confirmedWithoutMoney')).toBe(0);
  await f.run`UPDATE provider_payments SET disposition='REFUND' WHERE id=${f.payment.id}`;
  expect(await change('compensationWithoutRefund')).toBe(1);
  const refund = randomUUID();
  await f.run`INSERT INTO payment_refunds(id,payment_id,amount) VALUES(${refund},${f.payment.id},100)`;
  expect(await change('refundQuoteMismatch')).toBe(1);
  expect(await change('refundWithoutJob')).toBe(1);
  await f.run`UPDATE payment_refunds SET amount=74900 WHERE id=${refund}`;
  await f.run`INSERT INTO payment_jobs(id,kind,resource_id) VALUES(gen_random_uuid(),'REFUND',${refund})`;
  expect(await change('refundQuoteMismatch')).toBe(0);
  expect(await change('refundWithoutJob')).toBe(0);
});
