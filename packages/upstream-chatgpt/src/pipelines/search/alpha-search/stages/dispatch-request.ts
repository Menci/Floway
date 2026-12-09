import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
} from '../../../../constants.ts';
import { uuidV7 } from '../../../../ids.ts';
import {
  buildCodexWireHeaders,
  trimHeader,
  type ChatGPTRequestIdentity,
} from '../../../common/lib/codex-request.ts';
import { executeWithChatGPTAuth } from '../../../common/lib/execute-with-auth.ts';
import { optional, required } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const chatgptAlphaSearchDispatchRequestStage = upstreamOpSpaces.alphaSearch.stage.step({
  name: 'chatgpt:alpha-search:dispatch-request',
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
        const trimmedId = req.payload.id?.trim();
        const requestId = trimmedId !== undefined && trimmedId.length > 0 ? trimmedId : uuidV7();
        const identity: ChatGPTRequestIdentity = {
          installationId: account.openaiDeviceId,
          sessionId: requestId,
          threadId: requestId,
          clientRequestId: requestId,
          turnId: uuidV7(),
          windowId: `${requestId}:0`,
        };
        const turnMetadataJson = trimHeader(inboundHeaders, 'x-codex-turn-metadata');
        return {
          url: `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
          method: 'POST',
          headers: buildCodexWireHeaders({
            accept: 'application/json',
            identity,
            turnMetadataJson,
            responsesLite: false,
          }),
          body: {
            kind: 'json',
            value: { ...req.payload, id: requestId, model: req.model.id },
          },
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
