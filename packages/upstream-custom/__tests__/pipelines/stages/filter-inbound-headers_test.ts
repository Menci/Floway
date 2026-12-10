import { describe, expect, test } from 'vitest';

import { customFilterInboundHeadersStage } from '../../../src/pipelines/stages/filter-inbound-headers.ts';
import { compose, defineTerminal, getHeaders, required, type HttpHeaders } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  inboundHttpHeadersSpace,
  upstreamBaseSpace,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

describe('customFilterInboundHeadersStage', () => {
  test('emits repeated ingress header rules in declared order, drops unconfigured headers, and consumes inbound.http.headers', async () => {
    expect(customFilterInboundHeadersStage.name).toBe('custom:filter-inbound-headers');

    let observedHeaders: HttpHeaders = [];
    let hasInboundDownstream = true;

    const pipeline = compose({
      name: 'test:custom-filter-inbound-headers',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace],
      request: {
        upstream: required,
        'inbound.http.headers': required,
      },
      response: {},
      stages: [
        customFilterInboundHeadersStage,
        defineTerminal({
          name: 'test:capture-outbound',
          request: {
            upstream: required<UpstreamSnapshot>(),
            'outbound.http.headers': required<HttpHeaders>(),
          },
          response: {},
          execute: async req => {
            observedHeaders = req['outbound.http.headers'];
            hasInboundDownstream = 'inbound.http.headers' in req;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({
          kind: 'custom',
          config: {
            baseUrl: 'https://custom.example.com',
            apiKey: 'sk-test',
            endpoints: { openaiChatCompletions: {} },
            ingressHeadersRules: [
              { key: 'x-route', value: 'first' },
              { key: 'x-route', value: null },
              { key: 'x-route', value: 'last' },
              { key: 'x-configured-only', value: 'fixed' },
            ],
          },
        }),
        'inbound.http.headers': [
          ['X-Route', 'client-a'],
          ['x-route', 'client-b'],
          ['x-configured-only', 'client-spoof'],
          ['x-unconfigured', 'must-drop'],
        ],
      },
      stubUpstreamServices(),
    );

    expect(hasInboundDownstream).toBe(false);
    expect(observedHeaders).toEqual([
      ['x-route', 'first'],
      ['x-route', 'client-a'],
      ['x-route', 'client-b'],
      ['x-route', 'last'],
      ['x-configured-only', 'fixed'],
    ]);
    expect(getHeaders(observedHeaders, 'x-unconfigured')).toEqual([]);
  });

  test('rejects non-custom upstream snapshots', async () => {
    const pipeline = compose({
      name: 'test:custom-filter-inbound-reject',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace],
      request: {
        upstream: required,
        'inbound.http.headers': required,
      },
      response: {},
      stages: [
        customFilterInboundHeadersStage,
        defineTerminal({
          name: 'test:noop',
          request: {
            upstream: required<UpstreamSnapshot>(),
            'outbound.http.headers': required<HttpHeaders>(),
          },
          response: {},
          execute: async () => ({}),
        }),
      ],
    });

    await expect(runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'azure', config: {} }),
        'inbound.http.headers': [],
      },
      stubUpstreamServices(),
    )).rejects.toThrow('Expected custom upstream record, got azure');
  });
});
