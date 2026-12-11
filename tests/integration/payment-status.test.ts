import { expect, test } from 'vitest';
import {
  paymentHint,
  paymentStatus,
} from '../../packages/backend/src/payment-status';
import { providerConfig, sign } from '../support/provider';
import { paymentScenario } from '../support/scenario';

test('owned payment status and signed callback cannot bypass authoritative capture', async () => {
  const f = await paymentScenario();
  const status = (user = f.customer) =>
    paymentStatus(f.db, providerConfig, user, f.booking);
  const signedHint = (orderId: string) =>
    paymentHint(f.db, providerConfig, f.customer, f.booking, f.checkout, {
      paymentId: f.payment.id,
      signature: sign(
        providerConfig.RAZORPAY_KEY_SECRET,
        `${orderId}|${f.payment.id}`,
      ),
    });
  expect(await status(f.stranger)).toBeNull();
  expect(
    (await paymentHint(f.db, providerConfig, f.stranger, f.booking, f.checkout))
      .status,
  ).toBe(404);
  const active = await status();
  expect(active?.checkout?.canOpen).toBe(true);
  expect(active?.checkout?.keyId).toBe(providerConfig.RAZORPAY_KEY_ID);
  await f.enqueue('RECONCILE');
  const checking = await status();
  expect(checking?.checkout).toMatchObject({ checking: true, canOpen: false });
  expect(checking?.checkout?.orderId).toBeUndefined();
  // A successful check schedules its next safety read in the future. A
  // provider failure must continue blocking reopen even during backoff.
  await f.run`UPDATE payment_jobs SET available_at=clock_timestamp()+interval '30 seconds',failure_code='PROVIDER_UNAVAILABLE' WHERE resource_id=${f.checkout}`;
  expect((await status())?.checkout?.canOpen).toBe(false);
  await f.run`UPDATE payment_jobs SET failure_code=NULL WHERE resource_id=${f.checkout}`;
  expect((await status())?.checkout?.canOpen).toBe(true);
  expect((await signedHint('order_forged')).status).toBe(401);
  for (let n = 0; n < 2; n++)
    expect((await signedHint(f.payment.order_id)).status).toBe(202);
  expect(await f.bookingStatus()).toBe('PAYMENT_PENDING');
  expect(await f.count('provider_payments', { intent_id: f.intent })).toBe(0);
  await f.run`UPDATE bookings SET expires_at=clock_timestamp()+interval '89 seconds' WHERE id=${f.booking}`;
  const late = await status();
  expect(late?.checkout?.canOpen).toBe(false);
  expect(late?.checkout?.keyId).toBeUndefined();
});
