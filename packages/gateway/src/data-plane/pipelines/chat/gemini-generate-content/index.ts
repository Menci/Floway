import { geminiGenerateContentAffinityEgressStage } from './affinity-egress.ts';
import { createGeminiGenerateContentCountTokensPipeline } from './count-tokens.ts';
import {
  createEncodeGeminiGenerateContentHttpStage,
  geminiGenerateContentInputError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentPanicResponse,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentUnsupportedModelError,
  type EncodeGeminiGenerateContentHttpOptions,
} from './encode-http.ts';
import {
  parseGeminiGenerateContentHttpStage,
  parseGeminiGenerateContentUrl,
} from './parse-http.ts';
import {
  analyzeGeminiGenerateContentAffinity,
  geminiGenerateContentGenerateTarget,
  geminiGenerateContentShapeBodyStage,
  geminiGenerateContentShapeEgressStage,
  geminiGenerateContentStreamCompletenessStage,
  geminiGenerateContentUsageOptions,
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
  gatewayHttpBaseSpace,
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
  isGeminiGenerateContentFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import {
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';
import type {
  AnthropicMessagesUpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export { geminiGenerateContentPanicResponse } from './encode-http.ts';
export type { GeminiGenerateContentDelivery } from '../../common/index.ts';
export { parseGeminiGenerateContentUrl } from './parse-http.ts';
export { geminiGenerateContentGenerateTarget } from './shape.ts';
export {
  createGeminiGenerateContentCountTokensPipeline,
  geminiGenerateContentCountTokensTarget,
} from './count-tokens.ts';

export interface CreateGeminiGenerateContentBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createGeminiGenerateContentBody = (
  deps: CreateGeminiGenerateContentBodyDeps,
): ChatBodyPipeline<'geminiGenerateContent'> => {
  const egress = gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createMeteringStage('geminiGenerateContent', {
        name: 'gemini-generate-content:metering',
        operation: 'chat',
        isFirstOutputToken: isGeminiGenerateContentFirstOutputToken,
        isInBandError: isGeminiGenerateContentErrorEvent,
        usage: geminiGenerateContentUsageOptions,
      }),
      geminiGenerateContentShapeEgressStage,
      geminiGenerateContentStreamCompletenessStage,
      createDispatchUpstreamStage('geminiGenerateContent', {
        name: 'gemini-generate-content:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContent')),
    ],
  });

  const routeTail = gatewayCoreSpaces.geminiGenerateContent.stage.branch({
    name: 'gemini-generate-content:route-body',
    request: CHAT_BODY_REQUEST,
    shortCircuit: CHAT_BODY_RESPONSE,
    to: {
      self: {
        response: { needs: CHAT_BODY_RESPONSE },
      },
      openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
      anthropicMessages: createTranslateEdge('anthropicMessages'),
      openaiResponses: createTranslateEdge('openaiResponses'),
    },
    execute: async (req, scope) => {
      const targetApi = geminiGenerateContentGenerateTarget.pick(req.model.endpoints);
      if (targetApi === 'geminiGenerateContent') {
        return await scope.to.self(req);
      }

      if (targetApi === 'openaiChatCompletions') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'geminiGenerateContent',
          targetApi: 'openaiChatCompletions',
          candidate: req.candidate,
          payload: req.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeGeminiGenerateContentViaOpenAIChatCompletions(
              { ...payload, model: req.model.id },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
            } satisfies TranslateTrip<
              typeof trip.target,
              GeminiGenerateContentStreamEvent,
              OpenAIChatCompletionsStreamEventEx
            >;
          },
          renderInputError: geminiGenerateContentInputError,
          callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      if (targetApi === 'anthropicMessages') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'geminiGenerateContent',
          targetApi: 'anthropicMessages',
          candidate: req.candidate,
          payload: req.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeGeminiGenerateContentViaAnthropicMessages(
              { ...payload, model: req.model.id },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              target: { body: trip.target, anthropicBeta: [] } satisfies AnthropicMessagesUpstreamPayload,
            };
          },
          renderInputError: geminiGenerateContentInputError,
          callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
        });
        return translated.response;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiResponses',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeGeminiGenerateContentViaOpenAIResponses(
          { ...payload, model: req.model.id },
          options,
        ),
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
      });
      return translated.response;
    },
  });

  return gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      geminiGenerateContentShapeBodyStage,
      routeTail.to({
        self: egress,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        openaiResponses: deps.peerBodies.openaiResponses,
      }),
    ],
  });
};

