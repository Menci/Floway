import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
} from '../../../../constants.ts';
import { uuidV7 } from '../../../../ids.ts';
import {
  buildCodexWireHeaders,
  stringField,
  trimHeader,
  type ChatGPTRequestIdentity,
} from '../../../common/lib/codex-request.ts';
import { executeWithChatGPTAuth } from '../../../common/lib/execute-with-auth.ts';
import { required } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const chatgptAlphaSearchDispatchRequestStage = upstreamOpSpaces.alphaSearch.stage.step({
  name: 'chatgpt:alpha-search:dispatch-request',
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
      const requestId = stringField(req.payload, 'id') ?? uuidV7();
      const identity: ChatGPTRequestIdentity = {
        installationId: account.openaiDeviceId,
        sessionId: requestId,
        threadId: requestId,
        clientRequestId: requestId,
        turnId: uuidV7(),
        windowId: `${requestId}:0`,
      };
      const turnMetadataJson = trimHeader(req['http.headers'], 'x-codex-turn-metadata');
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
      ...req,
      'http.url': wire.url,
      'http.method': wire.method,
      'http.headers': wire.headers,
      'http.body': wire.body,
    }),
    cancel: call => { scope.cancel(call); },
  }),
});
