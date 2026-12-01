import { expect, test } from 'vitest';
import {
  type GateStore,
  maintenanceDue,
  markWorkPending,
  nextRunAt,
  SAFETY_INTERVAL_MS,
  scheduleNextRun,
} from '../../packages/backend/src/maintenance-gate';
import type { Database } from '../../packages/db/src/client';

function memoryStore() {
  const values = new Map<string, string>();
  const store: GateStore = {
    get: async (key) => values.get(key) ?? null,
    put: async (key, value) => {
      values.set(key, value);
    },
    delete: async (key) => {
      values.delete(key);
    },
  };
  return { store, values };
}
const database = (due: number | null | Error) =>
  ({
    execute: async () => {
      if (due instanceof Error) throw due;
      return { rows: [{ due }] };
    },
  }) as unknown as Database;
const now = Date.parse('2026-12-01T12:00:00Z');

test('a fresh gate runs once, then stays closed until due work or the safety pass', async () => {
  const { store } = memoryStore();
  expect(await maintenanceDue(store, now)).toBe(true);
  await scheduleNextRun(store, database(null), now);
  expect(await maintenanceDue(store, now + 60_000)).toBe(false);
  expect(await maintenanceDue(store, now + SAFETY_INTERVAL_MS - 1)).toBe(false);
  expect(await maintenanceDue(store, now + SAFETY_INTERVAL_MS)).toBe(true);
});

test('the next pass is the earliest due work, never later than the safety pass', async () => {
  const { store } = memoryStore();
  const holdExpires = now + 10 * 60_000;
  await scheduleNextRun(store, database(holdExpires), now);
  expect(await maintenanceDue(store, holdExpires - 1)).toBe(false);
  expect(await maintenanceDue(store, holdExpires)).toBe(true);
  expect(nextRunAt(now - 5_000, now)).toBe(now);
  expect(nextRunAt(now + 10 * SAFETY_INTERVAL_MS, now)).toBe(
    now + SAFETY_INTERVAL_MS,
  );
});

test('a request that may create work opens the gate, and a pass closes it', async () => {
  const { store } = memoryStore();
  await scheduleNextRun(store, database(null), now);
  await markWorkPending(store, now + 1_000);
  expect(await maintenanceDue(store, now + 2_000)).toBe(true);
  await scheduleNextRun(store, database(null), now + 60_000);
  expect(await maintenanceDue(store, now + 120_000)).toBe(false);
});

test('a marker written after the pass clears it survives to trigger another pass', async () => {
  const { store } = memoryStore();
  const db = {
    execute: async () => {
      // A producer commits and marks while the pass is reading due work.
      await markWorkPending(store, now + 30_000);
      return { rows: [{ due: null }] };
    },
  } as unknown as Database;
  await scheduleNextRun(store, db, now);
  expect(await maintenanceDue(store, now + 60_000)).toBe(true);
});

test('if due work cannot be read, the gate asks for another pass instead of waiting', async () => {
  const { store } = memoryStore();
  await markWorkPending(store, now);
  await expect(
    scheduleNextRun(store, database(new Error('database unavailable')), now),
  ).rejects.toThrow('database unavailable');
  expect(await maintenanceDue(store, now + 60_000)).toBe(true);
});

test('an unreadable next-run value opens the gate', async () => {
  const { store, values } = memoryStore();
  values.set('next-run-at', 'not a number');
  expect(await maintenanceDue(store, now)).toBe(true);
});
