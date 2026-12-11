import { expect, test } from 'vitest';
import {
  claimPaymentJob,
  finishPaymentJob,
} from '../../packages/backend/src/payment-jobs';
import { createCheckoutOrder } from '../../packages/backend/src/payment-orders';
import { reconcileCheckout } from '../../packages/backend/src/payment-reconcile';
import type {
  ProviderOrder,
  ProviderPayment,
} from '../../packages/backend/src/razorpay';
import { listOf, providerConfig } from '../support/provider';
import {
  claimed,
  type PaymentScenario,
  paymentScenario,
  stubFetch,
} from '../support/scenario';

const checkoutState = (f: PaymentScenario) =>
  f.row`SELECT state,order_id FROM checkout_attempts WHERE id=${f.checkout}`;
const openCases = (f: PaymentScenario) =>
  f.count('payment_cases', { checkout_id: f.checkout });

test('lost order-create response is reconciled without a second POST or network under trip lock', async () => {
  const f = await paymentScenario();
  await f.run`UPDATE checkout_attempts SET state='PENDING',order_id=NULL WHERE id=${f.checkout}`;
  await f.enqueue('ORDER');
  const job = await claimed(claimPaymentJob(f.db));
  let posts = 0;
  const order = { ...f.order('created'), amount_paid: null, attempts: 0 };
  stubFetch(async (url, init) => {
    await f.requireTripUnlocked();
    if (init.method === 'POST') {
      posts++;
      throw new Error('injected lost response after provider accepted');
    }
    if (url.includes('/payments')) return Response.json(listOf());
    return Response.json(url.includes('/orders?') ? listOf(order) : order);
  });
  await createCheckoutOrder(f.db, providerConfig, job);
  expect(posts).toBe(1);
  expect((await checkoutState(f)).state).toBe('UNKNOWN');
  await f.enqueue('RECONCILE');
  const recovery = await claimed(claimPaymentJob(f.db));
  await reconcileCheckout(f.db, providerConfig, recovery);
  expect(posts).toBe(1);
  expect(await checkoutState(f)).toEqual({
    state: 'READY',
    order_id: f.payment.order_id,
  });
});

test('an expired order worker never creates again and empty receipt lookup stays UNKNOWN', async () => {
  const f = await paymentScenario();
  await f.run`UPDATE checkout_attempts SET state='CREATING',order_id=NULL,started_at=clock_timestamp()-interval '2 minutes' WHERE id=${f.checkout}`;
  await f.enqueue('ORDER');
  const job = await claimed(claimPaymentJob(f.db));
  const fetcher = stubFetch(() => Response.json(listOf()));
  await createCheckoutOrder(f.db, providerConfig, job);
  expect(fetcher).not.toHaveBeenCalled();
  await f.enqueue('RECONCILE');
  const recovery = await claimed(claimPaymentJob(f.db));
  await reconcileCheckout(f.db, providerConfig, recovery);
  expect(fetcher.mock.calls).toHaveLength(1);
  expect(await checkoutState(f)).toEqual({ state: 'UNKNOWN', order_id: null });
  expect(await openCases(f)).toBe(1);
  expect(await f.db.transaction((tx) => finishPaymentJob(tx, job))).toBe(false);
});

async function endBooking(f: PaymentScenario) {
  await f.run`UPDATE bookings SET status='CANCELLED' WHERE id=${f.booking}`;
  await f.run`DELETE FROM seat_allocations WHERE booking_id=${f.booking}`;
}
// Runs one reconcile pass while the provider reports this order and these
// payments. Returns the job's state and its delay until the next read.
async function reconcileOnce(
  f: PaymentScenario,
  status: ProviderOrder['status'],
  ...payments: ProviderPayment[]
) {
  stubFetch((url) =>
    Response.json(
      url.endsWith('/payments') ? listOf(...payments) : f.order(status),
    ),
  );
  await f.enqueue('RECONCILE');
  const job = await claimed(claimPaymentJob(f.db, f.checkout));
  await reconcileCheckout(f.db, providerConfig, job);
  return f.row`SELECT state,extract(epoch FROM available_at-clock_timestamp())::int seconds FROM payment_jobs WHERE id=${job.id}`;
}
// The fixture's payment before any money was captured.
const uncaptured = (f: PaymentScenario, status: ProviderPayment['status']) => ({
  ...f.payment,
  status,
  captured: false,
});
async function pastSafetyWindow(f: PaymentScenario) {
  await f.run`UPDATE checkout_attempts SET created_at=clock_timestamp()-interval '31 days' WHERE id=${f.checkout}`;
  await f.run`UPDATE payment_jobs SET available_at=clock_timestamp() WHERE resource_id=${f.checkout}`;
}

test.each([
  ['was never paid', 'created', []],
  ['has only failed payments', 'attempted', ['failed']],
] as const)(
  'an ended booking whose order %s backs off hourly and finishes its window with no case',
  async (_, orderStatus, paymentStatuses) => {
    const f = await paymentScenario();
    await endBooking(f);
    const payments = paymentStatuses.map((status) => uncaptured(f, status));
    const { seconds } = await reconcileOnce(f, orderStatus, ...payments);
    expect(seconds).toBeGreaterThan(3500);
    await pastSafetyWindow(f);
    const { state } = await reconcileOnce(f, orderStatus, ...payments);
    expect(state).toBe('DONE');
    expect(await openCases(f)).toBe(0);
  },
);

test('a live booking keeps the 30-second poll while the customer can still pay', async () => {
  const f = await paymentScenario();
  const { seconds } = await reconcileOnce(f, 'created');
  expect(seconds).toBeLessThanOrEqual(30);
});

test('an authorized payment on an ended booking keeps polling and opens a case at the window', async () => {
  const f = await paymentScenario();
  await endBooking(f);
  const payment = uncaptured(f, 'authorized');
  const { seconds } = await reconcileOnce(f, 'attempted', payment);
  expect(seconds).toBeLessThanOrEqual(30);
  await pastSafetyWindow(f);
  await reconcileOnce(f, 'attempted', payment);
  expect(await openCases(f)).toBe(1);
});

test('an unresolved payment older than an hour backs off to hourly polling', async () => {
  const f = await paymentScenario();
  await endBooking(f);
  await f.run`UPDATE checkout_attempts SET created_at=clock_timestamp()-interval '2 hours' WHERE id=${f.checkout}`;
  const payment = uncaptured(f, 'authorized');
  const { seconds } = await reconcileOnce(f, 'attempted', payment);
  expect(seconds).toBeGreaterThan(3500);
  expect(seconds).toBeLessThanOrEqual(3600);
});

test('settled orders back off and finish the safety window without false ambiguity alerts', async () => {
  const f = await paymentScenario();
  const { seconds } = await reconcileOnce(f, 'paid', f.payment);
  expect(seconds).toBeGreaterThan(3500);
  await pastSafetyWindow(f);
  const { state } = await reconcileOnce(f, 'paid', f.payment);
  expect(state).toBe('DONE');
  expect(await openCases(f)).toBe(0);
});
