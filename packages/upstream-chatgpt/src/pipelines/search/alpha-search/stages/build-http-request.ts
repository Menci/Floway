import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
} from '../../../../constants.ts';
import { uuidV7 } from '../../../../ids.ts';
import {
  buildCodexWireHeaders,
  trimHeader,
  type ChatGPTActiveAccount,
  type ChatGPTRequestIdentity,
} from '../../../common/lib/codex-request.ts';
import {
  defineStep,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import { UPSTREAM_OPS, type UpstreamModel } from '@floway-dev/upstream';

export const CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS = [
  'x-codex-turn-metadata',
] as const;

// Pure synchronous `/codex/alpha/search` wire projection.
export const chatgptAlphaSearchBuildHttpRequestStage = defineStep({
  name: `chatgpt:${UPSTREAM_OPS.alphaSearch.slug}:build-http-request`,
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIAlphaSearchPayload>(),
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
