import { openaiChatCompletionsAffinityEgressStage } from './affinity-egress.ts';
import {
  createEncodeOpenAIChatCompletionsHttpStage,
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
  openaiChatCompletionsNormalizeUsageStage,
  openaiChatCompletionsShapeBodyStage,
  openaiChatCompletionsShapeEgressStage,
  openaiChatCompletionsTarget,
  openaiChatCompletionsUsageOptions,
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
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createResolveAffinityStage,
  createTranslateEdge,
  executePairwiseTranslation,
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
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

export { openaiChatCompletionsPanicResponse } from './encode-http.ts';
export type { OpenAIChatCompletionsDelivery } from '../../common/index.ts';
export { openaiChatCompletionsTarget } from './shape.ts';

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
  const egress = gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createMeteringStage('openaiChatCompletions', {
        name: 'openai-chat-completions:metering',
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
        usage: openaiChatCompletionsUsageOptions,
      }),
      openaiChatCompletionsNormalizeUsageStage,
      openaiChatCompletionsShapeEgressStage,
      createDispatchUpstreamStage('openaiChatCompletions', {
        name: 'openai-chat-completions:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'openaiChatCompletions')),
    ],
  });

  const routeTail = gatewayCoreSpaces.openaiChatCompletions.stage.branch({
    name: 'openai-chat-completions:route-body',
    request: CHAT_BODY_REQUEST,
    shortCircuit: CHAT_BODY_RESPONSE,
    to: {
      self: {
        response: { needs: CHAT_BODY_RESPONSE },
      },
      anthropicMessages: createTranslateEdge('anthropicMessages'),
      openaiResponses: createTranslateEdge('openaiResponses'),
      geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
    },
    execute: async (req, scope) => {
      const targetApi = openaiChatCompletionsTarget.pick(req.model.endpoints);
      if (targetApi === 'openaiChatCompletions') {
        return await scope.to.self(req);
      }

      if (targetApi === 'anthropicMessages') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'anthropicMessages',
          candidate: req.candidate,
          payload: req.payload,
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
          callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      if (targetApi === 'openaiResponses') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'openaiResponses',
          candidate: req.candidate,
          payload: req.payload,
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
          callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'geminiGenerateContent',
        candidate: req.candidate,
        payload: req.payload,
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
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
      return translated.response;
    },
  });

  return gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      openaiChatCompletionsShapeBodyStage,
      routeTail.to({
        self: egress,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        openaiResponses: deps.peerBodies.openaiResponses,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateOpenAIChatCompletionsEntriesDeps extends CreateOpenAIChatCompletionsBodyDeps {
  readonly body?: ChatBodyPipeline<'openaiChatCompletions'>;
  readonly encodeOptions?: EncodeOpenAIChatCompletionsHttpOptions;
}

export interface OpenAIChatCompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIChatCompletionsEntries = (
  deps: CreateOpenAIChatCompletionsEntriesDeps,
): OpenAIChatCompletionsEntries => {
  const body = deps.body ?? createOpenAIChatCompletionsBody(deps);

  const enterBodyStage = gatewayCoreSpaces.openaiChatCompletions.stage.branch({
    name: 'openai-chat-completions:enter-body',
    request: CHAT_BODY_REQUEST,
    to: { body: { response: { needs: CHAT_BODY_RESPONSE } } },
    execute: async (req, scope) => await scope.to.body(req),
  });

  const core = gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiChatCompletions', {
        name: 'openai-chat-completions:resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiChatCompletions', {
        name: 'openai-chat-completions:resolve-affinity',
        analyze: (payload, scope) => analyzeOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: openaiChatCompletionsTarget.pick,
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      createFailoverStage('openaiChatCompletions', {
        name: 'openai-chat-completions:failover',
        source: 'attemptTargets',
      }),
      openaiChatCompletionsAffinityEgressStage,
      enterBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      createEncodeOpenAIChatCompletionsHttpStage(deps.encodeOptions),
      createEnterHttpCoreStage('openaiChatCompletions', {
        name: 'openai-chat-completions:enter-core',
      }).to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    panicResponse: openaiChatCompletionsPanicResponse,
  };
};
