import { env } from 'cloudflare:workers';
import { requestId, timed } from '@kwikbus/backend/telemetry';

export async function apiFetch(request: Request): Promise<Response> {
  const bindings = env as unknown as { API: Fetcher };
  const headers = new Headers(request.headers);
  let body: ArrayBuffer | undefined;
  if (['POST', 'PATCH'].includes(request.method) && request.body) {
    // The backend is private, so enforce a byte limit at its only public entry.
    // Checking Content-Length alone would miss streamed/chunked request bodies.
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    const limit =
      request.method === 'POST' &&
      new URL(request.url).pathname === '/api/webhooks/razorpay'
        ? 256 * 1024
        : 16 * 1024;
    // Leaving the loop early also cancels the rest of the upload.
    for await (const chunk of request.body) {
      size += chunk.byteLength;
      if (size > limit)
        return Response.json({ code: 'REQUEST_TOO_LARGE' }, { status: 413 });
      chunks.push(chunk);
    }
    body = await new Blob(chunks).arrayBuffer();
    headers.delete('Content-Length');
  }
  const correlation = requestId();
  if (correlation) headers.set('X-Request-Id', correlation);
  else headers.delete('X-Request-Id');
  return timed('binding', () =>
    bindings.API.fetch(new Request(request, { body, headers })),
  );
}
