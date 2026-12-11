import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../constants.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  buildChatGPTRequestIdentity,
  callerTurnMetadata,
  clientChatGPTClientMetadata,
  type ChatGPTActiveAccount,
} from '../../../common/lib/codex-request.ts';
import type { ChatGPTResponsesRequestContext } from '../../../space.ts';
import {
  defineStep,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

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
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.account': required<ChatGPTActiveAccount>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
  },
  execute: async (req, scope) => {
    const headers = req['outbound.http.headers'];
    const responsesLite = chatgptModelUsesResponsesLite(req.model);

    const clientMetadata = { ...clientChatGPTClientMetadata(req.payload) };
    delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
    const clientTurnMetadata = callerTurnMetadata(headers, clientMetadata);

    const identity = buildChatGPTRequestIdentity({
      headers,
      openaiDeviceId: req['chatgpt.account'].account.openaiDeviceId,
      input: req.payload.input,
      instructions: req.payload.instructions,
      clientMetadata,
      clientTurnMetadata,
    });

    return await scope.next({
      ...req,
      'chatgpt.responsesContext': {
        identity,
        clientMetadata,
        clientTurnMetadata,
        responsesLite,
      },
    });
  },
});
