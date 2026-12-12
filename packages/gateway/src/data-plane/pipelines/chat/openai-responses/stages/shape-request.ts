import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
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
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction, UpstreamModel } from '@floway-dev/upstream';

// Request-only payload shaping (stateless, infallible, no services or response transforms).
export const shapeOpenAIResponsesRequestStage = defineStep({
  name: 'gateway:openai-responses:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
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
    payload = applyOpenAIResponsesRoleCompatibility(payload, options);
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
