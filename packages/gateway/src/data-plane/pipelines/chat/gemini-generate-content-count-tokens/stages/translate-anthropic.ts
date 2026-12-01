import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import {
  gatewayErrorStatus,
  geminiGatewayHttpStatus,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorResponse,
} from '../../../common/lib/errors.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { geminiInputProtocolError } from '../../common/lib/protocol-errors.ts';
import { rewriteTranslatedUpstreamError } from '../../common/stages/translate.ts';
import { stripGeminiUnsupportedFieldsForTranslation } from '../../gemini-generate-content/lib/shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { nonNegativeJsonInteger } from '@floway-dev/protocols/common';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import type { ProtocolError, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const fallbackGeminiCountTokensError = (
  error: ProtocolError,
  http: HttpResponseFact | null,
): ProtocolError => {
  if (error.source !== 'upstream' || isGeminiGenerateContentErrorResponse(error.body)) {
    return error;
  }
  const rawStatus = error.status ?? http?.status ?? 502;
  const status = geminiGatewayHttpStatus(googleRpcHttpStatusCode(rawStatus));
  const rawMessage = typeof error.body === 'string'
    ? error.body.trim()
    : JSON.stringify(error.body);
  const message = rawMessage.length > 0 ? rawMessage : 'Upstream token counting request failed.';
  const headers = error.headers ?? http?.headers;
  return {
    source: 'upstream',
    status,
    ...(headers !== undefined ? { headers } : {}),
    body: {
      error: {
        code: status,
        message,
        status: gatewayErrorStatus(status),
      },
    },
  };
};

export const translateGeminiCountTokensToAnthropicStage = chatOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
  name: 'translate:gemini-count-tokens->anthropic-count-tokens',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
    },
  },
  into: {
    target: {
      target: chatOperationFacts<'anthropicMessagesCountTokens'>(),
      request: {
        provides: {
          payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
          targetApi: required<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
    },
  },
  execute: async (facts, scope) => {
    const cleaned = stripGeminiUnsupportedFieldsForTranslation(facts.payload);
    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      { ...cleaned, model: facts.candidate.model.id },
      {
        sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
        ...(facts.candidate.model.limits.max_output_tokens !== undefined
          ? { fallbackMaxOutputTokens: facts.candidate.model.limits.max_output_tokens }
          : {}),
      },
    );
    if (trip.type === 'input-error') {
      const outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'> = {
        kind: 'error',
        error: geminiInputProtocolError(trip),
      };
      return {
        http: null,
        outcome,
      };
    }

    const { stream: _stream, ...targetBody } = trip.target;
    const targetApi: ChatTargetApi = 'anthropicMessages';
    const back = await scope.into.target({
      ...facts,
      payload: { body: targetBody, anthropicBeta: [] },
      targetApi,
    });

    const selectedCandidate: SelectedCandidate = {
      upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
      model: back.selectedCandidate?.model ?? facts.candidate.model,
      targetApi: back.selectedCandidate?.targetApi ?? 'anthropicMessages',
      ...(back.selectedCandidate?.rules !== undefined
        ? { rules: back.selectedCandidate.rules }
        : facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
    };

    if (back.outcome.kind === 'error') {
      const rewritten = rewriteTranslatedUpstreamError(back.outcome.error, back.http, trip.error);
      const error = rewritten === back.outcome.error
        ? fallbackGeminiCountTokensError(back.outcome.error, back.http)
        : rewritten;
      const outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'> = { kind: 'error', error };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    if (back.outcome.kind === 'result') {
      const result = back.outcome.value;
      const totalTokens = nonNegativeJsonInteger(result.input_tokens)
        ?? nonNegativeJsonInteger(result.total_tokens);
      if (totalTokens === undefined) {
        const outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'> = {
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
      const outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'> = {
        kind: 'result',
        value: { totalTokens },
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    throw new Error('Unexpected stream outcome from anthropicMessagesCountTokens target');
  },
});
