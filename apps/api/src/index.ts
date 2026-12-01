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
import { createDatabase } from '@kwikbus/db';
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

// Requests that can create background work: holds and their expiry, checkout and
// payment jobs, webhook intake, cancellations and their refunds and emails.
const producesWork = (request: Request, response: Response) =>
  response.ok &&
  request.method !== 'GET' &&
  /^\/api\/(v1\/(holds|bookings)|webhooks)(\/|$)/.test(
    new URL(request.url).pathname,
  );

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
    if (new URL(request.url).pathname === '/api/health/live') {
      return handleHttp(request, environment, executionContext);
    }
    let database: ReturnType<typeof createDatabase> | undefined;
    try {
      validateEnvironment(environment);
      database = createDatabase(
        environment.DATABASE_URL,
        environment.CI_DATABASE_PROXY,
        requestId(),
      );
      const response = await requestContext.run(
        { db: database.db, environment },
        () => handleHttp(request, environment, executionContext),
      );
      const gate = gateStore(environment);
      if (gate && producesWork(request, response))
        executionContext.waitUntil(
          // The database commit happened inside the request, before this write.
          markWorkPending(gate).catch(() =>
            reportFailure('maintenance_gate_unavailable'),
          ),
        );
      if (
        response.ok &&
        ((request.method === 'GET' &&
          /\/bookings\/[^/]+\/payment$/.test(new URL(request.url).pathname)) ||
          (request.method === 'POST' &&
            (new URL(request.url).pathname === '/api/webhooks/razorpay' ||
              /\/bookings\/[^/]+\/(checkout|payment\/(verify|refresh))$/.test(
                new URL(request.url).pathname,
              ))))
      ) {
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
            (async () => {
              const workerDb = createDatabase(
                environment.DATABASE_URL,
                environment.CI_DATABASE_PROXY,
              );
              try {
                await runPaymentJobs(workerDb.db, environment, 3, resourceId);
              } finally {
                await workerDb.close();
              }
            })(),
          );
      }
      return response;
    } catch {
      reportFailure('worker_dependency_failed');
      return Response.json(
        { code: 'DEPENDENCY_UNAVAILABLE' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    } finally {
      await database?.close();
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
    const database = createDatabase(
      environment.DATABASE_URL,
      environment.CI_DATABASE_PROXY,
      runId,
    );
    try {
      await runMaintenanceJobs(
        database.db,
        job === 'expiry' ? ['expiry', 'payments', 'notifications'] : [job],
        runId,
        environment,
      );
    } finally {
      if (gate)
        await scheduleNextRun(gate, database.db).catch(() =>
          reportFailure('maintenance_gate_unavailable'),
        );
      await database.close();
    }
  },
  fetch: (...args: Parameters<typeof api.fetch>) =>
    observeRequest(args[0], 'api', () => api.fetch(...args)),
};
