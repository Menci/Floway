import { describe, expect, test } from 'vitest';

import { customFilterInboundHeadersStage } from '../../../src/pipelines/stages/filter-inbound-headers.ts';
import { getHeaders, required, type HttpHeaders } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import { upstreamOpSpaces } from '@floway-dev/upstream';

describe('customFilterInboundHeadersStage', () => {
  test('emits repeated ingress header rules in declared order, drops unconfigured headers, and consumes inbound.http.headers', async () => {
    expect(customFilterInboundHeadersStage.name).toBe('custom:filter-inbound-headers');

    let observedHeaders: HttpHeaders = [];
    let hasInboundDownstream = true;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: customFilterInboundHeadersStage,
      requestSpec: {
        upstream: required,
        'inbound.http.headers': required,
      },
      responseSpec: {},
      childRequestSpec: {
        upstream: required,
        'outbound.http.headers': required,
      },
      childResponseSpec: {},
      request: {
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
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['outbound.http.headers'];
        hasInboundDownstream = 'inbound.http.headers' in req;
        return {};
      },
    });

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
    await expect(runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: customFilterInboundHeadersStage,
      requestSpec: {
        upstream: required,
        'inbound.http.headers': required,
      },
      responseSpec: {},
      childRequestSpec: {
        upstream: required,
        'outbound.http.headers': required,
      },
      childResponseSpec: {},
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'azure', config: {} }),
        'inbound.http.headers': [],
      },
      services: stubUpstreamServices(),
      next: async () => ({}),
    })).rejects.toThrow('Expected custom upstream record, got azure');
  });
});
