import { describe, expect, test } from 'vitest';

import {
  copilotAnthropicMessagesCompressImagesStage,
  copilotAnthropicMessagesCountTokensCompressImagesStage,
} from '../../../../../src/pipelines/chat/anthropic-messages/stages/compress-images.ts';
import { ok } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('Copilot Anthropic Messages compress-images stages', () => {
  test('recompresses inline base64 Anthropic image blocks via services.imageProcessor', async () => {
    expect(copilotAnthropicMessagesCompressImagesStage.name).toBe('copilot:anthropic-messages:compress-images');
    expect(copilotAnthropicMessagesCountTokensCompressImagesStage.name).toBe('copilot:anthropic-messages-count-tokens:compress-images');

    const processor: ImageProcessor = {
      compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    };
    let downstreamPayload: AnthropicMessagesPayload | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessagesCountTokens,
      stage: copilotAnthropicMessagesCountTokensCompressImagesStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-opus-4.7' }),
        payload: {
          max_tokens: 16,
          messages: [{
            role: 'user',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
          }],
        },
        anthropicBeta: [],
      },
      services: stubUpstreamServices({ imageProcessor: processor }),
      next: async req => {
        downstreamPayload = req.payload;
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok({ input_tokens: 1 }),
        };
      },
    });

    const content = downstreamPayload?.messages[0]?.content;
    if (!Array.isArray(content) || content[0]?.type !== 'image' || content[0].source.type !== 'base64') {
      throw new Error('expected compressed base64 image block');
    }
    expect(content[0].source.media_type).toBe('image/webp');
    expect(content[0].source.data).toBe('AQID');
  });
});
