import { openaiCompletionsFacts } from './encode-http.ts';
import { prepareJsonModelRequest } from '../../../shared/passthrough-request.ts';
import { openaiApiErrorBytes } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

export const parseOpenAICompletionsHttpStage = openaiCompletionsFacts.defineStage({
  name: 'openai-completions:parse-http',
  through: {
    request: {
      needs: {
        'http.url': required,
        'http.method': required,
        'http.body': required,
      },
      consumes: ['http.url', 'http.method', 'http.body'],
      provides: {
        delivery: required,
        modelId: required,
        payload: required,
      },
    },
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      ...rest
    } = facts;

    const prepared = prepareJsonModelRequest(rawBody ?? new Uint8Array(0), 'OpenAI Completions');
    if (prepared.type === 'invalid') {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']],
        'http.body': openaiApiErrorBytes(prepared.message),
      };
    }

    const wantsStream = prepared.body.stream === true;
    const streamOptions = prepared.body.stream_options as { include_usage?: unknown } | null | undefined;
    const includeUsageChunk = streamOptions?.include_usage === true;

    // For streaming requests, force `stream_options.include_usage: true` upstream
    // so billing always receives the usage chunk while preserving sibling keys;
    // `encode-http` strips the usage-only chunk when the client omitted it.
    const payload: OpenAICompletionsPayload = wantsStream
      ? {
          ...prepared.body,
          model: prepared.model,
          stream_options: { ...(streamOptions ?? {}), include_usage: true },
        }
      : {
          ...prepared.body,
          model: prepared.model,
        };

    return await scope.next({
      ...rest,
      delivery: { stream: wantsStream, includeUsageChunk },
      modelId: prepared.model,
      payload,
    });
  },
});
