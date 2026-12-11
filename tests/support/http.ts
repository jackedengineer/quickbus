import { randomUUID } from 'node:crypto';

export const appOrigin = process.env.APP_ORIGIN ?? 'http://localhost:3000';
// Two API Worker instances share one database, for cross-instance races.
export const workers = ['http://localhost:8787', 'http://localhost:8788'];

type Mutation = {
  method?: string;
  origin?: string;
  cookie?: string;
  key?: string;
  version?: number;
  body?: unknown;
};
// One JSON mutation as a browser sends it. Only what a test passes is sent, so
// leaving out the cookie, key or version exercises that rejection.
export const send = (
  url: string,
  { method = 'POST', origin = appOrigin, ...sent }: Mutation,
) =>
  fetch(url, {
    method,
    headers: {
      Origin: origin,
      ...(sent.cookie && { Cookie: sent.cookie }),
      ...(sent.key && { 'Idempotency-Key': sent.key }),
      ...(sent.version && { 'If-Match': `"${sent.version}"` }),
      ...(sent.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: JSON.stringify(sent.body),
  });

// A new command each time, unless the test repeats its key.
export const requestHold = (
  api: string,
  cookie: string,
  body: unknown,
  key = randomUUID(),
) => send(`${api}/api/v1/holds`, { cookie, key, body });

// Fires a cron trigger on the first Worker; spaces in `cron` are written as +.
export const runSchedule = (cron: string) =>
  fetch(`${workers[0]}/cdn-cgi/local/scheduled?cron=${cron}&format=json`);
