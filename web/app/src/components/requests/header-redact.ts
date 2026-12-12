import { isSensitiveHeader, REDACTED_HEADER_VALUE } from '@floway-dev/gateway-contracts';

export { isSensitiveHeader, REDACTED_HEADER_VALUE };

export const redactHeaderValue = (value: string): string => {
  if (value.length <= 16) return '•'.repeat(value.length);
  return `${value.slice(0, 8)}${'•'.repeat(value.length - 16)}${value.slice(-8)}`;
};

export const redactHeaderPairs = (headers: ReadonlyArray<readonly [string, string]>): Array<[string, string]> =>
  headers.map(([name, value]) => [name, isSensitiveHeader(name)
    ? value === REDACTED_HEADER_VALUE ? value : redactHeaderValue(value)
    : value]);
