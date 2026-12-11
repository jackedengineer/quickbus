import { expect, test } from 'vitest';
import { bookingScenario } from '../support/scenario';

test('simultaneous Start SSR requests isolate customers and forward session renewal cookies', async () => {
  const { owner, customers } = await bookingScenario({
    customers: 2,
    trips: 0,
  });
  const ids = customers.map((c) => c.id);
  await owner.run`UPDATE session SET expires_at=now()+interval '12 hours', updated_at=now()-interval '6 days' WHERE user_id=ANY(${ids}::text[])`;
  const pages = await Promise.all(
    customers.map((c) =>
      fetch('http://localhost:3000/', { headers: { Cookie: c.cookie } }),
    ),
  );
  for (const [i, page] of pages.entries()) {
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toContain('private');
    const renewed = page.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('better-auth.session_token='));
    // Assert booleans so credentials cannot appear in a failed diff.
    expect(Boolean(renewed)).toBe(true);
    expect(Boolean(renewed?.includes('HttpOnly'))).toBe(true);
    expect(Boolean(renewed?.includes('SameSite=Lax'))).toBe(true);
    const html = await page.text();
    expect(html.includes(ids[i])).toBe(true);
    expect(html.includes(ids[1 - i])).toBe(false);
  }
});
