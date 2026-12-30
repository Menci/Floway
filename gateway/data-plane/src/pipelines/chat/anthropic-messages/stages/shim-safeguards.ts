import type { GatewayServices } from '../../../common/index.ts';
import { anthropicMessagesGatewayError } from '../lib/errors.ts';
import {
  resolveSafeguardClassifierModels,
  wrapAnthropicMessagesSafeguardsStream,
  type ResolvedSafeguardModel,
} from '../lib/safeguards-classifier.ts';
import {
  findDangerousToolUseSafeguard,
  renderClassifierContext,
  renderSafeguardsTranscript,
  stripDangerousToolUseFromRequest,
} from '../lib/safeguards-transcript.ts';
import { anthropicMessagesGenerateTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Without configured `anthropicMessagesSafeguardsModels`, requests pass through
// untouched even on `shim` upstreams so cascaded gateways and native upstreams
// work out of the box. With patterns configured, `shim` (and non-Messages)
// targets pre-resolve classifiers before dialing to fail fast and strip
// `dangerous_tool_use` entries plus `dangerous-tool-use-*` beta flags; `native`
// targets forward untouched and resolve classifiers lazily only if the upstream
// omits or declines `safeguard_results`.
export const shimAnthropicMessagesSafeguardsStage = defineStep({
  name: 'gateway:anthropic-messages:shim-safeguards',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      anthropicBeta: required<readonly string[]>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      anthropicBeta: required<readonly string[]>(),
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
    const patterns = scope.services.auth.clientSettings.anthropicMessagesSafeguardsModels.value;
    if (patterns.length === 0) {
      return await scope.next(req);
    }

    const safeguardEntry = findDangerousToolUseSafeguard(req.payload);
    if (safeguardEntry === null) {
      return await scope.next(req);
    }

    const targetApi = anthropicMessagesGenerateTargetPicker.pick(req.model.endpoints);
    const isNative = targetApi === 'anthropicMessages'
      && req.model.options.anthropicMessagesSafeguards === 'native';

    let wrapMode:
      | { readonly mode: 'shim'; readonly resolvedModels: readonly ResolvedSafeguardModel[] }
      | { readonly mode: 'native-fallback'; readonly fallbackPatterns: readonly string[] };
    let outboundPayload = req.payload;
    let outboundBeta = req.anthropicBeta;

    if (!isNative) {
      const resolvedModels = await resolveSafeguardClassifierModels(scope.services, patterns);
      if (resolvedModels.length === 0) {
        return {
          response: anthropicMessagesGatewayError(
            400,
            'invalid_request_error',
            'No accessible Decision or chat model matched "Anthropic safeguards classifier models" in Floway client settings (check model rules and API key upstream access, or set the option to Off).',
          ),
        };
      }
      wrapMode = { mode: 'shim', resolvedModels };
      const stripped = stripDangerousToolUseFromRequest(req.payload, req.anthropicBeta);
      outboundPayload = stripped.payload;
      outboundBeta = stripped.anthropicBeta;
    } else {
      wrapMode = { mode: 'native-fallback', fallbackPatterns: patterns };
    }

    // Pre-render bounded scalar strings before opening the response stream so
    // the full inbound request payload stays GC-eligible during streaming.
    const classifierContextJson = renderClassifierContext(safeguardEntry.classifier_context);
    const transcript = await renderSafeguardsTranscript(req.payload.messages, scope.services.fileStore);

    const res = await scope.next({
      ...req,
      payload: outboundPayload,
      anthropicBeta: outboundBeta,
    });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const wrapped = wrapAnthropicMessagesSafeguardsStream(scope, body, {
      ...wrapMode,
      classifierContextJson,
      transcript,
    });
    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
