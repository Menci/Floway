import {
  applyAnthropicRoleCompatibility,
  shapeAnthropicMessagesSharedPayload,
} from '../../../anthropic-messages/lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
} from '../../../anthropic-messages/lib/web-search-shim.ts';
import { applyRulesToAnthropicMessages } from '../../../common/index.ts';
import {
  defineStep,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const shapeGeminiGenerateContentCountTokensAnthropicRequestStage = defineStep({
  name: 'gateway:gemini-generate-content-count-tokens:shape-anthropic-request',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
      payload: required<AnthropicMessagesPayload>(),
      anthropicBeta: required<readonly string[]>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload>(),
      anthropicBeta: required<readonly string[]>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'anthropicMessagesCountTokens'>, UpstreamOperationError<'anthropicMessagesCountTokens'>>>(),
  },
  execute: async (req, scope) => {
    let payload = req.payload;
    if (hasFlag(req.model.enabledFlags, 'anthropic-messages-web-search-shim')) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload);
      if (prepared.type === 'invalid-request') {
        return buildWebSearchInvalidRequestError(prepared.message);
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
