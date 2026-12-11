import { type Database, firstRow, type Transaction } from '@kwikbus/db';
import { sql } from '@kwikbus/db/schema';
import {
  type PaymentJob,
  settlePaymentJob,
  withTripLease,
} from './payment-jobs';
import { paymentCase } from './payment-state';
import {
  type ProviderRefund,
  type RazorpayEnvironment,
  razorpay,
} from './razorpay';

const refundRecord = (db: Database | Transaction, id: string) =>
  firstRow<{
    id: string;
    paymentId: string;
    amount: number;
    state: string;
    providerId: string | null;
    tripId: string;
    checkoutId: string;
    keyId: string;
  }>(
    db,
    sql`SELECT r.id,r.payment_id AS "paymentId",r.amount,r.state,r.provider_id AS "providerId",
    b.trip_id AS "tripId",p.checkout_id AS "checkoutId",i.key_id AS "keyId"
    FROM payment_refunds r JOIN provider_payments p ON p.id=r.payment_id JOIN payment_intents i ON i.id=p.intent_id
    JOIN bookings b ON b.id=i.booking_id WHERE r.id=${id}`,
  );

export async function executeRefund(
  db: Database,
  env: RazorpayEnvironment,
  job: PaymentJob,
) {
  const api = razorpay(env),
    refund = await refundRecord(db, job.resourceId);
  if (!refund || refund.keyId !== api.keyId)
    throw new Error('Refund configuration mismatch');
  const { id, paymentId, amount, tripId, checkoutId } = refund;
  const needsReview = async (
    tx: Transaction,
    reason: 'REFUND_FAILED' | 'REFUND_UNCERTAIN',
  ) => {
    await tx.execute(
      sql`UPDATE payment_refunds SET state='NEEDS_REVIEW',updated_at=clock_timestamp() WHERE id=${id} AND state<>'PROCESSED'`,
    );
    await paymentCase(tx, `refund:${id}`, reason, checkoutId);
    await settlePaymentJob(tx, job);
  };
  const save = (observation?: ProviderRefund) =>
    withTripLease(db, tripId, job, async (tx) => {
      const current = await refundRecord(tx, id);
      if (current.state === 'PROCESSED') return settlePaymentJob(tx, job);
      if (!observation) {
        await tx.execute(
          sql`UPDATE payment_refunds SET state='UNKNOWN',updated_at=clock_timestamp() WHERE id=${id}`,
        );
        await paymentCase(tx, `refund:${id}`, 'REFUND_UNCERTAIN', checkoutId);
        return settlePaymentJob(tx, job, 60);
      }
      const valid =
        observation.payment_id === paymentId &&
        observation.amount === amount &&
        observation.currency === 'INR' &&
        (!current.providerId || current.providerId === observation.id);
      if (!valid || observation.status === 'failed')
        return needsReview(tx, valid ? 'REFUND_FAILED' : 'REFUND_UNCERTAIN');
      const processed = observation.status === 'processed';
      await tx.execute(
        sql`UPDATE payment_refunds SET provider_id=${observation.id},state=${processed ? 'PROCESSED' : 'PROCESSING'},updated_at=clock_timestamp() WHERE id=${id}`,
      );
      if (processed)
        await tx.execute(
          sql`UPDATE payment_cases SET state='RESOLVED' WHERE case_key=${`refund:${id}`} AND reason='REFUND_UNCERTAIN'`,
        );
      await settlePaymentJob(tx, job, processed ? undefined : 30);
    });
  const [payment, existing] = await Promise.all([
    api.payment(paymentId),
    api.refunds(paymentId),
  ]);
  if (
    existing.length === 1 &&
    existing[0].payment_id === paymentId &&
    existing[0].amount === amount &&
    existing[0].currency === 'INR'
  )
    return save(existing[0]);
  if (
    existing.length > 0 ||
    payment.id !== paymentId ||
    payment.amount !== amount ||
    payment.currency !== 'INR' ||
    !payment.captured ||
    !['captured', 'refunded'].includes(payment.status)
  )
    return withTripLease(db, tripId, job, (tx) =>
      needsReview(tx, 'REFUND_UNCERTAIN'),
    );
  const submit = await withTripLease(db, tripId, job, async (tx) => {
    const current = await refundRecord(tx, id);
    if (current.state !== 'PENDING' || payment.amount_refunded !== 0)
      return false;
    await tx.execute(
      sql`UPDATE payment_refunds SET state='PROCESSING',started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=${id}`,
    );
    return true;
  });
  let observed: ProviderRefund | undefined;
  try {
    if (submit) observed = await api.refund(paymentId, amount, id);
  } catch {
    // Uncertain: the next attempt recovers by reading, never by a second POST.
  }
  await save(observed);
}
