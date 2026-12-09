import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderOperationErrorResponse,
} from '../../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../../lib/encode-http.ts';
import { required } from '@floway-dev/pipeline';

export const encodeGeminiGenerateContentCountTokensHttpStage = gatewayHttpSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:encode-http',
  response: {
    needs: {
      response: required,
      'outbound.http.head': required,
    },
    consumes: ['response', 'outbound.http.head'],
    provides: {
      'inbound.http.head': required,
      'inbound.http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, 'outbound.http.head': headResult, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderOperationErrorResponse(headResult, response.error, {
        wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
          status,
          text.trim() || 'Upstream token counting request failed.',
        ),
      });
      return {
        ...restRes,
        'inbound.http.head': rendered.head,
        'inbound.http.body': rendered.body,
      };
    }

    if (!headResult.ok) {
      throw new Error('gateway:gemini-generate-content-count-tokens:encode-http: successful response arrived without outbound.http.head');
    }

    const upstreamHead = headResult.value;
    const value = response.value;
    return {
      ...restRes,
      'inbound.http.head': {
        status: upstreamHead.status,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'inbound.http.body': { kind: 'json', value },
    };
  },
});
