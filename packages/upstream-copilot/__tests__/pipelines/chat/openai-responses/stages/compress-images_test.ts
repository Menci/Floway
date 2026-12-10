import { describe, expect, test } from 'vitest';

import { copilotOpenAIResponsesCompressImagesStage } from '../../../../../src/pipelines/chat/openai-responses/stages/compress-images.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
} from '@floway-dev/upstream';

describe('copilotOpenAIResponsesCompressImagesStage', () => {
  test('recompresses inline base64 input_image parts via services.imageProcessor before forwarding payload', async () => {
    expect(copilotOpenAIResponsesCompressImagesStage.name).toBe('copilot:compress-openai-responses-images');

    const processor: ImageProcessor = {
      compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    };
    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;

    const pipeline = compose({
      name: 'test:copilot-compress-openai-responses-images',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        copilotOpenAIResponsesCompressImagesStage,
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<CanonicalOpenAIResponsesPayload>() },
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
        model: stubUpstreamModel({ upstreamModelId: 'gpt-5.4' }),
        payload: {
          input: [{
            type: 'message',
            role: 'user',
            content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }],
          }],
        },
      },
      stubUpstreamServices({ imageProcessor: processor }),
    );

    const first = downstreamPayload?.input[0];
    if (first?.type !== 'message' || !Array.isArray(first.content) || first.content[0]?.type !== 'input_image') {
      throw new Error('expected compressed input_image');
    }
    expect(first.content[0].image_url).toBe('data:image/webp;base64,AQID');
  });
});
