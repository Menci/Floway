import { gatewayHttpSpaces } from '../../../../common/space.ts';
import { parseOpenAIResponsesJsonBody } from '../../lib/parse-http.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';

export const parseCompactHttpStage = gatewayHttpSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
      delivery: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      ...rest
    } = req;

    const parsed = parseOpenAIResponsesJsonBody(body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.error.status ?? 400,
          headers: parsed.error.headers ?? [['content-type', 'application/json']],
        },
        'http.body': parsed.error.body,
      };
    }

    scope.services.dump?.requestedModel(parsed.payload.model);
    scope.services.dump?.setWantsStream(false);

    return await scope.next({
      ...rest,
      modelId: parsed.payload.model,
      payload: parsed.payload as CanonicalOpenAIResponsesCompactPayload,
      delivery: {
        createdAt: Math.floor(scope.services.startedAt / 1000),
      },
    });
  },
});
