import type { Express } from 'express';
import { z } from 'zod';
import { context } from './context';
import { getById, uuid, versionedCommand } from './http';
import { preparePayment } from './payment-prepare';
import { paymentHint, paymentStatus } from './payment-status';

export function paymentRoutes(app: Express) {
  getById(
    app,
    '/api/v1/bookings/:id/payment',
    'BOOKING_NOT_FOUND',
    (id, userId) => {
      const { db, environment } = context();
      return paymentStatus(db, environment, userId, id);
    },
  );
  versionedCommand(
    app,
    'post',
    'checkout',
    z.strictObject({ policyAccepted: z.literal(true) }),
    ({ userId, id, key, version }) => {
      const { db, environment } = context();
      return preparePayment(db, environment, userId, id, key, version);
    },
  );
  const refresh = z.strictObject({ checkoutId: uuid });
  const verify = z.strictObject({
    checkoutId: uuid,
    paymentId: z.string().regex(/^pay_[A-Za-z0-9]{1,40}$/),
    signature: z.string().regex(/^[a-f0-9]{64}$/i),
  });
  for (const [action, schema] of [
    ['refresh', refresh],
    ['verify', verify],
  ] as const)
    app.post(`/api/v1/bookings/:id/payment/${action}`, async (req, res) => {
      const id = uuid.safeParse(req.params.id),
        input = schema.safeParse(req.body);
      if (!id.success || !input.success)
        return res.status(400).json({ code: 'INVALID_REQUEST' });
      const { db, environment } = context(),
        result = await paymentHint(
          db,
          environment,
          res.locals.userId,
          id.data,
          input.data.checkoutId,
          action === 'verify' ? verify.parse(input.data) : undefined,
        );
      return res.status(result.status).json(result.body);
    });
}
