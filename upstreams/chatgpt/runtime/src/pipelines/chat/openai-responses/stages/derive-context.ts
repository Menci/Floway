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

// Derives deterministic Codex session identity, cleaned client metadata, turn
// metadata overrides, and Lite mode from the caller's payload and inbound
// hint headers without reading `LazyText` blobs, consuming inbound headers so
// no caller headers leak downstream. Runs ahead of Standard
// default-instruction injection so Standard and Lite models hash identically
// when instructions are omitted.
export const chatgptOpenAIResponsesDeriveContextStage = defineStep({
  name: 'chatgpt:derive-openai-responses-context',
  services: service<UpstreamServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
      'chatgpt.account': required<ChatGPTActiveAccount>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    consumes: ['inbound.http.headers'],
    provides: {
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
  },
  execute: async (req, scope) => {
    const { 'inbound.http.headers': headers, ...nextReq } = req;
    const payload = nextReq.payload;
    const responsesLite = chatgptModelUsesResponsesLite(nextReq.model);

    const clientMetadata = { ...clientChatGPTClientMetadata(payload) };
    delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
    const clientTurnMetadata = callerTurnMetadata(headers, clientMetadata);

    const identity = buildChatGPTRequestIdentity({
      headers,
      openaiDeviceId: nextReq['chatgpt.account'].account.openaiDeviceId,
      input: payload.input,
      instructions: payload.instructions,
      clientMetadata,
      clientTurnMetadata,
      prefixHasher: scope.services.responsesSession?.prefixHasher,
    });
    const turnMetadata = buildChatGPTTurnMetadataJson(
      identity,
      nextReq.action === 'compact'
        ? { requestKind: 'compaction' }
        : payload.input.some(item => item.type === 'compaction_trigger')
          ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
          : { requestKind: 'turn' },
      clientTurnMetadata,
    );

    return await scope.next({
      ...nextReq,
      'chatgpt.responsesContext': {
        identity,
        clientMetadata,
        turnMetadata,
        responsesLite,
      },
    });
  },
});
