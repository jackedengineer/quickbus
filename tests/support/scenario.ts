import { randomUUID } from 'node:crypto';
import { onTestFinished, vi } from 'vitest';
import { receivePaymentWebhook } from '../../packages/backend/src/payment-inbox';
import {
  enqueuePaymentJob,
  type JobKind,
} from '../../packages/backend/src/payment-jobs';
import { applyPaymentObservation } from '../../packages/backend/src/payment-state';
import type {
  ProviderOrder,
  ProviderPayment,
} from '../../packages/backend/src/razorpay';
import { createDatabase, type Database } from '../../packages/db/src/client';
import {
  cleanupFixtures,
  createCustomers,
  createTrip,
  fixtureClient,
  type OwnerClient,
} from './fixtures';
import { paymentFixture } from './payments';
import { listOf, providerConfig, providerId, sign } from './provider';

// Whatever these helpers open, create or stub is undone when the calling test
// ends, whether it passed or failed, in reverse order.

export async function ownerClient() {
  const owner = await fixtureClient();
  onTestFinished(() => owner.end());
  return owner;
}

// Removes a test's own rows when it ends. The rollback comes first because a
// test that failed inside its own transaction must not block its cleanup.
export function cleanUpAfterTest(
  owner: OwnerClient,
  cleanUp: () => Promise<unknown>,
) {
  onTestFinished(async () => {
    await owner.query('ROLLBACK');
    await cleanUp();
  });
}

// The application's own restricted role, on a connection of its own.
export function runtimeDatabase(url = process.env.DATABASE_URL ?? '') {
  const runtime = createDatabase(url, process.env.CI_DATABASE_PROXY);
  onTestFinished(() => runtime.close());
  return runtime.db;
}

export async function bookingScenario({
  customers: customerCount = 1,
  trips: tripCount = 1,
  seats = ['1A', '1B', '1C'],
} = {}) {
  const owner = await ownerClient(),
    customers = await createCustomers(owner, customerCount),
    trips: string[] = [];
  cleanUpAfterTest(owner, () =>
    cleanupFixtures(
      owner,
      trips,
      customers.map((c) => c.id),
    ),
  );
  for (let n = 0; n < tripCount; n++)
    trips.push(await createTrip(owner, seats));
  return { owner, customers, trips, trip: trips[0] };
}

// A held booking with one READY checkout, plus the steps most payment tests take.
// `db` is the application's role; run, row, rows, value and count use the owner's.
export async function paymentScenario() {
  const f = await paymentFixture();
  onTestFinished(f.close);
  const { run, row, rows, value, count } = f.owner;
  return {
    ...f,
    ...{ run, row, rows, value, count },
    db: f.runtime.db,
    customer: f.users[0].id,
    stranger: f.users[1].id,
    bookingStatus: () =>
      value`SELECT status FROM bookings WHERE id=${f.booking}`,
    // Applies one provider read in its own transaction, as every worker does.
    observe: (
      payment: ProviderPayment,
      checkout = f.checkout,
      db = f.runtime.db,
    ) =>
      db.transaction((tx) =>
        applyPaymentObservation(tx, checkout, payment, f.keyId),
      ),
    enqueue: (kind: JobKind) =>
      f.runtime.db.transaction((tx) => enqueuePaymentJob(tx, kind, f.checkout)),
    // This checkout's order as the provider reports it.
    order: (status: ProviderOrder['status']) => ({
      id: f.payment.order_id,
      receipt: f.checkout,
      amount: 74900,
      currency: 'INR',
      status,
      amount_paid: status === 'paid' ? 74900 : 0,
      amount_due: status === 'paid' ? 0 : 74900,
      attempts: 1,
    }),
    // Fails if the runtime holds the trip lock while it is calling the provider:
    // this separate owner connection does not wait for it.
    requireTripUnlocked: () =>
      run`SELECT id FROM trips WHERE id=${f.trip} FOR UPDATE NOWAIT`,
  };
}
export type PaymentScenario = Awaited<ReturnType<typeof paymentScenario>>;

// A queue claim the test expects to be due.
export async function claimed<T>(claim: Promise<T | undefined>) {
  const job = await claim;
  if (!job) throw new Error('Nothing was due to claim');
  return job;
}

export function stubFetch(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const fetcher = vi.fn(respond);
  vi.stubGlobal('fetch', fetcher);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return fetcher;
}

// The provider accepts the refund but its response never arrives. Later reads
// show the accepted refund, so recovery has no reason to POST again.
export function loseRefundResponse(f: PaymentScenario) {
  const posts: { key: string; body: unknown }[] = [];
  const refund = {
    id: providerId('rfnd'),
    payment_id: f.payment.id,
    amount: 74900,
    currency: 'INR',
    status: 'processed',
  };
  stubFetch(async (url, init) => {
    await f.requireTripUnlocked();
    if (init.method === 'POST') {
      const headers = init.headers as Record<string, string>;
      posts.push({
        key: headers['X-Refund-Idempotency'],
        body: JSON.parse(String(init.body)),
      });
      throw new Error('injected lost refund response');
    }
    if (url.endsWith('/refunds'))
      return Response.json(posts.length ? listOf(refund) : listOf());
    return Response.json({
      ...f.payment,
      amount_refunded: posts.length ? 74900 : 0,
    });
  });
  return { posts, refund };
}

// Delivers `raw` as one provider event. Pass other `signedBytes` to tamper.
export const receiveWebhook = (
  db: Database,
  eventId: string,
  raw: Uint8Array,
  signedBytes = raw,
) =>
  receivePaymentWebhook(
    db,
    providerConfig,
    raw,
    eventId,
    sign(providerConfig.RAZORPAY_WEBHOOK_SECRET, signedBytes),
  );

export function deleteWebhooksAfterTest(owner: OwnerClient, events: string[]) {
  cleanUpAfterTest(owner, async () => {
    await owner.run`DELETE FROM payment_jobs WHERE resource_id IN(SELECT id FROM payment_inbox WHERE event_id=ANY(${events}::text[]))`;
    await owner.run`DELETE FROM payment_inbox WHERE event_id=ANY(${events}::text[])`;
    await owner.run`DELETE FROM payment_cases WHERE case_key=ANY(${events.map((id) => `event:${id}`)}::text[])`;
  });
}

// Makes inserts into `table` raise while `condition` holds, until the returned
// repair runs. Scope the condition to this test's rows, so that every other
// write still succeeds while this one fails.
export async function failInserts(
  owner: OwnerClient,
  table: string,
  condition: string,
  errcode = 'P0001',
) {
  const name = `fixture_fault_${randomUUID().replaceAll('-', '')}`;
  // Cascades to the trigger.
  const repair = () => owner.query(`DROP FUNCTION IF EXISTS ${name}() CASCADE`);
  cleanUpAfterTest(owner, repair);
  await owner.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF ${condition} THEN RAISE EXCEPTION 'injected fixture fault' USING ERRCODE='${errcode}'; END IF;
    RETURN NEW; END $$`);
  await owner.query(
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`,
  );
  return repair;
}
