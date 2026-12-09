import { gatewayHttpSpaces } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import {
  openaiErrorBody,
  type RerankSourceProtocol,
} from '@floway-dev/protocols/common';
import {
  parseRerankRequest,
  type ParsedRerankRequest,
} from '@floway-dev/protocols/rerank';

export const createParseRerankHttpStage = (sourceProtocol: RerankSourceProtocol) =>
  gatewayHttpSpaces.rerank.stage.step({
    name: `gateway:rerank:${sourceProtocol}:parse-http`,
    request: {
      needs: {
        'inbound.http.url': required,
        'inbound.http.method': required,
        'inbound.http.body': required,
      },
      consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
      provides: {
        modelId: required,
        payload: required,
      },
    },
    shortCircuit: {
      'inbound.http.head': required,
      'inbound.http.body': required,
    },
    execute: async (req, scope) => {
      const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
      let parsedRequest: ParsedRerankRequest;
      try {
        if (body.kind !== 'json') {
          throw new Error('Rerank request body must be valid JSON');
        }
        parsedRequest = parseRerankRequest(sourceProtocol, body.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return {
          'inbound.http.head': {
            status: 400,
            headers: [['content-type', 'application/json']] as [string, string][],
          },
          'inbound.http.body': { kind: 'json' as const, value: openaiErrorBody(message, 'api_error') },
        };
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });
