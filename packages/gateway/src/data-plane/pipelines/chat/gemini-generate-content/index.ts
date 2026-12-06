import { geminiGenerateContentAffinityEgressStage } from './affinity-egress.ts';
import { createGeminiGenerateContentCountTokensPipeline } from './count-tokens.ts';
import {
  createEncodeGeminiGenerateContentHttpStage,
  geminiGenerateContentInputError,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentPanicResponse,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentRpcErrorPayload,
  geminiGenerateContentSpace,
  geminiGenerateContentUnsupportedModelError,
  type EncodeGeminiGenerateContentHttpOptions,
} from './encode-http.ts';
import {
  parseGeminiGenerateContentHttpStage,
  parseGeminiGenerateContentUrl,
} from './parse-http.ts';
import {
  analyzeGeminiGenerateContentAffinity,
  geminiGenerateContentComputeUsageStage,
  geminiGenerateContentGenerateTarget,
  geminiGenerateContentShapeBodyStage,
  geminiGenerateContentShapeEgressStage,
  geminiGenerateContentStreamCompletenessStage,
} from './shape.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpSpace,
  gatewayBaseSpace,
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
  isGeminiGenerateContentFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  required,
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
import {
  encodeJsonBody,
  type AnthropicMessagesUpstreamPayload,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

export {
  geminiGenerateContentPanicResponse,
  geminiGenerateContentSpace,
  type GeminiGenerateContentDelivery,
} from './encode-http.ts';
export { parseGeminiGenerateContentUrl } from './parse-http.ts';
export { geminiGenerateContentGenerateTarget } from './shape.ts';
export {
  createGeminiGenerateContentCountTokensPipeline,
  geminiGenerateContentCountTokensTarget,
} from './count-tokens.ts';

const openaiChatCompletionsTargetSpace = defineGatewayOpSpace<'openaiChatCompletions'>();
const anthropicMessagesTargetSpace = defineGatewayOpSpace<'anthropicMessages'>();
const openaiResponsesTargetSpace = defineGatewayOpSpace<'openaiResponses'>();

export interface CreateGeminiGenerateContentBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createGeminiGenerateContentBody = (
  deps: CreateGeminiGenerateContentBodyDeps,
): ChatBodyPipeline<'geminiGenerateContent'> => {
  const egress = geminiGenerateContentSpace.compose('gateway:gemini-generate-content:egress', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'geminiGenerateContent'>({
        name: 'gemini-generate-content:measure-performance',
        operation: 'chat',
        isFirstOutputToken: isGeminiGenerateContentFirstOutputToken,
        isInBandError: isGeminiGenerateContentErrorEvent,
      }),
      geminiGenerateContentComputeUsageStage,
      geminiGenerateContentShapeEgressStage,
      geminiGenerateContentStreamCompletenessStage,
    ],
    tail: createDispatchUpstreamStage('geminiGenerateContent', {
      name: 'gemini-generate-content:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(deps.plugins, 'geminiGenerateContent'),
  });

  const routeTail = geminiGenerateContentSpace.defineStage({
    name: 'gemini-generate-content:route-body',
    needs: CHAT_BODY_ENTRY,
    returns: CHAT_BODY_EXIT,
    into: {
      self: {
        response: { needs: CHAT_BODY_EXIT },
      },
      openaiChatCompletions: createTranslateEdge(openaiChatCompletionsTargetSpace),
      anthropicMessages: createTranslateEdge(anthropicMessagesTargetSpace),
      openaiResponses: createTranslateEdge(openaiResponsesTargetSpace),
    },
    execute: async (facts, scope) => {
      const targetApi = geminiGenerateContentGenerateTarget.pick(facts.model.endpoints);
      if (targetApi === 'geminiGenerateContent') {
        return await scope.into.self(facts);
      }

      if (targetApi === 'openaiChatCompletions') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'geminiGenerateContent',
          targetApi: 'openaiChatCompletions',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeGeminiGenerateContentViaOpenAIChatCompletions(
              { ...payload, model: facts.model.id },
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
          callTarget: targetPayload => scope.into.openaiChatCompletions({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      if (targetApi === 'anthropicMessages') {
        const translated = await executePairwiseTranslation({
          sourceApi: 'geminiGenerateContent',
          targetApi: 'anthropicMessages',
          candidate: facts.candidate,
          payload: facts.payload,
          scope,
          translate: async (payload, options) => {
            const trip = await routeGeminiGenerateContentViaAnthropicMessages(
              { ...payload, model: facts.model.id },
              options,
            );
            if (trip.type === 'input-error') return trip;
            return {
              ...trip,
              target: { body: trip.target, anthropicBeta: [] } satisfies AnthropicMessagesUpstreamPayload,
            };
          },
          renderInputError: geminiGenerateContentInputError,
          callTarget: targetPayload => scope.into.anthropicMessages({ ...facts, payload: targetPayload }),
        });
        return translated.answer;
      }

      const translated = await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiResponses',
        candidate: facts.candidate,
        payload: facts.payload,
        scope,
        translate: (payload, options) => routeGeminiGenerateContentViaOpenAIResponses(
          { ...payload, model: facts.model.id },
          options,
        ),
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.into.openaiResponses({ ...facts, payload: targetPayload }),
      });
      return translated.answer;
    },
  });

  return geminiGenerateContentSpace.compose('gateway:gemini-generate-content:body', {
    entry: CHAT_BODY_ENTRY,
    exit: CHAT_BODY_EXIT,
    stages: [geminiGenerateContentShapeBodyStage],
    tail: routeTail,
    targets: {
      self: egress,
      openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
      anthropicMessages: deps.peerBodies.anthropicMessages,
      openaiResponses: deps.peerBodies.openaiResponses,
    },
  });
};

export interface CreateGeminiGenerateContentEntriesDeps extends CreateGeminiGenerateContentBodyDeps {
  readonly body?: ChatBodyPipeline<'geminiGenerateContent'>;
  readonly encodeOptions?: EncodeGeminiGenerateContentHttpOptions;
}

export interface GeminiGenerateContentEntries {
  readonly action: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly generate: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createGeminiGenerateContentEntries = (
  deps: CreateGeminiGenerateContentEntriesDeps,
): GeminiGenerateContentEntries => {
  const body = deps.body ?? createGeminiGenerateContentBody(deps);

  const enterBodyStage = geminiGenerateContentSpace.defineStage({
    name: 'gemini-generate-content:enter-body',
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

  const generatePipeline = geminiGenerateContentSpace.compose('gateway:gemini-generate-content', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      parseGeminiGenerateContentHttpStage,
      createEncodeGeminiGenerateContentHttpStage(deps.encodeOptions),
      createResolveCandidatesStage<'geminiGenerateContent'>({
        name: 'gemini-generate-content:resolve-candidates',
        kind: 'chat',
        supports: candidate => geminiGenerateContentGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: geminiGenerateContentMissingModelError,
        unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
      }),
      createResolveAffinityStage<'geminiGenerateContent'>({
        name: 'gemini-generate-content:resolve-affinity',
        analyze: (payload, scope) => analyzeGeminiGenerateContentAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: geminiGenerateContentGenerateTarget.pick,
        routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
      }),
      createFailoverStage<'geminiGenerateContent'>({
        name: 'gemini-generate-content:failover',
        source: 'attemptTargets',
      }),
      geminiGenerateContentAffinityEgressStage,
    ],
    tail: enterBodyStage,
    targets: { body },
  });

  const countTokensPipeline = createGeminiGenerateContentCountTokensPipeline({ plugins: deps.plugins });

  const actionRouterPipeline = gatewayBaseSpace.compose('gateway:gemini-generate-content:action', {
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    tail: gatewayBaseSpace.defineStage({
      name: 'gemini-generate-content:route-action',
      needs: HTTP_PIPELINE_ENTRY,
      returns: HTTP_PIPELINE_EXIT,
      into: {
        generate: { response: { needs: HTTP_PIPELINE_EXIT } },
        countTokens: { response: { needs: HTTP_PIPELINE_EXIT } },
      },
      execute: async (facts, scope) => {
        const parsed = parseGeminiGenerateContentUrl(facts['http.url']);
        if (!parsed.ok) {
          scope.services.dump?.error('gateway');
          const payload = geminiGenerateContentRpcErrorPayload(parsed.status, parsed.message);
          return {
            'http.status': payload.error.code,
            'http.headers': [['content-type', 'application/json']],
            'http.body': encodeJsonBody(payload),
          };
        }
        if (parsed.value.action === 'countTokens') {
          return await scope.into.countTokens(facts);
        }
        if (parsed.value.action === 'generateContent' || parsed.value.action === 'streamGenerateContent') {
          return await scope.into.generate(facts);
        }
        scope.services.dump?.error('gateway');
        const payload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${parsed.value.action}`);
        return {
          'http.status': payload.error.code,
          'http.headers': [['content-type', 'application/json']],
          'http.body': encodeJsonBody(payload),
        };
      },
    }),
    targets: {
      generate: generatePipeline,
      countTokens: countTokensPipeline,
    },
  });

  return {
    action: compile(actionRouterPipeline),
    generate: compile(generatePipeline),
    countTokens: compile(countTokensPipeline),
    panicResponse: geminiGenerateContentPanicResponse,
  };
};
