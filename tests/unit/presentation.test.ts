import { expect, test } from 'vitest';
import {
  dateInIndia,
  day,
  daysLater,
  money,
  time,
} from '../../apps/web/src/features/models';

test('journey presentation preserves Indian midnight and integer-paise fares', () => {
  expect(dateInIndia('2026-10-26T18:29:59.999Z')).toBe('2026-10-26');
  expect(dateInIndia('2026-10-26T18:30:00.000Z')).toBe('2026-10-27');
  expect(dateInIndia(new Date('2026-10-26T18:30:00.000Z'))).toBe('2026-10-27');
  expect(day('2026-10-26')).toBe('Mon, 26 Oct');
  expect(time('2026-10-26T14:30:00.000Z')).toBe('08:00 pm');
  // Counted in Indian calendar days, not in elapsed 24-hour periods.
  const departure = '2026-10-26T17:30:00.000Z';
  expect(daysLater(departure, '2026-10-26T18:29:00.000Z')).toBe(0);
  expect(daysLater(departure, '2026-10-26T18:30:00.000Z')).toBe(1);
  expect(daysLater(departure, '2026-10-27T18:30:00.000Z')).toBe(2);
  expect(
    daysLater('2026-12-31T17:30:00.000Z', '2027-01-01T02:30:00.000Z'),
  ).toBe(1);
  expect(money(1)).toBe('₹0.01');
  expect(money(74900)).toBe('₹749.00');
  expect(money(2500000)).toBe('₹25,000.00');
});
