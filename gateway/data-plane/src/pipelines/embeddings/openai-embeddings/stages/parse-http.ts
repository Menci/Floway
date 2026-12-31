import { createParseHttpStage } from '../../../common/index.ts';
import { parseOpenAIModelBody } from '../../../common/lib/openai-request.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';

export const parseOpenAIEmbeddingsHttpStage = createParseHttpStage(
  'gateway:openai-embeddings:parse-http',
  {
    modelId: required<string>(),
    payload: required<OpenAIEmbeddingsPayload>(),
  },
  body => parseOpenAIModelBody(body, 'OpenAI Embeddings'),
);
