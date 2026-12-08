import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  applyAnthropicRoleCompatibility,
  shapeAnthropicMessagesSharedPayload,
} from '../../../anthropic-messages/lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
} from '../../../anthropic-messages/lib/web-search-shim.ts';
import { applyRulesToAnthropicMessages } from '../../../common/index.ts';
import { COUNT_TOKENS_TARGET_RESPONSE } from '../../lib/count-tokens.ts';
import { err, required } from '@floway-dev/pipeline';
import { hasFlag } from '@floway-dev/upstream';

export const shapeGeminiGenerateContentCountTokensAnthropicRequestStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'gateway:gemini-generate-content-count-tokens:shape-anthropic-request',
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
  shortCircuit: COUNT_TOKENS_TARGET_RESPONSE,
  execute: async (req, scope) => {
    let payload = req.payload;
    if (hasFlag(req.model.enabledFlags, 'anthropic-messages-web-search-shim')) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload.body);
      if (prepared.type === 'invalid-request') {
        return {
          'http.head': null,
          response: err(buildWebSearchInvalidRequestError(prepared.message)),
        };
      }
      if (prepared.payload !== payload.body) {
        payload = { ...payload, body: prepared.payload };
      }
    }
    payload = shapeAnthropicMessagesSharedPayload(payload, req.model.id, req.model.enabledFlags);
    let body = applyAnthropicRoleCompatibility(payload.body, req.model.enabledFlags);
    if (req.candidate.rules !== undefined) {
      body = applyRulesToAnthropicMessages(body, req.candidate.rules);
    }
    const finalPayload = body === payload.body ? payload : { ...payload, body };
    return await scope.next(finalPayload === req.payload ? req : { ...req, payload: finalPayload });
  },
});
