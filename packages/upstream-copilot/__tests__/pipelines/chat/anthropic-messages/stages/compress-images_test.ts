import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesCompressImagesStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/compress-images.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  upstreamBaseSpace,
} from '@floway-dev/upstream';

describe('copilotAnthropicMessagesCompressImagesStage', () => {
  test('recompresses inline base64 Anthropic image blocks via services.imageProcessor', async () => {
    expect(copilotAnthropicMessagesCompressImagesStage.name).toBe('copilot:compress-anthropic-images');

    const processor: ImageProcessor = {
      compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    };
    let downstreamPayload: AnthropicMessagesPayload | undefined;

    const pipeline = compose({
      name: 'test:copilot-compress-anthropic-images',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: {},
      stages: [
        copilotAnthropicMessagesCompressImagesStage,
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<AnthropicMessagesPayload>() },
          response: {},
          execute: async req => {
            downstreamPayload = req.payload;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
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
      stubUpstreamServices({ imageProcessor: processor }),
    );

    const content = downstreamPayload?.messages[0]?.content;
    if (!Array.isArray(content) || content[0]?.type !== 'image' || content[0].source.type !== 'base64') {
      throw new Error('expected compressed base64 image block');
    }
    expect(content[0].source.media_type).toBe('image/webp');
    expect(content[0].source.data).toBe('AQID');
  });
});
