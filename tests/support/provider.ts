import { createHmac, randomUUID } from 'node:crypto';

// A synthetic Razorpay test account. Nothing here reaches the real provider.
export const providerConfig = {
  PAYMENTS_ENABLED: 'true',
  RAZORPAY_KEY_ID: 'rzp_test_fixture',
  RAZORPAY_KEY_SECRET: 'synthetic-provider-secret',
  RAZORPAY_WEBHOOK_SECRET: 'synthetic-webhook-secret',
};

export const providerId = (prefix: 'order' | 'pay' | 'rfnd' | 'evt') =>
  `${prefix}_${randomUUID().replaceAll('-', '')}`;

export const sign = (secret: string, bytes: string | Uint8Array) =>
  createHmac('sha256', secret).update(bytes).digest('hex');

// The exact bytes the provider signs and posts for one payment event.
export const paymentEvent = (entity: object, event = 'payment.captured') =>
  Buffer.from(JSON.stringify({ event, payload: { payment: { entity } } }));

// The body of every provider list endpoint.
export const listOf = (...items: unknown[]) => ({ count: items.length, items });
