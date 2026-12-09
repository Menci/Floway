import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  applyAnthropicRoleCompatibility,
  shapeAnthropicMessagesSharedPayload,
} from '../../../anthropic-messages/lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
} from '../../../anthropic-messages/lib/web-search-shim.ts';
import {
  applyRulesToAnthropicMessages,
  CHAT_BODY_RESPONSE,
} from '../../../common/index.ts';
import { err, optional, required } from '@floway-dev/pipeline';
import { hasFlag } from '@floway-dev/upstream';

export const shapeGeminiGenerateContentCountTokensAnthropicRequestStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:shape-anthropic-request',
  request: {
    needs: {
      model: required,
      aliasRules: optional,
      payload: required,
      anthropicBeta: required,
    },
    provides: {
      payload: required,
      anthropicBeta: required,
    },
  },
  shortCircuit: CHAT_BODY_RESPONSE,
  execute: async (req, scope) => {
    let payload = req.payload;
    if (hasFlag(req.model.enabledFlags, 'anthropic-messages-web-search-shim')) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload);
      if (prepared.type === 'invalid-request') {
        return {
          response: err(buildWebSearchInvalidRequestError(prepared.message)),
        };
      }
      if (prepared.payload !== payload) {
        payload = prepared.payload;
      }
    }
    const shaped = shapeAnthropicMessagesSharedPayload(payload, req.anthropicBeta, req.model.enabledFlags);
    let finalPayload = applyAnthropicRoleCompatibility(shaped.payload, req.model.enabledFlags);
    if (req.aliasRules !== undefined) {
      finalPayload = applyRulesToAnthropicMessages(finalPayload, req.aliasRules);
    }
    if (finalPayload === req.payload && shaped.anthropicBeta === req.anthropicBeta) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: finalPayload,
      anthropicBeta: shaped.anthropicBeta,
    });
  },
});
