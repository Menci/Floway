import { describe, expect, test } from 'vitest';

import { inboundHttpHeadersSpace, upstreamBaseSpace } from '../../../src/pipeline/space.ts';
import { createFilterInboundHeadersStage } from '../../../src/pipeline/stages/filter-inbound-headers.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import { compose, defineTerminal, required, type HttpHeaders } from '@floway-dev/pipeline';

describe('createFilterInboundHeadersStage', () => {
  test('filters inbound.http.headers by exact case-insensitive names and RegExp patterns, consumes inbound headers, and emits outbound.http.headers', async () => {
    const stage = createFilterInboundHeadersStage({
      name: 'test:filter-inbound',
      allow: ['Session-Id', /^x-stainless-/],
    });
    expect(stage.name).toBe('test:filter-inbound');
    expect(createFilterInboundHeadersStage({ allow: [] }).name).toBe('upstream:filter-inbound-headers');

    let observedOutbound: HttpHeaders | undefined;
    let inboundPresentDownstream = true;

    const pipeline = compose({
      name: 'test:filter-inbound-pipeline',
      spaces: [upstreamBaseSpace, inboundHttpHeadersSpace],
      request: { 'inbound.http.headers': required },
      response: {},
      stages: [
        stage,
        defineTerminal({
          name: 'test:capture-outbound',
          request: {
            'outbound.http.headers': required<HttpHeaders>(),
          },
          response: {},
          execute: async req => {
            observedOutbound = req['outbound.http.headers'];
            inboundPresentDownstream = 'inbound.http.headers' in req;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        'inbound.http.headers': [
          ['session-id', 'sess-1'],
          ['SESSION-ID', 'sess-2'],
          ['X-Stainless-OS', 'Darwin'],
          ['x-stainless-arch', 'arm64'],
          ['authorization', 'Bearer should-drop'],
          ['x-other', 'drop'],
        ],
      },
      stubUpstreamServices(),
    );

    expect(inboundPresentDownstream).toBe(false);
    expect(observedOutbound).toEqual([
      ['session-id', 'sess-1'],
      ['SESSION-ID', 'sess-2'],
      ['X-Stainless-OS', 'Darwin'],
      ['x-stainless-arch', 'arm64'],
    ]);
  });
});
