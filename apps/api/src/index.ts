// Official Node HTTP adapter: https://developers.cloudflare.com/workers/tutorials/deploy-an-express-app/
import { httpServerHandler } from 'cloudflare:node';
import { createApp } from '@kwikbus/backend/app';
import { type AppEnvironment, requestContext } from '@kwikbus/backend/context';
import { runMaintenanceJobs } from '@kwikbus/backend/maintenance';
import {
  type GateStore,
  maintenanceDue,
  markWorkPending,
  scheduleNextRun,
} from '@kwikbus/backend/maintenance-gate';
import { runPaymentJobs } from '@kwikbus/backend/payment-worker';
import {
  observeRequest,
  reportFailure,
  requestId,
} from '@kwikbus/backend/telemetry';
import { createDatabase, type Database } from '@kwikbus/db';
import { validateEnvironment } from './environment';

type ApiEnvironment = AppEnvironment & { MAINTENANCE_GATE?: KVNamespace };
const MINUTE_JOBS = '* * * * *';
const DAILY_INVENTORY = '17 21 * * *';

function gateStore(environment: ApiEnvironment): GateStore | null {
  const kv = environment.MAINTENANCE_GATE;
  return kv
    ? {
        get: (key) => kv.get(key),
        put: (key, value) => kv.put(key, value),
        delete: (key) => kv.delete(key),
      }
    : null;
}

// Each invocation owns one short-lived connection and always closes it.
async function withDatabase<T>(
  environment: ApiEnvironment,
  correlationId: string | undefined,
  work: (db: Database) => Promise<T>,
) {
  const database = createDatabase(
    environment.DATABASE_URL,
    environment.CI_DATABASE_PROXY,
    correlationId,
  );
  try {
    return await work(database.db);
  } finally {
    await database.close();
  }
}

// Requests that can create background work: holds and their expiry, checkout and
// payment jobs, webhook intake, cancellations and their refunds and emails.
const workPath = /^\/api\/(v1\/(holds|bookings)|webhooks)(\/|$)/;
// Requests that should also advance their own payment jobs right away.
const paymentPaths: Record<string, RegExp> = {
  GET: /\/bookings\/[^/]+\/payment$/,
  POST: /^\/api\/webhooks\/razorpay$|\/bookings\/[^/]+\/(checkout|payment\/(verify|refresh))$/,
};

const app = createApp();
app.listen(3001);
const handler = httpServerHandler({ port: 3001 });
const handleHttp = handler.fetch;
if (!handleHttp)
  throw new Error('The Cloudflare Node HTTP adapter is unavailable.');

const api = {
  async fetch(
    request: Request<unknown, IncomingRequestCfProperties>,
    environment: ApiEnvironment,
    executionContext: ExecutionContext,
  ) {
    const path = new URL(request.url).pathname;
    if (path === '/api/health/live')
      return handleHttp(request, environment, executionContext);
    try {
      validateEnvironment(environment);
      const response = await withDatabase(environment, requestId(), (db) =>
        requestContext.run({ db, environment }, async () =>
          handleHttp(request, environment, executionContext),
        ),
      );
      if (!response.ok) return response;
      const gate = gateStore(environment);
      if (gate && request.method !== 'GET' && workPath.test(path))
        executionContext.waitUntil(
          // The database commit happened inside the request, before this write.
          markWorkPending(gate).catch(() =>
            reportFailure('maintenance_gate_unavailable'),
          ),
        );
      if (paymentPaths[request.method]?.test(path)) {
        const body = (await response
          .clone()
          .json()
          .catch(() => ({}))) as {
          checkoutId?: unknown;
          jobResourceId?: unknown;
          checkout?: { id?: unknown; checking?: boolean };
        };
        const resourceId =
          body.checkoutId ??
          body.jobResourceId ??
          (body.checkout?.checking ? body.checkout.id : undefined);
        if (
          typeof resourceId === 'string' &&
          /^[0-9a-f-]{36}$/i.test(resourceId)
        )
          executionContext.waitUntil(
            withDatabase(environment, undefined, (db) =>
              runPaymentJobs(db, environment, 3, resourceId),
            ),
          );
      }
      return response;
    } catch {
      reportFailure('worker_dependency_failed');
      return Response.json(
        { code: 'DEPENDENCY_UNAVAILABLE' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
  },
};

export default {
  async scheduled(
    controller: ScheduledController,
    environment: ApiEnvironment,
  ) {
    validateEnvironment(environment);
    const job =
      controller.cron === MINUTE_JOBS
        ? 'expiry'
        : controller.cron === DAILY_INVENTORY
          ? 'inventory'
          : null;
    if (!job) throw new Error('Unknown maintenance schedule.');
    const gate = job === 'expiry' ? gateStore(environment) : null;
    // Ask the gate before opening a connection, so an idle minute never wakes the
    // database. If the gate itself is unavailable, run: correctness over cost.
    if (gate && !(await maintenanceDue(gate).catch(() => true))) return;
    const runId = crypto.randomUUID();
    await withDatabase(environment, runId, async (db) => {
      try {
        await runMaintenanceJobs(
          db,
          job === 'expiry' ? ['expiry', 'payments', 'notifications'] : [job],
          runId,
          environment,
        );
      } finally {
        if (gate)
          await scheduleNextRun(gate, db).catch(() =>
            reportFailure('maintenance_gate_unavailable'),
          );
      }
    });
  },
  fetch: (...args: Parameters<typeof api.fetch>) =>
    observeRequest(args[0], 'api', () => api.fetch(...args)),
};
