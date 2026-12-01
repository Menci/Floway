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
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';
import type { ChatTargetApi, UpstreamOutcome } from '@floway-dev/upstream';

const sourceSpace = chatFactsFor<'openaiChatCompletions'>();
const anthropicSpace = chatFactsFor<'anthropicMessages'>();
const responsesSpace = chatFactsFor<'openaiResponses'>();
const geminiSpace = chatFactsFor<'geminiGenerateContent'>();

const bodyEntry = chatBodyEntrySlots<'openaiChatCompletions'>();

export const routeOpenAIChatCompletions = sourceSpace.defineStage({
  name: 'openaiChatCompletions.route',
  request: { needs: bodyEntry },
  into: {
    native: {
      request: {
        needs: chatEgressEntrySlots<'openaiChatCompletions'>(),
        provides: {},
        consumes: [],
      },
      response: {
        needs: chatEgressExitSlots<'openaiChatCompletions'>(),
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
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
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
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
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
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        },
        consumes: [],
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
  },
  async execute(facts, scope) {
    if (facts.target === 'openaiChatCompletions') {
      return await scope.into.native(facts);
    }

    const payload = { ...facts.payload, model: facts.model.id, stream: true as const };
    const options = {
      sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
      fallbackMaxOutputTokens: facts.model.limits.max_output_tokens,
    };

    switch (facts.target) {
    case 'anthropicMessages': {
      const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(payload, options);
      if (trip.type === 'input-error') return openaiChatCompletionsInputError(trip);
      const answer = await scope.into.anthropicMessages({
        ...facts,
        'http.headers': deleteHeader(facts['http.headers'], 'anthropic-beta'),
        target: 'anthropicMessages',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'openaiChatCompletions',
        target: 'anthropicMessages',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'openaiResponses': {
      const trip = await routeOpenAIChatCompletionsViaOpenAIResponses(payload, options);
      if (trip.type === 'input-error') return openaiChatCompletionsInputError(trip);
      const answer = await scope.into.openaiResponses({
        ...facts,
        target: 'openaiResponses',
        payload: trip.target,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'openaiChatCompletions',
        target: 'openaiResponses',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    case 'geminiGenerateContent': {
      const trip = await routeOpenAIChatCompletionsViaGeminiGenerateContent(payload, options);
      if (trip.type === 'input-error') return openaiChatCompletionsInputError(trip);
      const { model: _model, ...geminiPayload } = trip.target;
      const answer = await scope.into.geminiGenerateContent({
        ...facts,
        target: 'geminiGenerateContent',
        payload: geminiPayload,
      });
      const mapped = translateChatAnswer(answer.http, answer.outcome, trip, scope, {
        source: 'openaiChatCompletions',
        target: 'geminiGenerateContent',
      });
      return { ...answer, http: mapped.http, outcome: mapped.outcome };
    }
    }
  },
});