export interface CreateGeminiGenerateContentEntriesDeps extends CreateGeminiGenerateContentBodyDeps {
  readonly body?: ChatBodyPipeline<'geminiGenerateContent'>;
  readonly encodeOptions?: EncodeGeminiGenerateContentHttpOptions;
}

export interface GeminiGenerateContentEntries {
  readonly action: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createGeminiGenerateContentEntries = (
  deps: CreateGeminiGenerateContentEntriesDeps,
): GeminiGenerateContentEntries => {
  const body = deps.body ?? createGeminiGenerateContentBody(deps);

  const enterBodyStage = gatewayCoreSpaces.geminiGenerateContent.stage.branch({
    name: 'gemini-generate-content:enter-body',
    request: CHAT_BODY_REQUEST,
    to: { body: { response: { needs: CHAT_BODY_RESPONSE } } },
    execute: async (req, scope) => await scope.to.body(req),
  });

  const core = gatewayCoreSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('geminiGenerateContent', {
        name: 'gemini-generate-content:resolve-candidates',
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createResolveAffinityStage('geminiGenerateContent', {
        name: 'gemini-generate-content:resolve-affinity',
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentGenerateTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createFailoverStage('geminiGenerateContent', {
        name: 'gemini-generate-content:failover',
        source: 'attemptTargets',
      }),
      geminiGenerateContentAffinityEgressStage,
      enterBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.geminiGenerateContent.compose('gateway:gemini-generate-content', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseGeminiGenerateContentHttpStage,
      createEncodeGeminiGenerateContentHttpStage(deps.encodeOptions),
      createEnterHttpCoreStage('geminiGenerateContent', {
        name: 'gemini-generate-content:enter-core',
      }).to({ core }),
    ],
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline({ plugins: deps.plugins });

  const actionRouterPipeline = gatewayHttpBaseSpace.compose('gateway:gemini-generate-content:action', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      gatewayHttpBaseSpace.stage.branch({
        name: 'gemini-generate-content:route-action',
        request: HTTP_PIPELINE_REQUEST,
        shortCircuit: HTTP_PIPELINE_RESPONSE,
        to: {
          generate: { response: { needs: HTTP_PIPELINE_RESPONSE } },
          countTokens: { response: { needs: HTTP_PIPELINE_RESPONSE } },
        },
        execute: async (req, scope) => {
          const parsed = parseGeminiGenerateContentUrl(req['http.url']);
          if (!parsed.ok) {
            scope.services.dump?.error('gateway');
            const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
            return {
              'http.head': {
                status: payload.error.code,
                headers: [['content-type', 'application/json']],
              },
              'http.body': { kind: 'json', value: payload },
            };
          }
          if (parsed.value.action === 'countTokens') {
            return await scope.to.countTokens(req);
          }
          if (parsed.value.action === 'generateContent' || parsed.value.action === 'streamGenerateContent') {
            return await scope.to.generate(req);
          }
          scope.services.dump?.error('gateway');
          const payload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${parsed.value.action}`);
          return {
            'http.head': {
              status: payload.error.code,
              headers: [['content-type', 'application/json']],
            },
            'http.body': { kind: 'json', value: payload },
          };
        },
      }).to({
        generate: generatePipeline,
        countTokens: countTokensPipeline,
      }),
    ],
  });

  return {
    action: compile(actionRouterPipeline),
    generate: compile(generatePipeline),
    countTokens: compile(countTokensPipeline),
    panicResponse: geminiGenerateContentPanicResponse,
  };
};
