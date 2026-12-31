import { createParseHttpStage } from '../../../../common/index.ts';
import { parseOpenAIResponsesJsonBody } from '../../lib/parse-http.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const parseOpenAIResponsesInputTokensHttpStage = createParseHttpStage(
  'gateway:openai-responses-input-tokens:parse-http',
  {
    modelId: required<string>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
  },
  body => {
    const parsed = parseOpenAIResponsesJsonBody(body, { allowOmittedInput: true });
    if (!parsed.ok) return { error: parsed.error };
    const { modelId, payload } = parsed;
    return { modelId, payload };
  },
);
