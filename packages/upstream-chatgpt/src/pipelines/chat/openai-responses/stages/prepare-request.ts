import type { ChatGPTActiveAccount } from '../../../common/lib/codex-request.ts';
import { prepareChatGPTResponsesRequest } from '../lib/prepare.ts';
import {
  defineStep,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

// Pure synchronous `/codex/responses` wire projection from filtered hint
// headers, account device identity, and canonical Responses payload.
export const chatgptOpenAIResponsesPrepareRequestStage = defineStep({
  name: 'chatgpt:openai-responses:prepare-request',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.account': required<ChatGPTActiveAccount>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'outbound.http.url': required<string>(),
      'outbound.http.method': required<string>(),
      'outbound.http.headers': required<HttpHeaders>(),
      'outbound.http.body': required<HttpRequestBody>(),
    },
  },
  execute: async (req, scope) => {
    const prepared = prepareChatGPTResponsesRequest({
      op: 'openaiResponses',
      payload: req.payload,
      headers: req['outbound.http.headers'],
      model: req.model,
      openaiDeviceId: req['chatgpt.account'].account.openaiDeviceId,
    });
    return await scope.next({
      ...req,
      'outbound.http.url': prepared.url,
      'outbound.http.method': 'POST',
      'outbound.http.headers': prepared.headers,
      'outbound.http.body': prepared.body,
    });
  },
});
