import type { AuthEnvironment } from './auth';
import { timed } from './telemetry';

export type Email = { from: string; to: string; subject: string; text: string };
export type EmailEnvironment = Partial<AuthEnvironment>;
export const usesLocalInbox = (env: EmailEnvironment) =>
  env.DEPLOYMENT_ENV === 'local' && Boolean(env.MAILPIT_URL);

// Local development posts to a loopback Mailpit; everything else uses Resend.
// Errors never include the provider response: it can contain recipient data.
export async function postEmail(
  env: EmailEnvironment,
  message: Email,
  idempotencyKey?: string,
) {
  const local = usesLocalInbox(env);
  const url = local
    ? new URL('/api/v1/send', env.MAILPIT_URL)
    : new URL('https://api.resend.com/emails');
  if (local && !['localhost', '127.0.0.1'].includes(url.hostname))
    throw new Error('The local mail adapter accepts loopback only.');
  if (!local && !env.RESEND_API_KEY)
    throw new Error('Email delivery is unavailable.');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(!local && { Authorization: `Bearer ${env.RESEND_API_KEY}` }),
      ...(!local && idempotencyKey && { 'Idempotency-Key': idempotencyKey }),
    },
    body: JSON.stringify(
      local
        ? {
            From: { Email: message.from, Name: 'KwikBus' },
            To: [{ Email: message.to }],
            Subject: message.subject,
            Text: message.text,
          }
        : message,
    ),
    // Workers do not support redirect:'error'. Never forward the credential/body
    // to a redirect destination; a non-2xx response is an uncertain send.
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Email delivery is unavailable.');
  return response;
}

export async function sendSignInCode(
  environment: AuthEnvironment,
  email: string,
  otp: string,
) {
  const from = usesLocalInbox(environment)
    ? 'hello@kwikbus.test'
    : environment.EMAIL_FROM;
  if (!from) throw new Error('A verified production sender is required.');
  await timed('email', () =>
    postEmail(environment, {
      from,
      to: email,
      subject: 'Your KwikBus sign-in code',
      text: `Your KwikBus sign-in code is ${otp}.\n\nIt expires in five minutes and works once. Never share this code. If you did not request it, ignore this email.`,
    }),
  );
}
