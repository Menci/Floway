import { createParseHttpStage } from '../../../common/index.ts';
import { parseOpenAIResponsesJsonBody } from '../lib/parse-http.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction } from '@floway-dev/upstream';

export const parseOpenAIResponsesHttpStage = createParseHttpStage(
  'gateway:openai-responses:parse-http',
  {
    modelId: required<string>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    stream: required<boolean>(),
    action: required<OpenAIResponsesAction>(),
  },
  body => {
    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) return { error: parsed.error };
    const { modelId, payload } = parsed;
    return { modelId, payload, stream: payload.stream === true, action: 'generate' as const };
  },
);
