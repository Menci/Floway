import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
} from '../../../../../constants.ts';
import { uuidV7 } from '../../../../../ids.ts';
import { trimHeader } from '../../../../common/lib/codex-request.ts';
import { buildImageWireHeaders } from '../../lib/headers.ts';
import { createBuildHttpRequestStage, UPSTREAM_OPS } from '@floway-dev/upstream';

// Pure synchronous `/codex/images/generations` wire projection.
export const chatgptOpenAIImagesGenerationsBuildHttpRequestStage = createBuildHttpRequestStage('openaiImagesGenerations', {
  name: `chatgpt:${UPSTREAM_OPS.openaiImagesGenerations.slug}:build-http-request`,
  build: ({ model, payload, headers }) => {
    const turnId = trimHeader(headers, 'x-codex-image-turn-id') ?? uuidV7();
    return {
      url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH}`,
      method: 'POST',
      headers: buildImageWireHeaders(headers, turnId),
      body: {
        kind: 'json',
        value: { ...payload, model: model.id },
      },
    };
  },
});
