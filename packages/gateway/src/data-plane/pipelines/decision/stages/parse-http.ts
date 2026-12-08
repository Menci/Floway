import {
  gatewayHttpSpaces,
  openaiApiErrorPayload,
} from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  parseDecisionRequest,
  type ParsedDecisionRequest,
} from '@floway-dev/protocols/decision';

export const createParseDecisionHttpStage = (sourceProtocol: DecisionProtocol) =>
  gatewayHttpSpaces.decision.stage.step({
    name: `gateway:decision:${sourceProtocol}:parse-http`,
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
      },
    },
    shortCircuit: {
      'http.head': required,
      'http.body': required,
    },
    execute: async (req, scope) => {
      const { 'http.url': _url, 'http.method': _method, 'http.body': body, ...rest } = req;
      let parsedRequest: ParsedDecisionRequest;
      try {
        if (body.kind !== 'json') {
          throw new Error('Decision request body must be valid JSON');
        }
        parsedRequest = parseDecisionRequest(sourceProtocol, body.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return {
          'http.head': {
            status: 400,
            headers: [['content-type', 'application/json']] as [string, string][],
          },
          'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
        };
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });
