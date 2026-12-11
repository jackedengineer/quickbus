/** Keeps a query value only when it is text that passes the check. */
export const textIf = (value: unknown, valid: (text: string) => boolean) =>
  typeof value === 'string' && valid(value) ? value : undefined;
export const isId = (text: string) => /^[0-9a-f-]{36}$/i.test(text);
