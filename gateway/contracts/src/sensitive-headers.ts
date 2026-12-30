export const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'api-key',
  'authorization',
  'cookie',
  'proxy-authorization',
  'set-cookie',
  'x-api-key',
  'x-floway-admin-key',
  'x-floway-session',
  'x-goog-api-key',
]);

export const REDACTED_HEADER_VALUE = '[redacted]';

export const isSensitiveHeader = (name: string): boolean =>
  SENSITIVE_HEADERS.has(name.toLowerCase());
