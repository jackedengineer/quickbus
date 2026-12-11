import type { Express } from 'express';
import { z } from 'zod';
import type { Result } from './commands';

export const uuid = z.uuid();
const versionTag = z
  .string()
  .regex(/^"[1-9][0-9]{0,8}"$/)
  .transform((tag) => Number(tag.slice(1, -1)));

// Read one resource by UUID: 400 when malformed, 404 when nothing is returned.
export function getById(
  app: Express,
  path: string,
  missing: string,
  read: (id: string, userId: string) => Promise<unknown>,
) {
  app.get(path, async (req, res) => {
    const id = uuid.safeParse(req.params.id);
    if (!id.success) return res.status(400).json({ code: 'INVALID_REQUEST' });
    const resource = await read(id.data, res.locals.userId);
    return resource
      ? res.json(resource)
      : res.status(404).json({ code: missing });
  });
}

// An idempotent booking command against the version the customer reviewed: 428
// without If-Match, 400 when the ID, Idempotency-Key, version or body is invalid.
export function versionedCommand<T>(
  app: Express,
  method: 'post' | 'patch',
  action: string,
  body: z.ZodType<T>,
  run: (
    booking: { id: string; key: string; version: number; userId: string },
    input: T,
  ) => Promise<Result>,
  invalid: object = { code: 'INVALID_REQUEST' },
) {
  const command = z.object({ id: uuid, key: uuid, version: versionTag });
  app[method](`/api/v1/bookings/:id/${action}`, async (req, res) => {
    const version = req.get('if-match');
    if (version === undefined)
      return res.status(428).json({ code: 'VERSION_REQUIRED' });
    const booking = command.safeParse({
      id: req.params.id,
      key: req.get('idempotency-key'),
      version,
    });
    const input = body.safeParse(req.body);
    if (!booking.success || !input.success)
      return res.status(400).json(invalid);
    const { userId } = res.locals;
    const result = await run({ ...booking.data, userId }, input.data);
    return res.status(result.status).json(result.body);
  });
}
