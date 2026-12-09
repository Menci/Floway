import {
  gatewayHttpSpaces,
  jsonResponseHeaders,
  renderUpstreamErrorResponse,
} from '../../../../common/index.ts';
import { geminiGenerateContentRpcErrorPayload } from '../../lib/encode-http.ts';
import { required } from '@floway-dev/pipeline';

export const encodeGeminiGenerateContentCountTokensHttpStage = gatewayHttpSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:encode-http',
  response: {
    needs: {
      response: required,
    },
    consumes: ['response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        wrapNonJson: (text, status) => geminiGenerateContentRpcErrorPayload(
          status,
          text.trim() || 'Upstream token counting request failed.',
        ),
      });
      return {
        ...restRes,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    const { head: upstreamHead, value } = response.value;
    return {
      ...restRes,
      'http.head': {
        status: upstreamHead.status,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value },
    };
  },
});
