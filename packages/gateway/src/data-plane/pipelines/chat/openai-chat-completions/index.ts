import { openaiChatCompletionsAffinityEgressStage } from './affinity-egress.ts';
import {
  createEncodeOpenAIChatCompletionsHttpStage,
  openaiChatCompletionsFacts,
  openaiChatCompletionsInputError,
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsPanicResponse,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
  type EncodeOpenAIChatCompletionsHttpOptions,
} from './encode-http.ts';
import { parseOpenAIChatCompletionsHttpStage } from './parse-http.ts';
import {
  analyzeOpenAIChatCompletionsAffinity,
  openaiChatCompletionsComputeUsageStage,
  openaiChatCompletionsNormalizeUsageStage,
  openaiChatCompletionsShapeBodyStage,
  openaiChatCompletionsShapeEgressStage,
  openaiChatCompletionsTarget,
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
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';
import type {
  AnthropicMessagesUpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export {
  openaiChatCompletionsFacts,
  openaiChatCompletionsPanicResponse,
  type OpenAIChatCompletionsDelivery,
} from './encode-http.ts';
export { openaiChatCompletionsTarget } from './shape.ts';

const anthropicMessagesTargetSpace = defineGatewayOpFacts<'anthropicMessages'>();
const openaiResponsesTargetSpace = defineGatewayOpFacts<'openaiResponses'>();
const geminiGenerateContentTargetSpace = defineGatewayOpFacts<'geminiGenerateContent'>();

export interface CreateOpenAIChatCompletionsBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createOpenAIChatCompletionsBody = (
  deps: CreateOpenAIChatCompletionsBodyDeps,
): ChatBodyPipeline<'openaiChatCompletions'> => {
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  const egress = openaiChatCompletionsFacts.compose('gateway:openai-chat-completions:egress', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiChatCompletions'>({
        name: 'openai-chat-completions:measure-performance',
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
      }),
      openaiChatCompletionsComputeUsageStage,
      openaiChatCompletionsNormalizeUsageStage,
      openaiChatCompletionsShapeEgressStage,
    ],
    tail: createDispatchUpstreamStage('openaiChatCompletions', {
      name: 'openai-chat-completions:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'openaiChatCompletions'),
  });

  const routeTail = openaiChatCompletionsFacts.defineStage({
    name: 'openai-chat-completions:route-body',
    needs: CHAT_BODY_ENTRY,
    returns: CHAT_BODY_EXIT,
    into: {
      self: {
        response: { needs: CHAT_BODY_EXIT },
      },
      anthropicMessages: createTranslateEdge(anthropicMessagesTargetSpace),
      openaiResponses: createTranslateEdge(openaiResponsesTargetSpace),
      geminiGenerateContent: createTranslateEdge(geminiGenerateContentTargetSpace),
    },
    execute: async (facts, scope) => {
      const targetApi = openaiChatCompletionsTarget.pick(facts.model.endpoints);
      if (targetApi === 'openaiChatCompletions') {
        return await scope.into.self(facts);
      }

      if (targetApi === 'anthropicMessages') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'anthropicMessages',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
              { ...payload, stream: true },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              target: { body: trip.target, anthropicBeta: [] } satisfies AnthropicMessagesUpstreamPayload,
              events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
            } satisfies TranslateTrip<
              AnthropicMessagesUpstreamPayload,
              OpenAIChatCompletionsStreamEventEx,
              AnthropicMessagesStreamEventEx
            >;
          },
          renderInputError: openaiChatCompletionsInputError,
          callTarget: targetPayload => scope.into.anthropicMessages({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      if (targetApi === 'openaiResponses') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'openaiResponses',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeOpenAIChatCompletionsViaOpenAIResponses(
              { ...payload, stream: true },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
            };
          },
          renderInputError: openaiChatCompletionsInputError,
          callTarget: targetPayload => scope.into.openaiResponses({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'geminiGenerateContent',
        candidate: facts.candidate,
        payload: facts.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIChatCompletionsViaGeminiGenerateContent(
            { ...payload, stream: true },
            options,
          );
          if (trip.type === 'input-error') return trip;
          const { model: _targetModel, ...targetBody } = trip.target;
          return {
            ...trip,
            target: targetBody as GeminiGenerateContentPayload,
            events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
          };
        },
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.into.geminiGenerateContent({ ...facts, payload: targetPayload }),
      });
      return translated.answer;
    },
  });

  return openaiChatCompletionsFacts.compose('gateway:openai-chat-completions:body', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [openaiChatCompletionsShapeBodyStage],
    tail: routeTail,
    targets: {
      self: egress,
      anthropicMessages: deps.peerBodies.anthropicMessages,
      openaiResponses: deps.peerBodies.openaiResponses,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
    },
  });
};

export interface CreateOpenAIChatCompletionsEntriesDeps extends CreateOpenAIChatCompletionsBodyDeps {
  readonly body?: ChatBodyPipeline<'openaiChatCompletions'>;
  readonly encodeOptions?: EncodeOpenAIChatCompletionsHttpOptions;
}

export interface OpenAIChatCompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIChatCompletionsEntries = (
  deps: CreateOpenAIChatCompletionsEntriesDeps,
): OpenAIChatCompletionsEntries => {
  const body = deps.body ?? createOpenAIChatCompletionsBody(deps);

  const enterBodyStage = openaiChatCompletionsFacts.defineStage({
    name: 'openai-chat-completions:enter-body',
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

  const generatePipeline = openaiChatCompletionsFacts.compose('gateway:openai-chat-completions', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      createEncodeOpenAIChatCompletionsHttpStage(deps.encodeOptions),
      createResolveCandidatesStage<'openaiChatCompletions'>({
        name: 'openai-chat-completions:resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createResolveAffinityStage<'openaiChatCompletions'>({
        name: 'openai-chat-completions:resolve-affinity',
        analyze: (payload, scope) => analyzeOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: openaiChatCompletionsTarget.pick,
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      createFailoverStage<'openaiChatCompletions'>({
        name: 'openai-chat-completions:failover',
        source: 'attemptTargets',
      }),
      openaiChatCompletionsAffinityEgressStage,
    ],
    tail: enterBodyStage,
    targets: { body },
  });

  return {
    generate: compile(generatePipeline),
    panicResponse: openaiChatCompletionsPanicResponse,
  };
};
