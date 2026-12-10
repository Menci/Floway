import { describe, expect, test } from 'vitest';

import { protocolOpSpaces, upstreamBaseSpace } from '../../../src/pipeline/space.ts';
import { attachAnthropicBetaHeaderStage } from '../../../src/pipeline/stages/attach-anthropic-beta-header.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';

describe('attachAnthropicBetaHeaderStage', () => {
  test('sets comma-joined anthropic-beta when flags are present and deletes existing header when empty across both Anthropic ops', async () => {
    expect(attachAnthropicBetaHeaderStage.name).toBe('upstream:attach-anthropic-beta-header');

    let capturedHeaders: HttpHeaders = [];
    const captureHeadersStage = defineTerminal({
      name: 'test:capture-headers',
      request: {
        'outbound.http.headers': required<HttpHeaders>(),
      },
      response: {},
      execute: async req => {
        capturedHeaders = req['outbound.http.headers'];
        return {};
      },
    });

    const messagesPipeline = compose({
      name: 'test:attach-beta-messages',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: {
        anthropicBeta: required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        attachAnthropicBetaHeaderStage,
        captureHeadersStage,
      ],
    });

    await runPipeline(
      messagesPipeline,
      {
        anthropicBeta: ['prompt-caching-2024-07-31', 'pdfs-2024-09-25'],
        'outbound.http.headers': [
          ['content-type', 'application/json'],
          ['anthropic-beta', 'stale-flag'],
        ],
      },
      stubUpstreamServices(),
    );
    expect(getHeader(capturedHeaders, 'content-type')).toBe('application/json');
    expect(getHeader(capturedHeaders, 'anthropic-beta')).toBe('prompt-caching-2024-07-31,pdfs-2024-09-25');

    const countTokensPipeline = compose({
      name: 'test:attach-beta-count-tokens',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: {
        anthropicBeta: required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        attachAnthropicBetaHeaderStage,
        captureHeadersStage,
      ],
    });

    await runPipeline(
      countTokensPipeline,
      {
        anthropicBeta: [],
        'outbound.http.headers': [
          ['content-type', 'application/json'],
          ['Anthropic-Beta', 'stale-flag'],
        ],
      },
      stubUpstreamServices(),
    );
    expect(getHeader(capturedHeaders, 'content-type')).toBe('application/json');
    expect(getHeader(capturedHeaders, 'anthropic-beta')).toBeUndefined();
  });
});
