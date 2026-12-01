import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { readJsonModelFromBody } from '../../../common/lib/parse-body.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAICompletionsPayload } from '@floway-dev/protocols/openai-completions';

const { defineStage } = gatewayFactsFor<'openaiCompletions'>();

export const parseOpenAICompletions = defineStage({
  name: 'openaiCompletions.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<OpenAICompletionsPayload>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  async execute(facts, scope) {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    const parsed = readJsonModelFromBody(body, 'OpenAI Completions');
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(parsed.error)) };
    }
    const { model, body: requestBody } = parsed.value;
    scope.services.dump?.requestedModel(model);
    return await scope.next({
      ...rest,
      requestedModel: model,
      payload: { ...requestBody, model },
    });
  },
});
