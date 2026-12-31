import { createParseHttpStage } from '../../../../common/index.ts';
import { parseOpenAIModelBody } from '../../../../common/lib/openai-request.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';

export const parseOpenAIImagesGenerationsHttpStage = createParseHttpStage(
  'gateway:openai-images-generations:parse-http',
  {
    modelId: required<string>(),
    payload: required<OpenAIImagesGenerationsPayload>(),
  },
  body => {
    const parsed = parseOpenAIModelBody(body, 'OpenAI Images Generations');
    if ('error' in parsed) return parsed;
    return { modelId: parsed.modelId, payload: parsed.payload as OpenAIImagesGenerationsPayload };
  },
);
