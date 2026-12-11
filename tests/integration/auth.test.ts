import { expect, test } from 'vitest';
import { send, workers } from '../support/http';
import { bookingScenario, cleanUpAfterTest } from '../support/scenario';

const post = (api: string, path: string, body: object) =>
  send(`${api}/api/auth/${path}`, { body });
const mailbox = async (path: string) =>
  (await fetch(`http://localhost:8025/api/v1/${path}`)).json();

test('OTP is hashed and only one concurrent redemption creates a session; password and magic-link routes are absent', async () => {
  const { owner, customers } = await bookingScenario({ trips: 0 });
  const email = `${customers[0].id}@quickbus.test`,
    identifier = `sign-in-otp-${email}`;
  cleanUpAfterTest(
    owner,
    () => owner.run`DELETE FROM verification WHERE identifier=${identifier}`,
  );
  const sent = await post(workers[0], 'email-otp/send-verification-otp', {
    email,
    type: 'sign-in',
  });
  expect(sent.status).toBe(200);
  const inbox = (await mailbox('messages')) as {
    messages: { ID: string; To: { Address: string }[] }[];
  };
  const message = inbox.messages.find((m) =>
    m.To.some((t) => t.Address === email),
  );
  expect(Boolean(message)).toBe(true);
  const content = (await mailbox(`message/${message?.ID}`)) as { Text: string };
  const otp = content.Text.match(/code is (\d{6})/)?.[1];
  expect(Boolean(otp)).toBe(true);
  const stored =
    await owner.rows`SELECT value FROM verification WHERE identifier=${identifier}`;
  expect(stored.length).toBe(1);
  // Do not include the OTP, stored hash, token or cookie in assertion output.
  expect(stored[0].value.startsWith(`${otp}:`)).toBe(false);
  const sessions = () => owner.count('session', { user_id: customers[0].id });
  const before = await sessions();
  const redeem = (api: string) =>
    post(api, 'sign-in/email-otp', { email, otp });
  const results = await Promise.all(workers.map(redeem));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  expect((await sessions()) - before).toBe(1);
  expect((await redeem(workers[0])).ok).toBe(false);
  for (const path of [
    'sign-in/magic-link',
    'sign-in/email',
    'sign-up/email',
    'email-otp/reset-password',
    'email-otp/check-verification-otp',
  ])
    expect((await post(workers[0], path, { email })).status).toBe(404);
});
