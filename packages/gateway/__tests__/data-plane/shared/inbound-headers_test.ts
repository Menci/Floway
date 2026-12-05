import { beforeEach, describe, expect, test } from 'vitest';

import { filterInboundHeaders } from '../../../src/data-plane/shared/inbound-headers.ts';
import { buildUpstreamCallOptions } from '../../../src/data-plane/shared/upstream-call-options.ts';
import { initRepo } from '../../../src/repo/index.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { HttpCapture } from '../../../src/dump/http-capture.ts';
import { mockGatewayCtx } from '../../test-utils/gateway-ctx.ts';
import { stubModelCandidate, stubUpstream } from '@floway-dev/test-utils';
import type { Fetcher, InboundHeaderMatcher } from '@floway-dev/upstream';

const headerRecord = (headers: Headers): Record<string, string> => Object.fromEntries(headers);

describe('filterInboundHeaders', () => {
  test('matches exact names case-insensitively and strips every other name', () => {
    const source = new Headers({
      authorization: 'Bearer secret',
      'x-client-request-id': 'request-1',
      'x-debug': 'discard',
    });

    expect(headerRecord(filterInboundHeaders(source, ['X-Client-Request-ID']))).toEqual({
      'x-client-request-id': 'request-1',
    });
    expect(headerRecord(source)).toEqual({
      authorization: 'Bearer secret',
      'x-client-request-id': 'request-1',
      'x-debug': 'discard',
    });
  });

  test('matches regular expressions against lowercase names without retaining matcher state', () => {
    const matcher = /^x-trace-(?:one|two)$/g;
    const filtered = filterInboundHeaders(new Headers({
      'x-trace-one': '1',
      'x-trace-two': '2',
      'x-trace-three': '3',
    }), [matcher]);

    expect(headerRecord(filtered)).toEqual({ 'x-trace-one': '1', 'x-trace-two': '2' });
    expect(matcher.lastIndex).toBe(0);
  });
});

describe('provider inbound header policies', () => {
  beforeEach(() => {
    initRepo(new InMemoryRepo());
  });

  const upstream = (inboundHeaderAllowlist: readonly InboundHeaderMatcher[]) => ({
    ...stubModelCandidate().upstream,
    inboundHeaderAllowlist,
  });

  test('buildUpstreamCallOptions filters independently for each failover candidate', () => {
    const source = new Headers({
      authorization: 'Bearer secret',
      'user-agent': 'claude-cli/2.1.181',
      'x-client-request-id': 'request-1',
    });
    const ctx = mockGatewayCtx();
    const first = buildUpstreamCallOptions(stubModelCandidate({ upstream: upstream([]) }), ctx, source);
    const second = buildUpstreamCallOptions(stubModelCandidate({
      upstream: {
        ...upstream(['user-agent', 'x-client-request-id']),
        instance: stubUpstream(),
      },
    }), ctx, source);
    first.headers.set('x-client-request-id', 'candidate-mutation');

    expect([...first.headers]).toEqual([['x-client-request-id', 'candidate-mutation']]);
    expect(headerRecord(second.headers)).toEqual({
      'user-agent': 'claude-cli/2.1.181',
      'x-client-request-id': 'request-1',
    });
    expect(source.get('x-client-request-id')).toBe('request-1');
  });

  test('buildUpstreamCallOptions wraps fetcher for dumps while leaving authFetcher uncaptured', async () => {
    const http = new HttpCapture();
    const candidateFetcher: Fetcher = async () => new Response('ok', { headers: { 'content-type': 'text/plain' } });
    const candidate = { ...stubModelCandidate(), fetcher: candidateFetcher };
    const ctx = mockGatewayCtx({ dump: { http } as never });
    const opts = buildUpstreamCallOptions(candidate, ctx, new Headers());

    expect(opts.authFetcher).toBe(candidateFetcher);
    expect(opts.fetcher).not.toBe(candidateFetcher);

    await (await opts.authFetcher('https://oauth2.googleapis.com/token', { method: 'POST', body: 'secret=1' })).text();
    expect(http.exchanges).toHaveLength(0);

    await (await opts.fetcher('https://aiplatform.googleapis.com/v1/infer', { method: 'POST', body: '{}' })).text();
    expect(http.exchanges).toHaveLength(1);
    expect(http.exchanges[0]?.request.url).toBe('https://aiplatform.googleapis.com/v1/infer');
  });
});
