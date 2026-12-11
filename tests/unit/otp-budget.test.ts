import { expect, test } from 'vitest';
import {
  consumeOtpSend,
  OTP_SENDS_PER_ADDRESS,
} from '../../packages/backend/src/otp-budget';
import type { Database } from '../../packages/db/src/client';

const secret = 's'.repeat(32);
function fakeDatabase(counts: number[]) {
  const queries: { queryChunks: unknown[] }[] = [];
  const db = {
    execute: async (query: { queryChunks: unknown[] }) => {
      queries.push(query);
      return { rows: [{ count: counts.shift() }] };
    },
  } as unknown as Database;
  return { db, queries };
}

test('an address may receive its budget of codes and no more', async () => {
  const { db } = fakeDatabase([
    OTP_SENDS_PER_ADDRESS - 1,
    OTP_SENDS_PER_ADDRESS,
    OTP_SENDS_PER_ADDRESS + 1,
  ]);
  expect(await consumeOtpSend(db, secret, 'rider@example.com')).toBe(true);
  expect(await consumeOtpSend(db, secret, 'rider@example.com')).toBe(true);
  expect(await consumeOtpSend(db, secret, 'rider@example.com')).toBe(false);
});

test('the stored key is a keyed hash that ignores case and never contains the address', async () => {
  const { db, queries } = fakeDatabase([1, 1, 1]);
  await consumeOtpSend(db, secret, 'Rider@Example.com ');
  await consumeOtpSend(db, secret, 'rider@example.com');
  await consumeOtpSend(db, 'x'.repeat(32), 'rider@example.com');
  // Interpolated values appear in the query's chunks as bare primitives.
  const params = queries.map((query) =>
    query.queryChunks.filter(
      (c) => typeof c === 'string' || typeof c === 'number',
    ),
  );
  const [key, sameAddress, otherSecret] = params.map((values) =>
    values.find((v) => typeof v === 'string' && v.startsWith('otp-address:')),
  );
  expect(key).toMatch(/^otp-address:[0-9a-f]{64}$/);
  expect(key).toBe(sameAddress);
  expect(otherSecret).not.toBe(key);
  expect(JSON.stringify(params)).not.toContain('example.com');
});
