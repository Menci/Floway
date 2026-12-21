import { describe, expect, it } from 'vitest';

import { ProxyDialError, ProxyUriError } from '../src/index.ts';
import { HTTP_TRANSPORT_FAILURE, isFailoverTransportError } from '@floway-dev/http';

describe('ProxyDialError failover transport classification', () => {
  it('tags network dial stages as failover transport failures and excludes config stage', () => {
    const failoverStages = ['tcp-connect', 'outer-tls', 'proxy-handshake', 'inner-tls'] as const;

    for (const stage of failoverStages) {
      const error = new ProxyDialError(`failed at ${stage}`, stage);
      expect(error[HTTP_TRANSPORT_FAILURE]).toBe(true);
      expect(isFailoverTransportError(error)).toBe(true);
    }

    const configError = new ProxyDialError('invalid port', 'config');
    expect(configError[HTTP_TRANSPORT_FAILURE]).toBe(false);
    expect(isFailoverTransportError(configError)).toBe(false);

    expect(isFailoverTransportError(new ProxyUriError('bad uri'))).toBe(false);
  });

  it('classifies AggregateError of ProxyDialErrors consistently with config exclusion', () => {
    const connectErr = new ProxyDialError('refused', 'tcp-connect');
    const tlsErr = new ProxyDialError('cert mismatch', 'inner-tls');
    const configErr = new ProxyDialError('bad psk', 'config');

    expect(isFailoverTransportError(new AggregateError([connectErr, tlsErr]))).toBe(true);
    expect(isFailoverTransportError(new AggregateError([connectErr, configErr]))).toBe(false);
  });
});
