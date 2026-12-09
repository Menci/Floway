import { describe, expect, test } from 'vitest';

import {
  copilotOpenAIResponsesCompactCompressImagesStage,
  copilotOpenAIResponsesCompressImagesStage,
} from '../../../../../src/pipelines/chat/openai-responses/stages/compress-images.ts';
import { err, ok } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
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

describe('copilotOpenAIResponsesCompressImagesStage', () => {
  test('recompresses inline base64 input_image parts via services.imageProcessor before forwarding payload', async () => {
    expect(copilotOpenAIResponsesCompressImagesStage.name).toBe('copilot:openai-responses:compress-images');
    expect(copilotOpenAIResponsesCompactCompressImagesStage.name).toBe('copilot:openai-responses-compact:compress-images');

    const processor: ImageProcessor = {
      compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
    };
    let downstreamPayload: CanonicalOpenAIResponsesPayload | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage: copilotOpenAIResponsesCompressImagesStage,
      requestSpec: UPSTREAM_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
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
      services: stubUpstreamServices({ imageProcessor: processor }),
      next: async req => {
        downstreamPayload = req.payload;
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    const first = downstreamPayload?.input[0];
    if (first?.type !== 'message' || !Array.isArray(first.content) || first.content[0]?.type !== 'input_image') {
      throw new Error('expected compressed input_image');
    }
    expect(first.content[0].image_url).toBe('data:image/webp;base64,AQID');
  });
});
