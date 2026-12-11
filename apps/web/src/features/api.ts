/** What the API explains when it refuses a change. */
export type Problem = { code?: string; detail?: string };

/** Resending the same `key` and `version` safely retries an unknown outcome. */
export type Change = {
  body: unknown;
  method?: 'POST' | 'PATCH';
  key?: string;
  version?: number;
  timeout?: number;
};
export function sendJson(
  path: string,
  { body, method = 'POST', key, version, timeout }: Change,
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (key) headers['Idempotency-Key'] = key;
  if (version !== undefined) headers['If-Match'] = `"${version}"`;
  return fetch(path, {
    method,
    headers,
    body: JSON.stringify(body),
    signal: timeout ? AbortSignal.timeout(timeout) : undefined,
  });
}
