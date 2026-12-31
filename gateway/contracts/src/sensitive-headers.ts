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

const FLOWAY_AUTH_HEADER_SET: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-floway-admin-key',
  'x-floway-session',
]);

export const REDACTED_HEADER_VALUE = '[redacted]';

export const isSensitiveHeader = (name: string): boolean =>
  SENSITIVE_HEADERS.has(name.toLowerCase());

export const isFlowayAuthHeader = (name: string): boolean =>
  FLOWAY_AUTH_HEADER_SET.has(name.toLowerCase());
