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
      'upstream.head': required,
      response: required,
    },
    consumes: ['upstream.head', 'response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'upstream.head': upstreamHead, response, ...restRes } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        head: upstreamHead,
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

    return {
      ...restRes,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: jsonResponseHeaders(upstreamHead),
      },
      'http.body': { kind: 'json', value: response.value },
    };
  },
});
