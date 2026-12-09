import { chatgptOpSpaces, type ChatGPTOpRequest } from '../../../../space.ts';
import { prepareChatGPTResponsesRequest } from '../../lib/prepare.ts';
import { required, type Step } from '@floway-dev/pipeline';
import type { UpstreamResponse, UpstreamServices } from '@floway-dev/upstream';

// Pure synchronous `/codex/responses/compact` wire projection.
export const chatgptOpenAIResponsesCompactPrepareRequestStage: Step<
  ChatGPTOpRequest<'openaiResponsesCompact'>,
  UpstreamResponse<'openaiResponsesCompact'>,
  UpstreamServices
> = chatgptOpSpaces.openaiResponsesCompact.stage.step({
  name: 'chatgpt:openai-responses-compact:prepare-request',
  request: {
    needs: {
      model: required,
      payload: required,
      'chatgpt.account': required,
      'outbound.http.headers': required,
    },
    provides: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
  },
  execute: async (req, scope) => {
    const prepared = prepareChatGPTResponsesRequest({
      op: 'openaiResponsesCompact',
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
