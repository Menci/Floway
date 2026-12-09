import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import {
  protocolErrorResponse,
  type GatewayServices,
} from '../../../common/index.ts';
import { internalAnthropicMessagesErrorPayload } from '../lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from '../lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  rewriteAnthropicMessagesWebSearchStreamToNative,
  shouldRunWebSearchShim,
  type ActiveAnthropicMessagesWebSearchBackend,
} from '../lib/web-search-shim.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// Rewrites native Anthropic `web_search_*` tools into ordinary client tool
// calls when the selected target cannot execute Anthropic server tools (or
// when opted in via `anthropic-messages-web-search-shim`), executes local web
// search via `scope.services.localWebSearch`, and rewrites the response stream
// back into Anthropic's native `server_tool_use` / `web_search_tool_result`
// shape.
export const shimAnthropicMessagesWebSearchStage = defineStep({
  name: 'gateway:anthropic-messages:shim-web-search',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTarget.pick(req.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
      return await scope.next(req);
    }

    const prepared = prepareAnthropicMessagesWebSearchShimRequest(req.payload);
    if (prepared.type === 'invalid-request') {
      return buildWebSearchInvalidRequestError(prepared.message);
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
        return protocolErrorResponse(
          500,
          internalAnthropicMessagesErrorPayload(toInternalDebugError(new Error(message))),
        );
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

    const rewritten = rewriteAnthropicMessagesWebSearchStreamToNative(
      scope,
      res.response.value,
      prepared.state,
      activeBackend,
    );
    return {
      ...res,
      response: carryResources(ok(rewritten), rewritten),
    };
  },
});
