import {
  anthropicMessagesInputError,
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  encodeAnthropicCountTokensHttpStage,
} from './encode-http.ts';
import { parseAnthropicCountTokensHttpStage } from './parse-http.ts';
import {
  analyzeAnthropicMessagesAffinity,
  applyAnthropicRoleCompatibility,
  shapeAnthropicMessagesSharedPayload,
} from './shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  shouldRunWebSearchShim,
} from './stages/web-search-shim.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  createMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  applyRulesToAnthropicMessages,
  applyRulesToGeminiGenerateContent,
  chatTargetPicker,
  createResolveAffinityStage,
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../common/index.ts';
import {
  compile,
  err,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const anthropicMessagesCountTokensTarget = chatTargetPicker([
  'anthropicMessages',
  'geminiGenerateContent',
]);

const COUNT_TOKENS_TARGET_REQUEST = {
  'http.headers': required,
  candidate: required,
  upstream: required,
  model: required,
  payload: required,
} as const;

const COUNT_TOKENS_TARGET_RESPONSE = {
  'http.head': required,
  response: required,
} as const;

export const createAnthropicMessagesCountTokensEntry = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages:count-tokens:native-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
        name: 'anthropic-messages:count-tokens:shape-egress',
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
          let body = applyAnthropicRoleCompatibility(req.payload.body, req.model.enabledFlags);
          if (req.candidate.rules !== undefined) {
            body = applyRulesToAnthropicMessages(body, req.candidate.rules);
          }
          const payload = body === req.payload.body ? req.payload : { ...req.payload, body };
          return await scope.next(payload === req.payload ? req : { ...req, payload });
        },
      }),
      createMeteringStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens')),
    ],
  });

  const translatedGeminiEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:anthropic-messages:count-tokens:gemini-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.step({
        name: 'anthropic-messages:count-tokens:gemini-apply-rules',
        request: {
          needs: {
            candidate: required,
            payload: required,
          },
          provides: {
            payload: required,
          },
        },
        execute: async (req, scope) => {
          if (req.candidate.rules === undefined) return await scope.next(req);
          const payload = applyRulesToGeminiGenerateContent(req.payload, req.candidate.rules);
          return await scope.next(payload === req.payload ? req : { ...req, payload });
        },
      }),
      createMeteringStage('geminiGenerateContentCountTokens', {
        name: 'anthropic-messages:count-tokens:gemini-metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
        name: 'anthropic-messages:count-tokens:gemini-dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens')),
    ],
  });

  const dispatchStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.branch({
    name: 'anthropic-messages:count-tokens:route',
    request: COUNT_TOKENS_TARGET_REQUEST,
    shortCircuit: COUNT_TOKENS_TARGET_RESPONSE,
    to: {
      self: {
        request: {
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_RESPONSE,
        },
      },
      geminiGenerateContent: {
        space: gatewayCoreSpaces.geminiGenerateContentCountTokens,
        request: {
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_RESPONSE,
          provides: COUNT_TOKENS_TARGET_RESPONSE,
        },
      },
    },
    execute: async (req, scope) => {
      const targetApi = anthropicMessagesCountTokensTarget.pick(req.model.endpoints);

      let payload = req.payload;
      if (shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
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

      if (targetApi === 'anthropicMessages') {
        return await scope.to.self({ ...req, payload });
      }

      const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
        { ...payload.body, stream: true },
        { sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn) },
      );
      if (trip.type === 'input-error') {
        scope.services.dump?.error('gateway', req.candidate.upstream.id);
        return {
          'http.head': null,
          response: err(anthropicMessagesInputError(trip)),
        };
      }

      const { model: _targetModel, ...geminiPayload } = trip.target;
      scope.services.dump?.setUpstreamTargetApi('geminiGenerateContent');
      const targetRes = await scope.to.geminiGenerateContent({
        ...req,
        payload: geminiPayload,
      });

      const reshaped = reshapeTranslatedCountTokens<
        'anthropicMessagesCountTokens',
        'geminiGenerateContentCountTokens'
      >(targetRes, {
        translateError: trip.error,
        extractCount: decoded => decoded.totalTokens,
        encodeCount: input_tokens => ({ input_tokens }),
        dump: scope.services.dump,
      });
      return {
        ...targetRes,
        'http.head': reshaped['http.head'],
        response: reshaped.response,
      };
    },
  });

  const core = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages:count-tokens:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:resolve-candidates',
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createResolveAffinityStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:resolve-affinity',
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesCountTokensTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createFailoverStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:failover',
        source: 'attemptTargets',
      }),
      dispatchStage.to({
        self: nativeEgress,
        geminiGenerateContent: translatedGeminiEgress,
      }),
    ],
  });

  const pipeline = gatewayHttpSpaces.anthropicMessagesCountTokens.compose('gateway:anthropic-messages:count-tokens', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseAnthropicCountTokensHttpStage,
      encodeAnthropicCountTokensHttpStage,
      createEnterHttpCoreStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:enter-core',
      }).to({ core }),
    ],
  });

  return compile(pipeline);
};
