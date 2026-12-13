import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../constants.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  buildChatGPTRequestIdentity,
  callerTurnMetadata,
  clientChatGPTClientMetadata,
  type ChatGPTActiveAccount,
  type ChatGPTResponsesRequestContext,
} from '../../../common/lib/codex-request.ts';
import {
  defineStep,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  containsLazyText,
  materializeLazyTextInValue,
} from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamServices } from '@floway-dev/upstream';

// Inbound hint headers consumed when deriving Codex session identity and turn
// metadata for `/codex/responses` and `/codex/responses/compact`.
export const CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS = [
  'x-codex-turn-metadata',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-window-id',
] as const;

// Derives deterministic Codex session identity, cleaned client metadata, turn
// metadata overrides, and Lite mode from the caller's unmodified payload and
// filtered hint headers. Runs ahead of Standard default-instruction injection
// so Standard and Lite models hash identically when instructions are omitted.
export const chatgptOpenAIResponsesDeriveContextStage = defineStep({
  name: 'chatgpt:derive-openai-responses-context',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.account': required<ChatGPTActiveAccount>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
  },
  execute: async (req, scope) => {
    let payload = req.payload;
    if (containsLazyText(payload)) {
      if (scope.services.fileStore === undefined) {
        throw new Error('Cannot materialize LazyText ChatGPT OpenAI Responses payload without a fileStore');
      }
      payload = await materializeLazyTextInValue(payload, scope.services.fileStore);
    }

    const headers = req['outbound.http.headers'];
    const responsesLite = chatgptModelUsesResponsesLite(req.model);

    const clientMetadata = { ...clientChatGPTClientMetadata(payload) };
    delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
    const clientTurnMetadata = callerTurnMetadata(headers, clientMetadata);

    const identity = buildChatGPTRequestIdentity({
      headers,
      openaiDeviceId: req['chatgpt.account'].account.openaiDeviceId,
      input: payload.input,
      instructions: payload.instructions,
      clientMetadata,
      clientTurnMetadata,
    });

    return await scope.next({
      ...req,
      payload,
      'chatgpt.responsesContext': {
        identity,
        clientMetadata,
        clientTurnMetadata,
        responsesLite,
      },
    });
  },
});
