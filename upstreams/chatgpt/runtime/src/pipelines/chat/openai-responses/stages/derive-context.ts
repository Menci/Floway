import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../constants.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  buildChatGPTRequestIdentity,
  buildChatGPTTurnMetadataJson,
  callerTurnMetadata,
  CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA,
  clientChatGPTClientMetadata,
  type ChatGPTActiveAccount,
  type ChatGPTResponsesRequestContext,
} from '../../../common/lib/codex-request.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction, UpstreamModel, UpstreamServices } from '@floway-dev/upstream';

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
// metadata overrides, and Lite mode from the caller's payload and filtered
// hint headers without reading `LazyText` blobs. Runs
// ahead of Standard default-instruction injection so Standard and Lite models
// hash identically when instructions are omitted.
export const chatgptOpenAIResponsesDeriveContextStage = defineStep({
  name: 'chatgpt:derive-openai-responses-context',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
      'chatgpt.account': required<ChatGPTActiveAccount>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  execute: async (req, scope) => {
    const payload = req.payload;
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
      prefixHasher: scope.services.responsesSession?.prefixHasher,
    });
    const turnMetadata = buildChatGPTTurnMetadataJson(
      identity,
      req.action === 'compact'
        ? { requestKind: 'compaction' }
        : payload.input.some(item => item.type === 'compaction_trigger')
          ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
          : { requestKind: 'turn' },
      clientTurnMetadata,
    );

    // Clear the filtered inbound hint headers once extracted so downstream
    // `chatgptAuthenticateRequestStage` populates only auth headers before
    // `build-ws-request` / `build-http-request` append Codex wire headers.
    return await scope.next({
      ...req,
      'outbound.http.headers': [],
      'chatgpt.responsesContext': {
        identity,
        clientMetadata,
        turnMetadata,
        responsesLite,
      },
    });
  },
});
