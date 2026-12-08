import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { gatewayCoreSpaces } from '../../../common/index.ts';
import { internalAnthropicMessagesErrorPayload } from '../lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from '../lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  rewriteAnthropicMessagesWebSearchStreamToNative,
  shouldRunWebSearchShim,
  type ActiveAnthropicMessagesWebSearchBackend,
} from '../lib/web-search-shim.ts';
import { err, ok, required } from '@floway-dev/pipeline';
import { jsonProtocolError } from '@floway-dev/upstream';

// Rewrites native Anthropic `web_search_*` tools into ordinary client tool
// calls when the selected target cannot execute Anthropic server tools (or
// when opted in via `anthropic-messages-web-search-shim`), executes local web
// search via `scope.services.localWebSearch`, and rewrites the response stream
// back into Anthropic's native `server_tool_use` / `web_search_tool_result`
// shape.
export const shimAnthropicMessagesWebSearchStage = gatewayCoreSpaces.anthropicMessages.stage.step({
  name: 'gateway:anthropic-messages:shim-web-search',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTarget.pick(req.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
      return await scope.next(req);
    }

    const prepared = prepareAnthropicMessagesWebSearchShimRequest(req.payload.body);
    if (prepared.type === 'invalid-request') {
      return {
        'http.head': null,
        response: err(buildWebSearchInvalidRequestError(prepared.message)),
      };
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
          'http.head': null,
          response: err(jsonProtocolError(
            500,
            internalAnthropicMessagesErrorPayload(toInternalDebugError(new Error(message))),
            'local',
          )),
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
      payload: { ...req.payload, body: prepared.payload },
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
      response: ok(rewritten),
    };
  },
});
