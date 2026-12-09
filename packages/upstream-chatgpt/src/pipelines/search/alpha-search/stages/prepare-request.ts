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
import { chatgptOpSpaces, type ChatGPTOpRequest } from '../../../space.ts';
import { required, type Step } from '@floway-dev/pipeline';
import type { UpstreamResponse, UpstreamServices } from '@floway-dev/upstream';

export const CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS = [
  'x-codex-turn-metadata',
] as const;

// Pure synchronous `/codex/alpha/search` wire projection.
export const chatgptAlphaSearchPrepareRequestStage: Step<
  ChatGPTOpRequest<'alphaSearch'>,
  UpstreamResponse<'alphaSearch'>,
  UpstreamServices
> = chatgptOpSpaces.alphaSearch.stage.step({
  name: 'chatgpt:alpha-search:prepare-request',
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
    const trimmedId = req.payload.id?.trim();
    const requestId = trimmedId !== undefined && trimmedId.length > 0 ? trimmedId : uuidV7();
    const identity: ChatGPTRequestIdentity = {
      installationId: req['chatgpt.account'].account.openaiDeviceId,
      sessionId: requestId,
      threadId: requestId,
      clientRequestId: requestId,
      turnId: uuidV7(),
      windowId: `${requestId}:0`,
    };
    const turnMetadataJson = trimHeader(req['outbound.http.headers'], 'x-codex-turn-metadata');

    return await scope.next({
      ...req,
      'outbound.http.url': `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
      'outbound.http.method': 'POST',
      'outbound.http.headers': buildCodexWireHeaders({
        accept: 'application/json',
        identity,
        turnMetadataJson,
        responsesLite: false,
      }),
      'outbound.http.body': {
        kind: 'json',
        value: { ...req.payload, id: requestId, model: req.model.id },
      },
    });
  },
});
