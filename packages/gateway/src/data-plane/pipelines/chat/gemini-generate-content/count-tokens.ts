import {
  createEncodeGeminiCountTokensHttpStage,
  geminiGenerateContentInputError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
} from './encode-http.ts';
import { createParseGeminiCountTokensHttpStage } from './parse-http.ts';
import {
  analyzeGeminiGenerateContentAffinity,
  shapeGeminiTranslatedPayload,
} from './shape.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpFacts,
  HTTP_PIPELINE_ENTRY,
  HTTP_PIPELINE_EXIT,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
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
  required,
  type Pipeline,
} from '@floway-dev/pipeline';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import { hasFlag, type UpstreamPlugin } from '@floway-dev/upstream';

export const geminiGenerateContentCountTokensTarget = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
]);

const geminiCountTokensFacts = defineGatewayOpFacts<'geminiGenerateContentCountTokens'>();
const anthropicCountTokensFacts = defineGatewayOpFacts<'anthropicMessagesCountTokens'>();

const COUNT_TOKENS_TARGET_ENTRY = {
  'http.headers': required,
  candidate: required,
  upstream: required,
  model: required,
  payload: required,
} as const;

const COUNT_TOKENS_TARGET_EXIT = {
  http: required,
  outcome: required,
} as const;

export const createGeminiGenerateContentCountTokensPipeline = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): Pipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> => {
  const nativeEgress = geminiCountTokensFacts.compose('gateway:gemini-generate-content:count-tokens:native-egress', {
    entry: COUNT_TOKENS_TARGET_ENTRY,
    exit: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      geminiCountTokensFacts.defineStage({
        name: 'gemini-generate-content:count-tokens:shape-egress',
        needs: {
          candidate: required,
          payload: required,
        },
        through: {
          request: {
            provides: {
              payload: required,
            },
          },
        },
        execute: async (facts, scope) => {
          if (facts.candidate.rules === undefined) return await scope.next(facts);
          const payload = applyRulesToGeminiGenerateContent(facts.payload, facts.candidate.rules);
          return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
        },
      }),
      createMeasurePerformanceStage<'geminiGenerateContentCountTokens'>({
        name: 'gemini-generate-content:count-tokens:measure-performance',
        operation: 'chat',
      }),
    ],
    tail: createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
      name: 'gemini-generate-content:count-tokens:dispatch-upstream',
      billable: false,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens'),
  });

  const translatedAnthropicEgress = anthropicCountTokensFacts.compose('gateway:gemini-generate-content:count-tokens:anthropic-egress', {
    entry: COUNT_TOKENS_TARGET_ENTRY,
    exit: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      anthropicCountTokensFacts.defineStage({
        name: 'gemini-generate-content:count-tokens:anthropic-shape',
        needs: {
          candidate: required,
          model: required,
          payload: required,
        },
        through: {
          request: {
            provides: {
              payload: required,
            },
          },
        },
        returns: COUNT_TOKENS_TARGET_EXIT,
        execute: async (facts, scope) => {
          let payload = facts.payload;
          if (hasFlag(facts.model.enabledFlags, 'anthropic-messages-web-search-shim')) {
            const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload.body);
            if (prepared.type === 'invalid-request') {
              return {
                http: null,
                outcome: { kind: 'error', error: buildWebSearchInvalidRequestError(prepared.message) },
              };
            }
            if (prepared.payload !== payload.body) {
              payload = { ...payload, body: prepared.payload };
            }
          }
          payload = shapeAnthropicMessagesSharedPayload(payload, facts.model.id, facts.model.enabledFlags);
          let body = applyAnthropicRoleCompatibility(payload.body, facts.model.enabledFlags);
          if (facts.candidate.rules !== undefined) {
            body = applyRulesToAnthropicMessages(body, facts.candidate.rules);
          }
          const finalPayload = body === payload.body ? payload : { ...payload, body };
          return await scope.next(finalPayload === facts.payload ? facts : { ...facts, payload: finalPayload });
        },
      }),
      createMeasurePerformanceStage<'anthropicMessagesCountTokens'>({
        name: 'gemini-generate-content:count-tokens:anthropic-measure-performance',
        operation: 'chat',
      }),
    ],
    tail: createDispatchUpstreamStage('anthropicMessagesCountTokens', {
      name: 'gemini-generate-content:count-tokens:anthropic-dispatch-upstream',
      billable: false,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
  });

  const dispatchStage = geminiCountTokensFacts.defineStage({
    name: 'gemini-generate-content:count-tokens:route',
    needs: {
      ...COUNT_TOKENS_TARGET_ENTRY,
      modelId: required,
      attemptTarget: required,
    },
    returns: COUNT_TOKENS_TARGET_EXIT,
    into: {
      self: {
        request: {
          consumes: ['modelId', 'attemptTarget'],
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_EXIT,
        },
      },
      anthropicMessages: {
        space: anthropicCountTokensFacts,
        request: {
          consumes: ['modelId', 'attemptTarget'],
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_EXIT,
          provides: COUNT_TOKENS_TARGET_EXIT,
        },
      },
    },
    execute: async (facts, scope) => {
      const { modelId: _modelId, attemptTarget: _attemptTarget, ...baseFacts } = facts;
      const targetApi = geminiGenerateContentCountTokensTarget.pick(baseFacts.model.endpoints);

      if (targetApi === 'geminiGenerateContent') {
        return await scope.into.self(baseFacts);
      }

      const cleaned = shapeGeminiTranslatedPayload(baseFacts.payload);
      const trip = await routeGeminiGenerateContentViaAnthropicMessages(
        { ...cleaned, model: baseFacts.model.id },
        {
          sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
          ...(baseFacts.model.limits.max_output_tokens !== undefined
            ? { fallbackMaxOutputTokens: baseFacts.model.limits.max_output_tokens }
            : {}),
        },
      );
      if (trip.type === 'input-error') {
        scope.services.dump?.error('gateway', baseFacts.candidate.upstream.id);
        return {
          http: null,
          outcome: { kind: 'error', error: geminiGenerateContentInputError(trip) },
        };
      }

      const { stream: _stream, ...anthropicBody } = trip.target;
      scope.services.dump?.setUpstreamTargetApi('anthropicMessages');
      const targetAnswer = await scope.into.anthropicMessages({
        ...baseFacts,
        payload: { body: anthropicBody, anthropicBeta: [] },
      });

      const reshaped = reshapeTranslatedCountTokens<
        'geminiGenerateContentCountTokens',
        'anthropicMessagesCountTokens'
      >(targetAnswer, {
        translateError: trip.error,
        fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
        // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
        extractCount: decoded => (typeof decoded.input_tokens === 'number' ? decoded.input_tokens : decoded.total_tokens),
        encodeCount: totalTokens => ({ totalTokens }),
        dump: scope.services.dump,
      });
      return {
        ...targetAnswer,
        http: reshaped.http,
        outcome: reshaped.outcome,
      };
    },
  });

  return geminiCountTokensFacts.compose('gateway:gemini-generate-content:count-tokens', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      createParseGeminiCountTokensHttpStage(geminiCountTokensFacts),
      createEncodeGeminiCountTokensHttpStage(geminiCountTokensFacts),
      createResolveCandidatesStage<'geminiGenerateContentCountTokens'>({
        name: 'gemini-generate-content:count-tokens:resolve-candidates',
        kind: 'chat',
        supports: candidate => geminiGenerateContentCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
      }),
      createResolveAffinityStage<'geminiGenerateContentCountTokens'>({
        name: 'gemini-generate-content:count-tokens:resolve-affinity',
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentCountTokensTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createFailoverStage<'geminiGenerateContentCountTokens'>({
        name: 'gemini-generate-content:count-tokens:failover',
        source: 'attemptTargets',
      }),
    ],
    tail: dispatchStage,
    targets: {
      self: nativeEgress,
      anthropicMessages: translatedAnthropicEgress,
    },
  });
};
