import { describe, expect, it, vi } from 'vitest';

import { errorLabel, requestSeverity } from '../../../src/components/requests/format';
import { i18n } from '../../../src/i18n';
import type { TFunction } from '../../../src/i18n/translation';

describe('errorLabel', () => {
  it('returns null when there is no error and preserves failed reasons verbatim', () => {
    const spy = vi.fn((key: string) => key);
    const t = spy as unknown as TFunction;

    expect(errorLabel(null, t, 500)).toBeNull();
    expect(errorLabel({ kind: 'failed', reason: 'socket hang up' }, t, 502)).toBe('socket hang up');
    expect(spy).not.toHaveBeenCalled();
  });

  it('localizes upstream and gateway errors with stringified status only when status is positive', () => {
    const calls: Array<[string, unknown]> = [];
    const t = ((key: string, values?: unknown) => {
      calls.push([key, values]);
      return values ? `${key}:${JSON.stringify(values)}` : key;
    }) as unknown as TFunction;

    expect(errorLabel({ kind: 'upstream' }, t, 502)).toBe('requests.errors.upstreamWithStatus:{"status":"502"}');
    expect(errorLabel({ kind: 'gateway' }, t, 504)).toBe('requests.errors.gatewayWithStatus:{"status":"504"}');
    expect(errorLabel({ kind: 'upstream' }, t)).toBe('requests.errors.upstream');
    expect(errorLabel({ kind: 'upstream' }, t, null)).toBe('requests.errors.upstream');
    expect(errorLabel({ kind: 'upstream' }, t, 0)).toBe('requests.errors.upstream');
    expect(errorLabel({ kind: 'gateway' }, t)).toBe('requests.errors.gateway');
    expect(errorLabel({ kind: 'gateway' }, t, null)).toBe('requests.errors.gateway');
    expect(errorLabel({ kind: 'gateway' }, t, 0)).toBe('requests.errors.gateway');

    for (const [key, values] of calls) {
      expect(key).not.toContain('???');
      if (values !== undefined) {
        expect(typeof (values as { status: unknown }).status).toBe('string');
      }
    }
  });

  it('formats through the real i18n instance without throwing or emitting question marks', () => {
    const t = i18n.t.bind(i18n) as unknown as TFunction;

    for (const status of [undefined, null, 0, 502] as const) {
      const upstream = errorLabel({ kind: 'upstream' }, t, status);
      const gateway = errorLabel({ kind: 'gateway' }, t, status);
      expect(upstream).not.toBeNull();
      expect(gateway).not.toBeNull();
      expect(upstream).not.toContain('???');
      expect(gateway).not.toContain('???');
    }
  });
});

describe('requestSeverity', () => {
  it('marks client-disconnected 2xx records as warning without overriding error states', () => {
    expect(requestSeverity(200, null, false)).toBe('success');
    expect(requestSeverity(200, null, true)).toBe('warning');
    expect(requestSeverity(200, { kind: 'upstream' }, true)).toBe('error');
    expect(requestSeverity(500, null, true)).toBe('error');
    expect(requestSeverity(null, null, true)).toBe('error');
  });
});
