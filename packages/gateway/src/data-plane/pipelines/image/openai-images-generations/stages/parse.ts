import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { readJsonModelFromBody } from '../../../common/lib/parse-body.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';

const { defineStage } = gatewayFactsFor<'openaiImagesGenerations'>();

export const parseOpenAIImagesGenerations = defineStage({
  name: 'openaiImagesGenerations.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
      },
      provides: {
        payload: required<OpenAIImagesGenerationsPayload>(),
      },
      consumes: ['http.url', 'http.method', 'http.body'],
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
      ...rest
    } = facts;
    const parsed = readJsonModelFromBody(body, 'OpenAI Images Generations');
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(parsed.error)) };
    }
    const { model, body: requestBody } = parsed.value;
    scope.services.dump?.requestedModel(model);
    const { prompt } = requestBody;
    if (typeof prompt !== 'string') {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(
          localHttpHead(400),
          openaiErrorPayload('OpenAI Images Generations request body must include a prompt string.'),
        ),
      };
    }
    return await scope.next({
      ...rest,
      payload: { ...requestBody, model, prompt },
    });
  },
});
