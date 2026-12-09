import { gatewayCoreSpaces } from '../../../../common/space.ts';
import { applyRulesToOpenAIResponses } from '../../../common/lib/alias-rules.ts';
import { normalizeAssistantInputText } from '../../lib/items.ts';
import {
  applyNullUnresolvedFunctionCallNamespace,
  applyOpenAIResponsesRoleCompatibility,
  applyVendorDeepSeekNormalize,
  applyVendorQwenNormalize,
} from '../../lib/shape.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const shapeCompactNativeRequestStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:shape-native-request',
  request: {
    needs: {
      aliasRules: optional,
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    let payload: CanonicalOpenAIResponsesPayload = normalizedInput === req.payload.input
      ? req.payload
      : { ...req.payload, input: normalizedInput };
    if (req.aliasRules !== undefined) {
      payload = applyRulesToOpenAIResponses(payload, req.aliasRules);
    }
    payload = applyNullUnresolvedFunctionCallNamespace(payload, req.model.enabledFlags);
    payload = applyOpenAIResponsesRoleCompatibility(payload, req.model.enabledFlags);
    payload = applyVendorDeepSeekNormalize(payload, req.model.enabledFlags);
    payload = applyVendorQwenNormalize(payload, req.model.enabledFlags);
    // Strip gateway-only `store` and `stream` before native compact dispatch.
    const { store: _store, stream: _stream, ...cleanPayload } = payload;
    return await scope.next({
      ...req,
      payload: cleanPayload,
    });
  },
});
