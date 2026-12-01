import type { UsageObservation } from '../../../common/facts.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatEgressEntrySlots,
  chatEgressExitSlots,
  chatFactsFor,
} from '../../common/facts.ts';
import { translateChatAnswer } from '../../common/lib/translate-answer.ts';
import { invalidOpenAIResponsesRequest } from '../lib/errors.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type { ChatTargetApi, UpstreamOutcome } from '@floway-dev/upstream';

const sourceSpace = chatFactsFor<'openaiResponses'>();
const anthropicSpace = chatFactsFor<'anthropicMessages'>();
const chatCompletionsSpace = chatFactsFor<'openaiChatCompletions'>();
const geminiSpace = chatFactsFor<'geminiGenerateContent'>();

const bodyEntry = chatBodyEntrySlots<'openaiResponses'>();

export const routeOpenAIResponses = sourceSpace.defineStage({
  name: 'openaiResponses.route',
  request: { needs: bodyEntry },
  into: {
    native: {
      request: {
        needs: chatEgressEntrySlots<'openaiResponses'>(),
        provides: {},
        consumes: [],
      },
      response: {
        needs: chatEgressExitSlots<'openaiResponses'>(),
        provides: {},
        consumes: [],
      },
    },
    anthropicMessages: {
      target: anthropicSpace,
      request: {
        needs: bodyEntry,
        provides: {
          'http.headers': required<HttpHeaders>(),
          target: required<ChatTargetApi>(),
          payload: required<AnthropicMessagesPayload>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'anthropicMessages'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
        consumes: [],
      },
    },
    openaiChatCompletions: {
      target: chatCompletionsSpace,
      request: {
        needs: bodyEntry,
        provides: {
          target: required<ChatTargetApi>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'openaiChatCompletions'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
        consumes: [],
      },
    },
    geminiGenerateContent: {
      target: geminiSpace,
      request: {
        needs: bodyEntry,
        provides: {
          target: required<ChatTargetApi>(),
          payload: required<GeminiGenerateContentPayload>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'geminiGenerateContent'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
        consumes: [],
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
  },
  execute(facts, scope) {
    const targetApi = facts.target;
    if (targetApi === 'openaiResponses') {
      return scope.into.native(facts);
    }

    const startTranslated = async () => {
      const { payload: rawPayload, ...baseFacts } = facts;
      const sourcePayload = { ...rawPayload, model: baseFacts.model.id, stream: true as const };
      const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
      switch (targetApi) {
      case 'anthropicMessages': {
        const trip = await routeOpenAIResponsesViaAnthropicMessages(sourcePayload, {
          sidecarCodec,
          fallbackMaxOutputTokens: baseFacts.model.limits.max_output_tokens,
        });
        if (trip.type === 'input-error') return { kind: 'error' as const, answer: invalidOpenAIResponsesRequest(trip) };
        const { target: targetPayload, ...responseTripBase } = trip;
        const responseTrip = { ...responseTripBase, target: undefined };
        const pending = scope.into.anthropicMessages({
          ...baseFacts,
          'http.headers': deleteHeader(baseFacts['http.headers'], 'anthropic-beta'),
          target: 'anthropicMessages',
          payload: targetPayload,
        });
        return {
          kind: 'call' as const,
          run: async () => {
            const answer = await pending;
            const mapped = translateChatAnswer(answer.http, answer.outcome, responseTrip, scope, {
              source: 'openaiResponses',
              target: 'anthropicMessages',
            });
            return { ...answer, http: mapped.http, outcome: mapped.outcome };
          },
        };
      }
      case 'openaiChatCompletions': {
        const trip = await routeOpenAIResponsesViaOpenAIChatCompletions(sourcePayload, { sidecarCodec });
        if (trip.type === 'input-error') return { kind: 'error' as const, answer: invalidOpenAIResponsesRequest(trip) };
        const { target: targetPayload, ...responseTripBase } = trip;
        const responseTrip = { ...responseTripBase, target: undefined };
        const pending = scope.into.openaiChatCompletions({
          ...baseFacts,
          target: 'openaiChatCompletions',
          payload: targetPayload,
        });
        return {
          kind: 'call' as const,
          run: async () => {
            const answer = await pending;
            const mapped = translateChatAnswer(answer.http, answer.outcome, responseTrip, scope, {
              source: 'openaiResponses',
              target: 'openaiChatCompletions',
            });
            return { ...answer, http: mapped.http, outcome: mapped.outcome };
          },
        };
      }
      case 'geminiGenerateContent': {
        const trip = await routeOpenAIResponsesViaGeminiGenerateContent(sourcePayload, { sidecarCodec });
        if (trip.type === 'input-error') return { kind: 'error' as const, answer: invalidOpenAIResponsesRequest(trip) };
        const { target: { model: _model, ...geminiPayload }, ...responseTripBase } = trip;
        const responseTrip = { ...responseTripBase, target: undefined };
        const pending = scope.into.geminiGenerateContent({
          ...baseFacts,
          target: 'geminiGenerateContent',
          payload: geminiPayload,
        });
        return {
          kind: 'call' as const,
          run: async () => {
            const answer = await pending;
            const mapped = translateChatAnswer(answer.http, answer.outcome, responseTrip, scope, {
              source: 'openaiResponses',
              target: 'geminiGenerateContent',
            });
            return { ...answer, http: mapped.http, outcome: mapped.outcome };
          },
        };
      }
      }
    };

    return startTranslated().then(started => (started.kind === 'error' ? started.answer : started.run()));
  },
});
