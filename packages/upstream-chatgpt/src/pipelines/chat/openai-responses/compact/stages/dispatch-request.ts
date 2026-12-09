import { executeWithChatGPTAuth } from '../../../../common/lib/execute-with-auth.ts';
import { prepareChatGPTResponsesRequest } from '../../lib/prepare.ts';
import { required } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

// Scalar-only `/codex/responses/compact` dispatch stage.
export const chatgptOpenAIResponsesCompactDispatchRequestStage = upstreamOpSpaces.openaiResponsesCompact.stage.step({
  name: 'chatgpt:openai-responses-compact:dispatch-request',
  request: {
    needs: UPSTREAM_OPEN_REQUEST,
    provides: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
  },
  response: {
    needs: {
      response: required,
    },
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => await executeWithChatGPTAuth({
    upstream: req.upstream,
    scope,
    buildRequest: ({ account }) => {
      const prepared = prepareChatGPTResponsesRequest({
        op: 'openaiResponsesCompact',
        payload: req.payload,
        inboundHeaders: req['http.headers'],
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
      ...req,
      'http.url': wire.url,
      'http.method': wire.method,
      'http.headers': wire.headers,
      'http.body': wire.body,
    }),
    cancel: call => { scope.cancel(call); },
  }),
});
