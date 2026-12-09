import { describe, expect, test } from 'vitest';

import { copilotOpenAIChatCompletionsCompressImagesStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/compress-images.ts';
import { err, ok } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('copilotOpenAIChatCompletionsCompressImagesStage', () => {
  test('recompresses inline base64 image_url parts via services.imageProcessor before passing payload downstream', async () => {
    expect(copilotOpenAIChatCompletionsCompressImagesStage.name).toBe('copilot:openai-chat-completions:compress-images');

    const processor: ImageProcessor = {
      compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    };
    let downstreamPayload: OpenAIChatCompletionsPayloadEx | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: copilotOpenAIChatCompletionsCompressImagesStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-test' }),
        payload: {
          messages: [{
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
          }],
        },
      },
      services: stubUpstreamServices({ imageProcessor: processor }),
      next: async req => {
        downstreamPayload = req.payload;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    const content = downstreamPayload?.messages[0]?.content;
    if (!Array.isArray(content) || content[0]?.type !== 'image_url') {
      throw new Error('expected compressed image_url part');
    }
    expect(content[0].image_url.url).toBe('data:image/webp;base64,AQID');
  });
});
