import { describe, expect, test } from 'vitest';

import { upstreamOpSpaces } from '../../../src/pipeline/space.ts';
import { attachAnthropicBetaHeaderStages } from '../../../src/pipeline/stages/attach-anthropic-beta-header.ts';
import { runPipeline, stubUpstreamServices } from '../helpers.ts';
import { getHeader, required, type HttpHeaders } from '@floway-dev/pipeline';

describe('attachAnthropicBetaHeaderStages', () => {
  test('sets comma-joined anthropic-beta when flags are present and deletes existing header when empty across both Anthropic ops', async () => {
    expect(attachAnthropicBetaHeaderStages.anthropicMessages.name).toBe(
      'upstream:anthropic-messages:attach-anthropic-beta-header',
    );
    expect(attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens.name).toBe(
      'upstream:anthropic-messages-count-tokens:attach-anthropic-beta-header',
    );

    let capturedHeaders: HttpHeaders = [];
    const messagesPipeline = upstreamOpSpaces.anthropicMessages.compose('test:attach-beta-messages', {
      request: {
        anthropicBeta: required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        attachAnthropicBetaHeaderStages.anthropicMessages,
        upstreamOpSpaces.anthropicMessages.stage.terminal({
          name: 'test:capture-headers',
          request: {
            'outbound.http.headers': required,
          },
          response: {},
          execute: async req => {
            capturedHeaders = req['outbound.http.headers'];
            return {};
          },
        }),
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

    const countTokensPipeline = upstreamOpSpaces.anthropicMessagesCountTokens.compose(
      'test:attach-beta-count-tokens',
      {
        request: {
          anthropicBeta: required,
          'outbound.http.headers': required,
        },
        response: {},
        stages: [
          attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
          upstreamOpSpaces.anthropicMessagesCountTokens.stage.terminal({
            name: 'test:capture-headers',
            request: {
              'outbound.http.headers': required,
            },
            response: {},
            execute: async req => {
              capturedHeaders = req['outbound.http.headers'];
              return {};
            },
          }),
        ],
      },
    );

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
