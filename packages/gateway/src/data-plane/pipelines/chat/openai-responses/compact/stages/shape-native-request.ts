import { gatewayCoreSpaces } from '../../../../common/space.ts';
import { applyRulesToOpenAIResponses } from '../../../common/alias-rules.ts';
import { normalizeAssistantInputText } from '../../lib/items.ts';
import {
  applyNullUnresolvedFunctionCallNamespace,
  applyOpenAIResponsesRoleCompatibility,
  applyVendorDeepSeekNormalize,
  applyVendorQwenNormalize,
} from '../../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

export const shapeCompactNativeRequestStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:shape-native-request',
  request: {
    needs: {
      candidate: required,
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    let payload: CanonicalOpenAIResponsesCompactPayload = {
      ...req.payload,
      model: req.model.id,
      input: normalizeAssistantInputText(req.payload.input),
    };
    if (req.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIResponses(
        payload as unknown as CanonicalOpenAIResponsesPayload,
        req.candidate.rules,
      ) as unknown as CanonicalOpenAIResponsesCompactPayload;
    }
    payload = applyNullUnresolvedFunctionCallNamespace(payload, req.model.enabledFlags);
    payload = applyOpenAIResponsesRoleCompatibility(payload, req.model.enabledFlags);
    payload = applyVendorDeepSeekNormalize(payload, req.model.enabledFlags);
    payload = applyVendorQwenNormalize(payload, req.model.enabledFlags);
    // Strip gateway-only `store` and `stream` before native compact dispatch.
    const { store: _store, ...withoutStore } = payload as CanonicalOpenAIResponsesCompactPayload & { stream?: unknown };
    const { stream: _stream, ...cleanPayload } = withoutStore;
    return await scope.next({
      ...req,
      payload: cleanPayload,
    });
  },
});
