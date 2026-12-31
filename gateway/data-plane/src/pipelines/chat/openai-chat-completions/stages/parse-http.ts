import { createParseHttpStage } from '../../../common/index.ts';
import { parseOpenAIModelBody } from '../../../common/lib/openai-request.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { required } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

export const parseOpenAIChatCompletionsHttpStage = createParseHttpStage(
  'gateway:openai-chat-completions:parse-http',
  {
    stream: required<boolean>(),
    includeUsage: required<boolean>(),
    modelId: required<string>(),
    payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
  },
  body => {
    const parsed = parseOpenAIModelBody(body, 'OpenAI Chat Completions', value => {
      const param = value.prompt_cache_options === null ? 'prompt_cache_options' : value.user === null ? 'user' : undefined;
      if (!param) return;
      const expected = param === 'user' ? 'a string' : 'an object';
      return { error: openaiErrorBody(`Invalid '${param}': expected ${expected} when present.`, 'invalid_request_error', { param, code: null }) };
    });
    if ('error' in parsed) return parsed;
    const payload = parsed.payload as unknown as OpenAIChatCompletionsPayloadEx<TextValue>;
    return { stream: payload.stream === true, includeUsage: payload.stream_options?.include_usage === true, modelId: parsed.modelId, payload };
  },
);
