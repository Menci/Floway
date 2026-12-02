import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { anthropicInputProtocolError } from '../../common/lib/protocol-errors.ts';
import { rewriteTranslatedUpstreamError } from '../../common/stages/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { nonNegativeJsonInteger } from '@floway-dev/protocols/common';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
  UpstreamPayload,
} from '@floway-dev/upstream';

export const translateAnthropicCountTokensToGeminiStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'translate:anthropic-count-tokens->gemini-count-tokens',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
  },
  into: {
    target: {
      target: chatOperationFacts<'geminiGenerateContentCountTokens'>(),
      request: {
        provides: {
          payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
          targetApi: required<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
  },
  execute: async (facts, scope) => {
    const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
      { ...facts.payload.body, stream: true },
      { sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
    );
    if (trip.type === 'input-error') {
      const outcome: UpstreamOutcome<'anthropicMessagesCountTokens'> = {
        kind: 'error',
        error: anthropicInputProtocolError(trip),
      };
      return {
        http: null,
        outcome,
      };
    }

    const { model: _droppedModel, ...targetBody } = trip.target;
    const targetApi: ChatTargetApi = 'geminiGenerateContent';
    const back = await scope.into.target({
      ...facts,
      payload: targetBody,
      targetApi,
    });

    const selectedCandidate: SelectedCandidate = {
      upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
      model: back.selectedCandidate?.model ?? facts.candidate.model,
      targetApi: back.selectedCandidate?.targetApi ?? 'geminiGenerateContent',
      ...(back.selectedCandidate?.rules !== undefined
        ? { rules: back.selectedCandidate.rules }
        : facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
    };

    if (back.outcome.kind === 'error') {
      const outcome: UpstreamOutcome<'anthropicMessagesCountTokens'> = {
        kind: 'error',
        error: rewriteTranslatedUpstreamError(back.outcome.error, back.http, trip.error),
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    if (back.outcome.kind === 'result') {
      const inputTokens = nonNegativeJsonInteger(back.outcome.value.totalTokens);
      if (inputTokens === undefined) {
        const outcome: UpstreamOutcome<'anthropicMessagesCountTokens'> = {
          kind: 'error',
          error: {
            source: 'upstream',
            status: 502,
            body: 'Invalid upstream token counting response.',
          },
        };
        return {
          ...back,
          outcome,
          selectedCandidate,
        };
      }
      const outcome: UpstreamOutcome<'anthropicMessagesCountTokens'> = {
        kind: 'result',
        value: { input_tokens: inputTokens },
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    throw new Error('Unexpected stream outcome from geminiGenerateContentCountTokens target');
  },
});
