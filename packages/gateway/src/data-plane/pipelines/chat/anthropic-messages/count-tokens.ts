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
  createMeteringStage,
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
    request: COUNT_TOKENS_TARGET_ENTRY,
    response: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      anthropicCountTokensSpace.stage.step({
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
        execute: async (facts, scope) => {
          let body = applyAnthropicRoleCompatibility(facts.payload.body, facts.model.enabledFlags);
          if (facts.candidate.rules !== undefined) {
            body = applyRulesToAnthropicMessages(body, facts.candidate.rules);
          }
          const payload = body === facts.payload.body ? facts.payload : { ...facts.payload, body };
          return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
        },
      }),
      createMeteringStage<'anthropicMessagesCountTokens'>({
        name: 'anthropic-messages:count-tokens:metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        name: 'anthropic-messages:count-tokens:dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessagesCountTokens')),
    ],
  });

  const translatedGeminiEgress = geminiCountTokensSpace.compose('gateway:anthropic-messages:count-tokens:gemini-egress', {
    request: COUNT_TOKENS_TARGET_ENTRY,
    response: COUNT_TOKENS_TARGET_EXIT,
    stages: [
      geminiCountTokensSpace.stage.step({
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
        execute: async (facts, scope) => {
          if (facts.candidate.rules === undefined) return await scope.next(facts);
          const payload = applyRulesToGeminiGenerateContent(facts.payload, facts.candidate.rules);
          return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
        },
      }),
      createMeteringStage<'geminiGenerateContentCountTokens'>({
        name: 'anthropic-messages:count-tokens:gemini-metering',
        operation: 'chat',
      }),
      createDispatchUpstreamStage('geminiGenerateContentCountTokens', {
        name: 'anthropic-messages:count-tokens:gemini-dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContentCountTokens')),
    ],
  });

  const dispatchStage = anthropicCountTokensSpace.stage.branch({
    name: 'anthropic-messages:count-tokens:route',
    request: COUNT_TOKENS_TARGET_ENTRY,
    shortCircuit: COUNT_TOKENS_TARGET_EXIT,
    to: {
      self: {
        request: {
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_EXIT,
        },
      },
      geminiGenerateContent: {
        space: geminiCountTokensSpace,
        request: {
          provides: { payload: required },
        },
        response: {
          needs: COUNT_TOKENS_TARGET_EXIT,
          provides: COUNT_TOKENS_TARGET_EXIT,
        },
      },
    },
    execute: async (facts, scope) => {
      const targetApi = anthropicMessagesCountTokensTarget.pick(facts.model.endpoints);

      let payload = facts.payload;
      if (shouldRunWebSearchShim(targetApi, facts.model.enabledFlags)) {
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

      if (targetApi === 'anthropicMessages') {
        return await scope.to.self({ ...facts, payload });
      }

      const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
        { ...payload.body, stream: true },
        { sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn) },
      );
      if (trip.type === 'input-error') {
        scope.services.dump?.error('gateway', facts.candidate.upstream.id);
        return {
          http: null,
          outcome: { kind: 'error', error: anthropicMessagesInputError(trip) },
        };
      }

      const { model: _targetModel, ...geminiPayload } = trip.target;
      scope.services.dump?.setUpstreamTargetApi('geminiGenerateContent');
      const targetAnswer = await scope.to.geminiGenerateContent({
        ...facts,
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
    request: HTTP_PIPELINE_ENTRY,
    response: HTTP_PIPELINE_EXIT,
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
      dispatchStage.to({
        self: nativeEgress,
        geminiGenerateContent: translatedGeminiEgress,
      }),
    ],
  });

  return compile(pipeline);
};
