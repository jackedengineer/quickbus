import { expect, test } from 'vitest';
import { healthAccessAllowed } from '../../packages/backend/src/health-access';

test('production health reports require the exact bearer token', () => {
  const token = 'a'.repeat(32);
  const allowed = (authorization?: string) =>
    healthAccessAllowed(
      { DEPLOYMENT_ENV: 'production', HEALTH_TOKEN: token },
      authorization,
    );
  expect(allowed(`Bearer ${token}`)).toBe(true);
  expect(allowed(undefined)).toBe(false);
  expect(allowed('')).toBe(false);
  expect(allowed(`Bearer ${'b'.repeat(32)}`)).toBe(false);
  expect(allowed(`Bearer ${'a'.repeat(31)}`)).toBe(false);
  expect(allowed(token)).toBe(false);
  expect(allowed(`Basic ${token}`)).toBe(false);
});

test('production fails closed without a configured token; other environments stay open', () => {
  const allowed = (DEPLOYMENT_ENV: string, authorization?: string) =>
    healthAccessAllowed({ DEPLOYMENT_ENV }, authorization);
  expect(allowed('production', 'Bearer anything')).toBe(false);
  expect(allowed('local')).toBe(true);
  expect(allowed('development')).toBe(true);
});
