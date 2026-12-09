import { executeWithChatGPTAuth } from '../../../../common/lib/execute-with-auth.ts';
import { prepareChatGPTResponsesRequest } from '../../lib/prepare.ts';
import { optional, required } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

// Scalar-only `/codex/responses/compact` dispatch stage.
export const chatgptOpenAIResponsesCompactDispatchRequestStage = upstreamOpSpaces.openaiResponsesCompact.stage.step({
  name: 'chatgpt:openai-responses-compact:dispatch-request',
  request: {
    needs: UPSTREAM_OPEN_REQUEST,
    consumes: ['inbound.http.headers'],
    provides: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
  },
  response: {
    needs: {
      response: required,
      'outbound.http.head': required,
    },
  },
  shortCircuit: {
    response: required,
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    const { 'inbound.http.headers': inboundHeaders, ...nextReq } = req;
    return await executeWithChatGPTAuth({
      upstream: req.upstream,
      scope,
      buildRequest: ({ account }) => {
        const prepared = prepareChatGPTResponsesRequest({
          op: 'openaiResponsesCompact',
          payload: req.payload,
          inboundHeaders,
          model: req.model,
          openaiDeviceId: account.openaiDeviceId,
        });
        return {
          url: prepared.url,
          method: 'POST',
          headers: prepared.headers,
          body: prepared.body,
        };
      },
      dispatch: wire => scope.next({
        ...nextReq,
        'outbound.http.url': wire.url,
        'outbound.http.method': wire.method,
        'outbound.http.headers': wire.headers,
        'outbound.http.body': wire.body,
      }),
      cancel: call => { scope.cancel(call); },
    });
  },
});
