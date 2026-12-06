import { anthropicMessagesAffinityEgressStage } from './affinity-egress.ts';
import { createAnthropicMessagesCountTokensEntry } from './count-tokens.ts';
import {
  anthropicMessagesInputError,
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesSpace,
  anthropicMessagesUnsupportedModelError,
  createEncodeAnthropicMessagesHttpStage,
  type EncodeAnthropicMessagesHttpOptions,
} from './encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './parse-http.ts';
import {
  analyzeAnthropicMessagesAffinity,
  answerClaudeCodeProbeStage,
  anthropicMessagesComputeUsageStage,
  anthropicMessagesShapeBodyStage,
  anthropicMessagesShapeEgressStage,
  anthropicMessagesStreamCompletenessStage,
} from './shape.ts';
import {
  anthropicMessagesGenerateTarget,
  anthropicMessagesWebSearchShimStage,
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
  recordUsageStage,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../common/index.ts';
import {
  CHAT_BODY_ENTRY,
  CHAT_BODY_EXIT,
  createResolveAffinityStage,
  createTranslateEdge,
  executePairwiseTranslation,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  isAnthropicMessagesErrorEvent,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { anthropicMessagesPanicResponse, anthropicMessagesSpace, type AnthropicMessagesDelivery } from './encode-http.ts';
export { anthropicMessagesGenerateTarget } from './stages/web-search-shim.ts';
export { anthropicMessagesCountTokensTarget, createAnthropicMessagesCountTokensEntry } from './count-tokens.ts';

const openaiResponsesTargetSpace = defineGatewayOpSpace<'openaiResponses'>();
const openaiChatCompletionsTargetSpace = defineGatewayOpSpace<'openaiChatCompletions'>();
const geminiGenerateContentTargetSpace = defineGatewayOpSpace<'geminiGenerateContent'>();

export interface CreateAnthropicMessagesBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createAnthropicMessagesBody = (
  deps: CreateAnthropicMessagesBodyDeps,
): ChatBodyPipeline<'anthropicMessages'> => {
  const egress = anthropicMessagesSpace.compose('gateway:anthropic-messages:egress', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'anthropicMessages'>({
        name: 'anthropic-messages:measure-performance',
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isInBandError: isAnthropicMessagesErrorEvent,
      }),
      anthropicMessagesComputeUsageStage,
      anthropicMessagesShapeEgressStage,
      anthropicMessagesStreamCompletenessStage,
    ],
    tail: createDispatchUpstreamStage('anthropicMessages', {
      name: 'anthropic-messages:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessages'),
  });

  const routeTail = anthropicMessagesSpace.defineStage({
    name: 'anthropic-messages:route-body',
    needs: CHAT_BODY_ENTRY,
    returns: CHAT_BODY_EXIT,
    into: {
      self: {
        response: { needs: CHAT_BODY_EXIT },
      },
      openaiResponses: createTranslateEdge(openaiResponsesTargetSpace),
      openaiChatCompletions: createTranslateEdge(openaiChatCompletionsTargetSpace),
      geminiGenerateContent: createTranslateEdge(geminiGenerateContentTargetSpace),
    },
    execute: async (facts, scope) => {
      const targetApi = anthropicMessagesGenerateTarget.pick(facts.model.endpoints);
      if (targetApi === 'anthropicMessages') {
        return await scope.into.self(facts);
      }

      if (targetApi === 'openaiResponses') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'anthropicMessages',
          targetApi: 'openaiResponses',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: (payload, options) => routeAnthropicMessagesViaOpenAIResponses(
            { ...payload.body, stream: true },
            options,
          ),
          renderInputError: anthropicMessagesInputError,
          callTarget: targetPayload => scope.into.openaiResponses({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      if (targetApi === 'openaiChatCompletions') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'anthropicMessages',
          targetApi: 'openaiChatCompletions',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeAnthropicMessagesViaOpenAIChatCompletions(
              { ...payload.body, stream: true },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
            } satisfies TranslateTrip<
              typeof trip.target,
              AnthropicMessagesStreamEventEx,
              OpenAIChatCompletionsStreamEventEx
            >;
          },
          renderInputError: anthropicMessagesInputError,
          callTarget: targetPayload => scope.into.openaiChatCompletions({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'geminiGenerateContent',
        candidate: facts.candidate,
        payload: facts.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
            { ...payload.body, stream: true },
            options,
          );
          if (trip.type === 'input-error') return trip;
          const { model: _targetModel, ...targetBody } = trip.target;
          return {
            ...trip,
            target: targetBody as GeminiGenerateContentPayload,
          };
        },
        renderInputError: anthropicMessagesInputError,
        callTarget: targetPayload => scope.into.geminiGenerateContent({ ...facts, payload: targetPayload }),
      });
      return translated.answer;
    },
  });

  return anthropicMessagesSpace.compose('gateway:anthropic-messages:body', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      answerClaudeCodeProbeStage,
      anthropicMessagesWebSearchShimStage,
      anthropicMessagesShapeBodyStage,
    ],
    tail: routeTail,
    targets: {
      self: egress,
      openaiResponses: deps.peerBodies.openaiResponses,
      openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
    },
  });
};

export interface CreateAnthropicMessagesEntriesDeps extends CreateAnthropicMessagesBodyDeps {
  readonly body?: ChatBodyPipeline<'anthropicMessages'>;
  readonly encodeOptions?: EncodeAnthropicMessagesHttpOptions;
}

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createAnthropicMessagesEntries = (
  deps: CreateAnthropicMessagesEntriesDeps,
): AnthropicMessagesEntries => {
  const body = deps.body ?? createAnthropicMessagesBody(deps);

  const enterBodyStage = anthropicMessagesSpace.defineStage({
    name: 'anthropic-messages:enter-body',
    needs: {
      ...CHAT_BODY_ENTRY,
      modelId: required,
      attemptTarget: required,
    },
    into: {
      body: {
        request: { consumes: ['modelId', 'attemptTarget'] },
        response: { needs: CHAT_BODY_EXIT },
      },
    },
    execute: async (facts, scope) => {
      const { modelId: _modelId, attemptTarget: _attemptTarget, ...bodyFacts } = facts;
      return await scope.into.body(bodyFacts);
    },
  });

  const generatePipeline = anthropicMessagesSpace.compose('gateway:anthropic-messages', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseAnthropicMessagesHttpStage,
      createEncodeAnthropicMessagesHttpStage(deps.encodeOptions),
      createResolveCandidatesStage<'anthropicMessages'>({
        name: 'anthropic-messages:resolve-candidates',
        kind: 'chat',
        supports: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createResolveAffinityStage<'anthropicMessages'>({
        name: 'anthropic-messages:resolve-affinity',
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesGenerateTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createFailoverStage<'anthropicMessages'>({
        name: 'anthropic-messages:failover',
        source: 'attemptTargets',
      }),
      anthropicMessagesAffinityEgressStage,
    ],
    tail: enterBodyStage,
    targets: { body },
  });

  return {
    generate: compile(generatePipeline),
    countTokens: createAnthropicMessagesCountTokensEntry({ plugins: deps.plugins }),
    panicResponse: anthropicMessagesPanicResponse,
  };
};
