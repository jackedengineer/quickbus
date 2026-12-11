import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import {
  ProviderUnavailable,
  razorpay,
  verifySignature,
} from '../../packages/backend/src/razorpay';
import { listOf, providerConfig, sign } from '../support/provider';

const api = razorpay(providerConfig);
const receipt = randomUUID();
const order = {
  id: 'order_fixture',
  receipt,
  amount: 74900,
  currency: 'INR',
  status: 'created',
  amount_paid: 0,
  amount_due: 74900,
  attempts: 0,
  notes: {},
};
const createOrder = () => api.createOrder(receipt, 74900);
const mockFetch = () => vi.spyOn(globalThis, 'fetch');
afterEach(() => vi.restoreAllMocks());

test('rejects live credentials and forged, malformed or mutated signatures', () => {
  expect(() =>
    razorpay({ ...providerConfig, RAZORPAY_KEY_ID: 'rzp_live_fixture' }),
  ).toThrow();
  const secret = providerConfig.RAZORPAY_KEY_SECRET,
    raw = '{"event":"payment.captured"}',
    signature = sign(secret, raw);
  expect(verifySignature(secret, raw, signature)).toBe(true);
  expect(verifySignature(secret, `${raw} `, signature)).toBe(false);
  expect(verifySignature(secret, raw, '00')).toBe(false);
});

test('a lost create response is ambiguous and never automatically retried', async () => {
  const fetcher = mockFetch().mockRejectedValue(new Error('socket failed'));
  await expect(createOrder()).rejects.toBeInstanceOf(ProviderUnavailable);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('a null receipt is a valid order, and only a readable mismatch reports the shape phase', async () => {
  mockFetch()
    .mockResolvedValueOnce(Response.json({ ...order, receipt: null }))
    .mockResolvedValueOnce(Response.json({ id: 'order_bad' }))
    .mockResolvedValueOnce(new Response('not json'));
  const read = () => api.order('order_fixture');
  await expect(read()).resolves.toMatchObject({ receipt: null });
  await expect(read()).rejects.toMatchObject({ phase: 'shape' });
  await expect(read()).rejects.toMatchObject({ phase: 'parse' });
});

test('Workers-compatible manual redirects never forward provider credentials', async () => {
  const fetcher = mockFetch().mockResolvedValue(
    new Response(null, {
      status: 302,
      headers: { Location: 'https://untrusted.invalid/' },
    }),
  );
  await expect(createOrder()).rejects.toMatchObject({
    httpStatus: 302,
    phase: 'http',
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][1]?.redirect).toBe('manual');
});

test('receipt lookup filters exact matches and follows pagination', async () => {
  const other = { ...order, receipt: `${receipt}x` },
    match = { ...order, amount_paid: null };
  const fetcher = mockFetch()
    .mockResolvedValueOnce(Response.json(listOf(...Array(100).fill(other))))
    .mockResolvedValueOnce(Response.json(listOf(match)));
  expect(await api.findOrders(receipt)).toEqual([match]);
  expect(fetcher.mock.calls[1][0]).toContain('skip=100');
});

test('refund replay uses the same key and exact body; provider PII is stripped', async () => {
  const refund = {
    id: 'rfnd_fixture',
    payment_id: 'pay_fixture',
    amount: 74900,
    currency: 'INR',
    status: 'processed',
  };
  const fetcher = mockFetch().mockImplementation(async () =>
    Response.json({ ...refund, contact: 'private' }),
  );
  const key = randomUUID();
  expect(await api.refund('pay_fixture', 74900, key)).toEqual(refund);
  await api.refund('pay_fixture', 74900, key);
  const [first, replay] = fetcher.mock.calls.map(([, init]) => init);
  expect(first?.body).toBe(replay?.body);
  expect(replay?.headers).toHaveProperty('X-Refund-Idempotency', key);
});

test('malformed and oversized successful responses remain ambiguous', async () => {
  mockFetch()
    .mockResolvedValueOnce(Response.json({ id: 'order_bad' }))
    .mockResolvedValueOnce(new Response(' '.repeat(262145)));
  await expect(createOrder()).rejects.toBeInstanceOf(ProviderUnavailable);
  await expect(createOrder()).rejects.toBeInstanceOf(ProviderUnavailable);
});
