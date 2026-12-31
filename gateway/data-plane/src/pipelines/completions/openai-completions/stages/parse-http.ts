import { createParseHttpStage } from '../../../common/index.ts';
import { parseOpenAIModelBody } from '../../../common/lib/openai-request.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

export const parseOpenAICompletionsHttpStage = createParseHttpStage(
  'gateway:openai-completions:parse-http',
  {
    includeUsage: required<boolean>(),
    modelId: required<string>(),
    payload: required<OpenAICompletionsPayload>(),
    stream: required<boolean>(),
  },
  body => {
    const parsed = parseOpenAIModelBody(body, 'OpenAI Completions');
    if ('error' in parsed) return parsed;
    const { modelId, payload } = parsed;
    const options = payload.stream_options as { include_usage?: unknown } | undefined;
    return { includeUsage: options?.include_usage === true, modelId, payload, stream: payload.stream === true };
  },
);
