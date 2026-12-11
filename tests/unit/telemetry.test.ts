import { expect, onTestFinished, test, vi } from 'vitest';
import {
  observeRequest,
  requestId,
  routeLabel,
  timed,
} from '../../packages/backend/src/telemetry';
import { createDatabase } from '../../packages/db/src/client';

test('parallel traces remain isolated and never log a callback query or raw unknown path', async () => {
  const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => logs.mockRestore());
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      observeRequest(
        new Request(
          `https://kwikbus.test/api/auth/callback/google?code=private-${i}`,
          { headers: { 'X-Request-Id': 'attacker-controlled' } },
        ),
        'web',
        async () => {
          const before = requestId();
          await timed(
            'binding',
            () => new Promise((resolve) => setTimeout(resolve, i)),
          );
          expect(requestId()).toBe(before);
          return new Response('ok');
        },
      ),
    ),
  );
  const ids = responses.map((r) => r.headers.get('X-Request-Id') ?? '');
  expect(new Set(ids).size).toBe(8);
  expect(
    responses.every((r) =>
      r.headers.get('Server-Timing')?.includes('binding;dur='),
    ),
  ).toBe(true);
  const logged = JSON.stringify(logs.mock.calls);
  expect(logged).not.toContain('private-');
  expect(logged).not.toContain('attacker-controlled');
  expect(routeLabel('/email@example.com/token')).toBe('other');
  expect(routeLabel('/api/v1/bookings/secret-id/release')).toBe(
    '/api/v1/bookings/:id/release',
  );
  const downstream = await observeRequest(
    new Request('https://internal/api/v1/trips', {
      headers: { 'X-Request-Id': ids[0] },
    }),
    'api',
    () => new Response('ok'),
  );
  expect(downstream.headers.get('X-Request-Id')).toBe(ids[0]);
});

test('CI transport overrides cannot target a remote or production database', () => {
  for (const target of [
    'postgresql://unused:unused@example.com:55432/quickbus_ci?sslmode=disable',
    'postgresql://unused:unused@127.0.0.1:55432/kwikbus_v0?sslmode=disable',
  ])
    expect(() => createDatabase(target, '127.0.0.1:6543')).toThrow(
      'isolated loopback',
    );
});
