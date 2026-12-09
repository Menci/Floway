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
import { chatgptOpSpaces } from '../../../space.ts';
import { required } from '@floway-dev/pipeline';
import { UPSTREAM_PIPELINE_REQUEST } from '@floway-dev/upstream';

export const buildChatGPTAlphaSearchHttpRequestStage = chatgptOpSpaces.alphaSearch.stage.step({
  name: 'chatgpt:alpha-search:build-http-request',
  request: {
    needs: {
      ...UPSTREAM_PIPELINE_REQUEST,
      'chatgpt.account': required,
    },
    provides: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      response: required,
    },
  },
  execute: async (req, scope) => {
    const { account } = req['chatgpt.account'];
    const requestId = stringField(req.payload, 'id') ?? uuidV7();
    const identity: ChatGPTRequestIdentity = {
      installationId: account.openaiDeviceId,
      sessionId: requestId,
      threadId: requestId,
      clientRequestId: requestId,
      turnId: uuidV7(),
      windowId: `${requestId}:0`,
    };
    const turnMetadataJson = trimHeader(req['inbound.headers'], 'x-codex-turn-metadata');
    return await scope.next({
      ...req,
      'http.url': `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
      'http.method': 'POST',
      'http.headers': buildCodexWireHeaders({
        accept: 'application/json',
        identity,
        turnMetadataJson,
        responsesLite: false,
      }),
      'http.body': { kind: 'json', value: { ...req.payload, id: requestId, model: req.model.id } },
    });
  },
});
