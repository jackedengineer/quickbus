import { timestamp } from 'drizzle-orm/pg-core';

// Every instant is stored as timestamptz.
export const instant = (name: string) =>
  timestamp(name, { withTimezone: true });
