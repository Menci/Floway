import {
  encodeGeminiCountTokensHttpStage,
  geminiGenerateContentInputError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
} from './encode-http.ts';
import { parseGeminiCountTokensHttpStage } from './parse-http.ts';
import {
  analyzeGeminiGenerateContentAffinity,
  shapeGeminiTranslatedPayload,
} from './shape.ts';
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
  applyAnthropicRoleCompatibility,
  shapeAnthropicMessagesSharedPayload,
} from '../anthropic-messages/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
} from '../anthropic-messages/stages/web-search-shim.ts';
import {
  applyRulesToAnthropicMessages,
  applyRulesToGeminiGenerateContent,
  chatTargetPicker,
  createResolveAffinityStage,
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../common/index.ts';
import {
  err,
  required,
  type Pipeline,
} from '@floway-dev/pipeline';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import { hasFlag, type UpstreamPlugin } from '@floway-dev/upstream';

export const geminiGenerateContentCountTokensTarget = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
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

export const createGeminiGenerateContentCountTokensPipeline = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): Pipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const nativeEgress = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content:count-tokens:native-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.step({
        name: 'gemini-generate-content:count-tokens:shape-egress',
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
        name: 'gemini-generate-content:count-tokens:metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
        name: 'gemini-generate-content:count-tokens:dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens')),
    ],
  });

  const translatedAnthropicEgress = gatewayCoreSpaces.anthropicMessagesCountTokens.compose('gateway:gemini-generate-content:count-tokens:anthropic-egress', {
    request: COUNT_TOKENS_TARGET_REQUEST,
    response: COUNT_TOKENS_TARGET_RESPONSE,
    stages: [
      gatewayCoreSpaces.anthropicMessagesCountTokens.stage.step({
        name: 'gemini-generate-content:count-tokens:anthropic-shape',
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
      }),
      createMeteringStage('anthropicMessagesCountTokens', {
        name: 'gemini-generate-content:count-tokens:anthropic-metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        name: 'gemini-generate-content:count-tokens:anthropic-dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens')),
    ],
  });

  const dispatchStage = gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.branch({
    name: 'gemini-generate-content:count-tokens:route',
    request: COUNT_TOKENS_TARGET_REQUEST,
    shortCircuit: COUNT_TOKENS_TARGET_RESPONSE,
    to: {
      self: {
        response: {
          needs: COUNT_TOKENS_TARGET_RESPONSE,
        },
      },
      anthropicMessages: {
        space: gatewayCoreSpaces.anthropicMessagesCountTokens,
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
      const targetApi = geminiGenerateContentCountTokensTarget.pick(req.model.endpoints);

      if (targetApi === 'geminiGenerateContent') {
        return await scope.to.self(req);
      }

      const cleaned = shapeGeminiTranslatedPayload(req.payload);
      const trip = await routeGeminiGenerateContentViaAnthropicMessages(
        { ...cleaned, model: req.model.id },
        {
          sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
          ...(req.model.limits.max_output_tokens !== undefined
            ? { fallbackMaxOutputTokens: req.model.limits.max_output_tokens }
            : {}),
        },
      );
      if (trip.type === 'input-error') {
        scope.services.dump?.error('gateway', req.candidate.upstream.id);
        return {
          'http.head': null,
          response: err(geminiGenerateContentInputError(trip)),
        };
      }

      const { stream: _stream, ...anthropicBody } = trip.target;
      scope.services.dump?.setUpstreamTargetApi('anthropicMessages');
      const targetRes = await scope.to.anthropicMessages({
        ...req,
        payload: { body: anthropicBody, anthropicBeta: [] },
      });

      const reshaped = reshapeTranslatedCountTokens<
        'geminiGenerateContentCountTokens',
        'anthropicMessagesCountTokens'
      >(targetRes, {
        translateError: trip.error,
        fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
        // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
        extractCount: decoded => (typeof decoded.input_tokens === 'number' ? decoded.input_tokens : decoded.total_tokens),
        encodeCount: totalTokens => ({ totalTokens }),
        dump: scope.services.dump,
      });
      return {
        ...targetRes,
        'http.head': reshaped['http.head'],
        response: reshaped.response,
      };
    },
  });

  const core = gatewayCoreSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content:count-tokens:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('geminiGenerateContentCountTokens', {
        name: 'gemini-generate-content:count-tokens:resolve-candidates',
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
      }),
      createResolveAffinityStage('geminiGenerateContentCountTokens', {
        name: 'gemini-generate-content:count-tokens:resolve-affinity',
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentCountTokensTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createFailoverStage('geminiGenerateContentCountTokens', {
        name: 'gemini-generate-content:count-tokens:failover',
        source: 'attemptTargets',
      }),
      dispatchStage.to({
        self: nativeEgress,
        anthropicMessages: translatedAnthropicEgress,
      }),
    ],
  });

  return gatewayHttpSpaces.geminiGenerateContentCountTokens.compose('gateway:gemini-generate-content:count-tokens', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseGeminiCountTokensHttpStage,
      encodeGeminiCountTokensHttpStage,
      createEnterHttpCoreStage('geminiGenerateContentCountTokens', {
        name: 'gemini-generate-content:count-tokens:enter-core',
      }).to({ core }),
    ],
  });
};
