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
import { geminiGenerateContentInputError } from '../lib/errors.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import type { ChatTargetApi, UpstreamOutcome } from '@floway-dev/upstream';

const sourceSpace = chatFactsFor<'geminiGenerateContent'>();
const chatCompletionsSpace = chatFactsFor<'openaiChatCompletions'>();
const anthropicSpace = chatFactsFor<'anthropicMessages'>();
const responsesSpace = chatFactsFor<'openaiResponses'>();

const bodyEntry = chatBodyEntrySlots<'geminiGenerateContent'>();

export const routeGeminiGenerateContent = sourceSpace.defineStage({
  name: 'geminiGenerateContent.route',
  request: { needs: bodyEntry },
  into: {
    native: {
      request: {
        needs: chatEgressEntrySlots<'geminiGenerateContent'>(),
        provides: {},
        consumes: [],
      },
      response: {
        needs: chatEgressExitSlots<'geminiGenerateContent'>(),
        provides: {},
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
          outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
        },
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
          outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
        },
        consumes: [],
      },
    },
    openaiResponses: {
      target: responsesSpace,
      request: {
        needs: bodyEntry,
        provides: {
          target: required<ChatTargetApi>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
        consumes: [],
      },
      response: {
        needs: chatBodyExitSlots<'openaiResponses'>(),
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
        },
        consumes: [],
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
  },
  async execute(facts, scope) {
    if (facts.target === 'geminiGenerateContent') {
      return await scope.into.native(facts);
    }

    const request = { ...facts.payload, model: facts.model.id };
    const options = {
      sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
      fallbackMaxOutputTokens: facts.model.limits.max_output_tokens,
    };

    switch (facts.target) {
    case 'openaiChatCompletions': {
      const trip = await routeGeminiGenerateContentViaOpenAIChatCompletions(request, options);
      if (trip.type === 'input-error') return geminiGenerateContentInputError(trip);
      const answer = await scope.into.openaiChatCompletions({
        ...facts,
        target: 'openaiChatCompletions',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'geminiGenerateContent',
        target: 'openaiChatCompletions',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'anthropicMessages': {
      const trip = await routeGeminiGenerateContentViaAnthropicMessages(request, options);
      if (trip.type === 'input-error') return geminiGenerateContentInputError(trip);
      const answer = await scope.into.anthropicMessages({
        ...facts,
        'http.headers': deleteHeader(facts['http.headers'], 'anthropic-beta'),
        target: 'anthropicMessages',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'geminiGenerateContent',
        target: 'anthropicMessages',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'openaiResponses': {
      const trip = await routeGeminiGenerateContentViaOpenAIResponses(request, options);
      if (trip.type === 'input-error') return geminiGenerateContentInputError(trip);
      const answer = await scope.into.openaiResponses({
        ...facts,
        target: 'openaiResponses',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'geminiGenerateContent',
        target: 'openaiResponses',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    }
  },
});
