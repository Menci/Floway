import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  protocolError,
  type GatewayServices,
} from '../../../common/index.ts';
import { internalAnthropicMessagesErrorPayload } from '../lib/errors.ts';
import { anthropicMessagesGenerateTargetPicker } from '../lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  rewriteAnthropicMessagesWebSearchStreamToNative,
  shouldRunWebSearchShim,
  type ActiveAnthropicMessagesWebSearchBackend,
} from '../lib/web-search-shim.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Rewrites native Anthropic `web_search_*` tools into ordinary client tool
// calls when the selected target cannot execute Anthropic server tools (or
// when opted in via `anthropicMessagesWebSearch === 'shim'`), executes local web
// search via `scope.services.localWebSearch`, and rewrites the response stream
// back into Anthropic's native `server_tool_use` / `web_search_tool_result`
// shape.
export const shimAnthropicMessagesWebSearchStage = defineStep({
  name: 'gateway:anthropic-messages:shim-web-search',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessages'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTargetPicker.pick(req.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, req.model.options)) {
      return await scope.next(req);
    }

    const prepared = prepareAnthropicMessagesWebSearchShimRequest(req.payload);
    if (prepared.type === 'invalid-request') {
      return { response: buildWebSearchInvalidRequestError(prepared.message) };
    }
    if (prepared.state.mode === 'inactive') {
      return await scope.next(req);
    }

    let activeBackend: ActiveAnthropicMessagesWebSearchBackend | undefined;
    if (prepared.state.mode === 'active') {
      const configured = await scope.services.localWebSearch.resolveBackend();
      if (configured.type !== 'enabled') {
        const message = configured.type === 'disabled'
          ? 'Native Anthropic Messages web search requires an enabled search backend.'
          : `Native Anthropic Messages web search is missing the configured ${configured.backend} credential.`;
        return {
          response: protocolError(
            500,
            internalAnthropicMessagesErrorPayload(toInternalDebugError(new Error(message))),
          ),
        };
      }
      activeBackend = {
        backendName: configured.backend,
        impl: configured.impl,
        apiKeyId: scope.services.auth.apiKey.id,
        search: scope.services.localWebSearch.search,
      };
    }

    const res = await scope.next({
      ...req,
      payload: prepared.payload,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const rewritten = rewriteAnthropicMessagesWebSearchStreamToNative(
      scope,
      body,
      prepared.state,
      activeBackend,
    );
    return {
      ...res,
      response: operationOk(head, rewritten),
    };
  },
});
