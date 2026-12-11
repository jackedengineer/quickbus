import type { Express } from 'express';
import { z } from 'zod';
import { cancelCustomerBooking, cancellationPreview } from './cancellation';
import { context } from './context';
import { getById, versionedCommand } from './http';

export function cancellationRoutes(app: Express) {
  getById(
    app,
    '/api/v1/bookings/:id/cancellation',
    'BOOKING_NOT_FOUND',
    (id, userId) => cancellationPreview(context().db, userId, id),
  );
  versionedCommand(
    app,
    'post',
    'cancel',
    z.strictObject({ policyVersion: z.literal(1) }),
    ({ userId, id, key, version }) =>
      cancelCustomerBooking(context().db, userId, id, key, version),
  );
}
