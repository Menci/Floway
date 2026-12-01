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
import { anthropicMessagesInputError } from '../lib/errors.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type { ChatTargetApi, UpstreamOutcome } from '@floway-dev/upstream';

const sourceSpace = chatFactsFor<'anthropicMessages'>();
const responsesSpace = chatFactsFor<'openaiResponses'>();
const chatCompletionsSpace = chatFactsFor<'openaiChatCompletions'>();
const geminiSpace = chatFactsFor<'geminiGenerateContent'>();

const bodyEntry = chatBodyEntrySlots<'anthropicMessages'>();

export const routeAnthropicMessages = sourceSpace.defineStage({
  name: 'anthropicMessages.route',
  request: { needs: bodyEntry },
  into: {
    native: {
      request: {
        needs: chatEgressEntrySlots<'anthropicMessages'>(),
        provides: {},
        consumes: [],
      },
      response: {
        needs: chatEgressExitSlots<'anthropicMessages'>(),
        provides: {},
        consumes: [],
      },
    },
    openaiResponses: {
      target: responsesSpace,
      request: {
        needs: bodyEntry,
        provides: {
          'http.headers': required<HttpHeaders>(),
          target: required<ChatTargetApi>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'openaiResponses'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        },
        consumes: [],
      },
    },
    openaiChatCompletions: {
      target: chatCompletionsSpace,
      request: {
        needs: bodyEntry,
        provides: {
          'http.headers': required<HttpHeaders>(),
          target: required<ChatTargetApi>(),
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'openaiChatCompletions'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        },
        consumes: [],
      },
    },
    geminiGenerateContent: {
      target: geminiSpace,
      request: {
        needs: bodyEntry,
        provides: {
          'http.headers': required<HttpHeaders>(),
          target: required<ChatTargetApi>(),
          payload: required<GeminiGenerateContentPayload>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'geminiGenerateContent'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        },
        consumes: [],
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
  },
  async execute(facts, scope) {
    if (facts.target === 'anthropicMessages') {
      return await scope.into.native(facts);
    }

    const payload = { ...facts.payload, model: facts.model.id, stream: true as const };
    const options = {
      sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
      fallbackMaxOutputTokens: facts.model.limits.max_output_tokens,
    };
    const headers = deleteHeader(facts['http.headers'], 'anthropic-beta');

    switch (facts.target) {
    case 'openaiResponses': {
      const trip = await routeAnthropicMessagesViaOpenAIResponses(payload, options);
      if (trip.type === 'input-error') return anthropicMessagesInputError(trip);
      const answer = await scope.into.openaiResponses({
        ...facts,
        'http.headers': headers,
        target: 'openaiResponses',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'anthropicMessages',
        target: 'openaiResponses',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'openaiChatCompletions': {
      const trip = await routeAnthropicMessagesViaOpenAIChatCompletions(payload, options);
      if (trip.type === 'input-error') return anthropicMessagesInputError(trip);
      const answer = await scope.into.openaiChatCompletions({
        ...facts,
        'http.headers': headers,
        target: 'openaiChatCompletions',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'anthropicMessages',
        target: 'openaiChatCompletions',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'geminiGenerateContent': {
      const trip = await routeAnthropicMessagesViaGeminiGenerateContent(payload, options);
      if (trip.type === 'input-error') return anthropicMessagesInputError(trip);
      const { model: _model, ...geminiPayload } = trip.target;
      const answer = await scope.into.geminiGenerateContent({
        ...facts,
        'http.headers': headers,
        target: 'geminiGenerateContent',
        payload: geminiPayload,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'anthropicMessages',
        target: 'geminiGenerateContent',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    }
  },
});
