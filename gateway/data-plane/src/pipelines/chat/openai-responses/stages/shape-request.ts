import { applyRulesToOpenAIResponses } from '../../common/index.ts';
import { normalizeAssistantInputText } from '../lib/items.ts';
import {
  applyOpenAIResponsesAssistantPrefill,
  applyOpenAIResponsesDisableThinkingStyle,
  applyOpenAIResponsesForceBreakPrefixCache,
  applyOpenAIResponsesMergeConsecutiveSameRole,
  applyOpenAIResponsesMinMaxTokens,
  applyOpenAIResponsesRoleCompatibility,
  forceOpenAIResponsesStoreFalse,
  normalizeOpenAIResponsesEmptyToolsToolChoice,
  nullOpenAIResponsesUnresolvedFunctionCallNamespace,
  stripOpenAIResponsesPromptCacheKey,
} from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { OpenAIResponsesAction, UpstreamModel } from '@floway-dev/upstream';

// Target-side request shaping: stateless, infallible, and `services`-free
// transforms driven by canonical input normalization, `model.options`,
// and `candidate.rules`. Client-policy and semantic request shims run before
// these stages; upstream wire quirks stay in the owning upstream package.
// Keep this boundary comment synchronized across all four chat
// `stages/shape-request.ts` and `target.ts` files (preserving protocol-specific
// differences) and review sibling chat targets together when changing it.
const shapeOpenAIResponsesPayload = (
  inputPayload: CanonicalOpenAIResponsesPayload<TextValue>,
  candidate: GatewayModelCandidate,
  model: UpstreamModel,
  mode: OpenAIResponsesAction | 'input_tokens',
): CanonicalOpenAIResponsesPayload<TextValue> => {
  const options = model.options;
  const normalizedInput = normalizeAssistantInputText(inputPayload.input);
  let payload = normalizedInput === inputPayload.input
    ? inputPayload
    : { ...inputPayload, input: normalizedInput };
  payload = normalizeOpenAIResponsesEmptyToolsToolChoice(payload, options);
  payload = stripOpenAIResponsesPromptCacheKey(payload, options);
  payload = applyOpenAIResponsesForceBreakPrefixCache(payload, options);
  if (candidate.rules !== undefined) {
    const rules = mode === 'input_tokens'
      ? (({ serviceTier: _serviceTier, ...rest }) => rest)(candidate.rules)
      : candidate.rules;
    payload = applyRulesToOpenAIResponses(payload, rules);
  }
  payload = nullOpenAIResponsesUnresolvedFunctionCallNamespace(payload, options);
  payload = applyOpenAIResponsesRoleCompatibility(payload, options);
  payload = applyOpenAIResponsesAssistantPrefill(payload, options);
  payload = applyOpenAIResponsesMergeConsecutiveSameRole(payload, options);
  payload = applyOpenAIResponsesMinMaxTokens(payload, options);
  payload = applyOpenAIResponsesDisableThinkingStyle(payload, options);
  if (mode === 'compact' || mode === 'input_tokens') {
    if ('store' in payload || 'stream' in payload) {
      const { store: _store, stream: _stream, ...stripped } = payload;
      payload = stripped;
    }
  } else {
    payload = forceOpenAIResponsesStoreFalse(payload, options);
  }
  return payload;
};

export const shapeOpenAIResponsesRequestStage = defineStep({
  name: 'gateway:openai-responses:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const payload = shapeOpenAIResponsesPayload(req.payload, req.candidate, req.model, req.action);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});

export const shapeOpenAIResponsesInputTokensRequestStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:shape-request',
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const payload = shapeOpenAIResponsesPayload(req.payload, req.candidate, req.model, 'input_tokens');
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
