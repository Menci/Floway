import {
  anthropicMessagesInputError,
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  createEncodeAnthropicCountTokensHttpStage,
} from './encode-http.ts';
import { createParseAnthropicCountTokensHttpStage } from './parse-http.ts';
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
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpSpace,
  HTTP_PIPELINE_ENTRY,
  HTTP_PIPELINE_EXIT,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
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
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const anthropicMessagesCountTokensTarget = chatTargetPicker([
  'anthropicMessages',
  'geminiGenerateContent',
]);

const anthropicCountTokensSpace = defineGatewayOpSpace<'anthropicMessagesCountTokens'>();
const geminiCountTokensSpace = defineGatewayOpSpace<'geminiGenerateContentCountTokens'>();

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

export const createAnthropicMessagesCountTokensEntry = (deps: {
  readonly plugins: readonly UpstreamPlugin[];
}): CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> => {
  const nativeEgress = anthropicCountTokensSpace.compose('gateway:anthropic-messages:count-tokens:native-egress', {
    entry: COUNT_TOKENS_TARGET_ENTRY,
    exit: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      anthropicCountTokensSpace.defineStage({
        name: 'anthropic-messages:count-tokens:shape-egress',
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
        execute: async (facts, scope) => {
          let body = applyAnthropicRoleCompatibility(facts.payload.body, facts.model.enabledFlags);
          if (facts.candidate.rules !== undefined) {
            body = applyRulesToAnthropicMessages(body, facts.candidate.rules);
          }
          const payload = body === facts.payload.body ? facts.payload : { ...facts.payload, body };
          return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
        },
      }),
      createMeasurePerformanceStage<'anthropicMessagesCountTokens'>({
        name: 'anthropic-messages:count-tokens:measure-performance',
        operation: 'chat',
      }),
    ],
    tail: createDispatchUpstreamStage('anthropicMessagesCountTokens', {
      name: 'anthropic-messages:count-tokens:dispatch-upstream',
      billable: false,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens'),
  });

  const translatedGeminiEgress = geminiCountTokensSpace.compose('gateway:anthropic-messages:count-tokens:gemini-egress', {
    entry: COUNT_TOKENS_TARGET_ENTRY,
    exit: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      geminiCountTokensSpace.defineStage({
        name: 'anthropic-messages:count-tokens:gemini-apply-rules',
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
        name: 'anthropic-messages:count-tokens:gemini-measure-performance',
        operation: 'chat',
      }),
    ],
    tail: createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
      name: 'anthropic-messages:count-tokens:gemini-dispatch-upstream',
      billable: false,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens'),
  });

  const dispatchStage = anthropicCountTokensSpace.defineStage({
    name: 'anthropic-messages:count-tokens:route',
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
      geminiGenerateContent: {
        space: geminiCountTokensSpace,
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
      const targetApi = anthropicMessagesCountTokensTarget.pick(baseFacts.model.endpoints);

      let payload = baseFacts.payload;
      if (shouldRunWebSearchShim(targetApi, baseFacts.model.enabledFlags)) {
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

      payload = shapeAnthropicMessagesSharedPayload(payload, baseFacts.model.id, baseFacts.model.enabledFlags);

      if (targetApi === 'anthropicMessages') {
        return await scope.into.self({ ...baseFacts, payload });
      }

      const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
        { ...payload.body, stream: true },
        { sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn) },
      );
      if (trip.type === 'input-error') {
        scope.services.dump?.error('gateway', baseFacts.candidate.upstream.id);
        return {
          http: null,
          outcome: { kind: 'error', error: anthropicMessagesInputError(trip) },
        };
      }

      const { model: _targetModel, ...geminiPayload } = trip.target;
      scope.services.dump?.setUpstreamTargetApi('geminiGenerateContent');
      const targetAnswer = await scope.into.geminiGenerateContent({
        ...baseFacts,
        payload: geminiPayload,
      });

      const reshaped = reshapeTranslatedCountTokens<
        'anthropicMessagesCountTokens',
        'geminiGenerateContentCountTokens'
      >(targetAnswer, {
        translateError: trip.error,
        extractCount: decoded => decoded.totalTokens,
        encodeCount: input_tokens => ({ input_tokens }),
        dump: scope.services.dump,
      });
      return {
        ...targetAnswer,
        http: reshaped.http,
        outcome: reshaped.outcome,
      };
    },
  });

  const pipeline = anthropicCountTokensSpace.compose('gateway:anthropic-messages:count-tokens', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      createParseAnthropicCountTokensHttpStage(anthropicCountTokensSpace),
      createEncodeAnthropicCountTokensHttpStage(anthropicCountTokensSpace),
      createResolveCandidatesStage<'anthropicMessagesCountTokens'>({
        name: 'anthropic-messages:count-tokens:resolve-candidates',
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createResolveAffinityStage<'anthropicMessagesCountTokens'>({
        name: 'anthropic-messages:count-tokens:resolve-affinity',
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesCountTokensTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createFailoverStage<'anthropicMessagesCountTokens'>({
        name: 'anthropic-messages:count-tokens:failover',
        source: 'attemptTargets',
      }),
    ],
    tail: dispatchStage,
    targets: {
      self: nativeEgress,
      geminiGenerateContent: translatedGeminiEgress,
    },
  });

  return compile(pipeline);
};
