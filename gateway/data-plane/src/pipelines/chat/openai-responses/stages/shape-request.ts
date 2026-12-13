import { applyRulesToOpenAIResponses } from '../../common/index.ts';
import { normalizeAssistantInputText } from '../lib/items.ts';
import {
  applyOpenAIResponsesRoleCompatibility,
  disableOpenAIResponsesReasoningOnForcedToolChoice,
  forceOpenAIResponsesStoreFalse,
  normalizeOpenAIResponsesEmptyToolsToolChoice,
  normalizeOpenAIResponsesVendorDeepSeek,
  normalizeOpenAIResponsesVendorQwen,
  nullOpenAIResponsesUnresolvedFunctionCallNamespace,
  stripOpenAIResponsesPromptCacheKey,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  OpenAIResponsesAction,
  OpenAIResponsesUpstreamSessionMode,
  UpstreamModel,
} from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven by canonical input normalization, `model.options`,
// and `candidate.rules`. Client-policy and semantic request shims run before
// this stage; upstream wire quirks stay in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
export const shapeOpenAIResponsesRequestStage = defineStep({
  name: 'gateway:openai-responses:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
      'openaiResponses.stateful.upstreamMode': optional<OpenAIResponsesUpstreamSessionMode>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const options = req.model.options;
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    let payload = normalizedInput === req.payload.input
      ? req.payload
      : { ...req.payload, input: normalizedInput };
    payload = disableOpenAIResponsesReasoningOnForcedToolChoice(payload, options);
    payload = normalizeOpenAIResponsesEmptyToolsToolChoice(payload, options);
    payload = stripOpenAIResponsesPromptCacheKey(payload, options);
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIResponses(payload, req.candidate.rules);
    }
    payload = nullOpenAIResponsesUnresolvedFunctionCallNamespace(payload, options);
    payload = applyOpenAIResponsesRoleCompatibility(
      payload,
      options,
      req['openaiResponses.stateful.upstreamMode']?.kind === 'direct',
    );
    payload = normalizeOpenAIResponsesVendorDeepSeek(payload, options);
    payload = normalizeOpenAIResponsesVendorQwen(payload, options);
    if (req.action === 'compact') {
      if ('store' in payload || 'stream' in payload) {
        const { store: _store, stream: _stream, ...compactPayload } = payload;
        payload = compactPayload;
      }
    } else {
      payload = forceOpenAIResponsesStoreFalse(payload, options);
    }
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
