import { anthropicMessagesAffinityEgressStage } from './affinity-egress.ts';
import { createAnthropicMessagesCountTokensEntry } from './count-tokens.ts';
import {
  anthropicMessagesInputError,
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  createEncodeAnthropicMessagesHttpStage,
  type EncodeAnthropicMessagesHttpOptions,
} from './encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './parse-http.ts';
import {
  analyzeAnthropicMessagesAffinity,
  answerClaudeCodeProbeStage,
  anthropicMessagesShapeBodyStage,
  anthropicMessagesShapeEgressStage,
  anthropicMessagesStreamCompletenessStage,
  anthropicMessagesUsageOptions,
} from './shape.ts';
import {
  anthropicMessagesGenerateTarget,
  anthropicMessagesWebSearchShimStage,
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
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createResolveAffinityStage,
  createTranslateEdge,
  executePairwiseTranslation,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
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

export { anthropicMessagesPanicResponse } from './encode-http.ts';
export type { AnthropicMessagesDelivery } from '../../common/index.ts';
export { anthropicMessagesGenerateTarget } from './stages/web-search-shim.ts';
export { anthropicMessagesCountTokensTarget, createAnthropicMessagesCountTokensEntry } from './count-tokens.ts';

export interface CreateAnthropicMessagesBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createAnthropicMessagesBody = (
  deps: CreateAnthropicMessagesBodyDeps,
): ChatBodyPipeline<'anthropicMessages'> => {
  const egress = gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createMeteringStage('anthropicMessages', {
        name: 'anthropic-messages:metering',
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isInBandError: isAnthropicMessagesErrorEvent,
        usage: anthropicMessagesUsageOptions,
      }),
      anthropicMessagesShapeEgressStage,
      anthropicMessagesStreamCompletenessStage,
      createDispatchUpstreamStage('anthropicMessages', {
        name: 'anthropic-messages:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessages')),
    ],
  });

  const routeTail = gatewayCoreSpaces.anthropicMessages.stage.branch({
    name: 'anthropic-messages:route-body',
    request: CHAT_BODY_REQUEST,
    shortCircuit: CHAT_BODY_RESPONSE,
    to: {
      self: {
        response: { needs: CHAT_BODY_RESPONSE },
      },
      openaiResponses: createTranslateEdge('openaiResponses'),
      openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
      geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
    },
    execute: async (req, scope) => {
      const targetApi = anthropicMessagesGenerateTarget.pick(req.model.endpoints);
      if (targetApi === 'anthropicMessages') {
        return await scope.to.self(req);
      }

      if (targetApi === 'openaiResponses') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'anthropicMessages',
          targetApi: 'openaiResponses',
          candidate: req.candidate,
          payload: req.payload,
          scope,
          translate: (payload, options) => routeAnthropicMessagesViaOpenAIResponses(
            { ...payload.body, stream: true },
            options,
          ),
          renderInputError: anthropicMessagesInputError,
          callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      if (targetApi === 'openaiChatCompletions') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'anthropicMessages',
          targetApi: 'openaiChatCompletions',
          candidate: req.candidate,
          payload: req.payload,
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
          callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'geminiGenerateContent',
        candidate: req.candidate,
        payload: req.payload,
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
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
      return translated.response;
    },
  });

  return gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      answerClaudeCodeProbeStage,
      anthropicMessagesWebSearchShimStage,
      anthropicMessagesShapeBodyStage,
      routeTail.to({
        self: egress,
        openaiResponses: deps.peerBodies.openaiResponses,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateAnthropicMessagesEntriesDeps extends CreateAnthropicMessagesBodyDeps {
  readonly body?: ChatBodyPipeline<'anthropicMessages'>;
  readonly encodeOptions?: EncodeAnthropicMessagesHttpOptions;
}

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createAnthropicMessagesEntries = (
  deps: CreateAnthropicMessagesEntriesDeps,
): AnthropicMessagesEntries => {
  const body = deps.body ?? createAnthropicMessagesBody(deps);

  const enterBodyStage = gatewayCoreSpaces.anthropicMessages.stage.branch({
    name: 'anthropic-messages:enter-body',
    request: CHAT_BODY_REQUEST,
    to: { body: { response: { needs: CHAT_BODY_RESPONSE } } },
    execute: async (req, scope) => await scope.to.body(req),
  });

  const core = gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('anthropicMessages', {
        name: 'anthropic-messages:resolve-candidates',
        kind: 'chat',
        supports: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createResolveAffinityStage('anthropicMessages', {
        name: 'anthropic-messages:resolve-affinity',
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesGenerateTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createFailoverStage('anthropicMessages', {
        name: 'anthropic-messages:failover',
        source: 'attemptTargets',
      }),
      anthropicMessagesAffinityEgressStage,
      enterBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.anthropicMessages.compose('gateway:anthropic-messages', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseAnthropicMessagesHttpStage,
      createEncodeAnthropicMessagesHttpStage(deps.encodeOptions),
      createEnterHttpCoreStage('anthropicMessages', {
        name: 'anthropic-messages:enter-core',
      }).to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    countTokens: createAnthropicMessagesCountTokensEntry({ plugins: deps.plugins }),
    panicResponse: anthropicMessagesPanicResponse,
  };
};
