import { expect, test } from 'vitest';
import { reservationReview } from '../../packages/backend/src/reservation-details';
import { paymentScenario } from '../support/scenario';

test('confirmation history is server-derived and private to the booking owner', async () => {
  const f = await paymentScenario();
  const review = (user = f.customer, booking = f.booking) =>
    reservationReview(f.db, user, booking);
  expect((await review())?.wasConfirmed).toBe(false);
  await f.observe(f.payment);
  const confirmed = await review();
  expect(confirmed?.status).toBe('CONFIRMED');
  expect(confirmed?.wasConfirmed).toBe(true);
  expect(await review(f.stranger)).toBeNull();
  expect(await review(f.customer, crypto.randomUUID())).toBeNull();
});
