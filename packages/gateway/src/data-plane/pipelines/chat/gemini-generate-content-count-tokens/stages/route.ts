import type { SelectedCandidate, UsageObservation } from '../../../common/facts.ts';
import { localHttpHead } from '../../../common/lib/errors.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import { anthropicMessagesCountTokensSpace } from '../../anthropic-messages-count-tokens/lib/facts.ts';
import {
  gatewayRpcStatus,
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
  isGeminiGenerateContentErrorResponse,
} from '../../gemini-generate-content/lib/errors.ts';
import { geminiGenerateContentCountTokensSpace } from '../lib/facts.ts';
import { stripGeminiTranslatedShape } from '../lib/shaping.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPipeline,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const utf8 = new TextEncoder();

const toWebHeaders = (headers: HttpHeaders): Headers => {
  const result = new Headers();
  for (const [name, value] of headers) {
    if (typeof value === 'string') result.append(name, value);
  }
  return result;
};

const toHttpHeaders = (headers: Headers): HttpHeaders => {
  const result: HttpHeaders = [];
  headers.forEach((value, name) => {
    result.push([name, value]);
  });
  return result;
};

const { defineStage } = geminiGenerateContentCountTokensSpace;

export const createRouteGeminiGenerateContentCountTokensStage = (
  geminiTargets: Readonly<Record<string, UpstreamPipeline<'geminiGenerateContentCountTokens', UpstreamServices>>>,
) =>
  defineStage({
    name: 'geminiGenerateContentCountTokens.route',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
    },
    into: {
      geminiGenerateContent: {
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<GeminiGenerateContentCountTokensPayload>(),
          },
          provides: {},
          consumes: [],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
            usage: required<Deferred<UsageObservation>>(),
          },
          provides: {},
          consumes: [],
        },
      },
      anthropicMessages: {
        target: anthropicMessagesCountTokensSpace,
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<GeminiGenerateContentCountTokensPayload>(),
          },
          provides: {
            'http.headers': required<HttpHeaders>(),
            payload: required<AnthropicMessagesCountTokensPayload>(),
          },
          consumes: [],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
            candidate: optional<SelectedCandidate>(),
          },
          consumes: [],
        },
      },
    },
    async execute(facts, scope) {
      const { upstream, model, aliasRules } = facts;
      const supportsNative = model.endpoints.geminiGenerateContent !== undefined
        && Object.hasOwn(geminiTargets, upstream.kind);
      if (supportsNative) {
        return await scope.into.geminiGenerateContent(facts);
      }

      const generation: GeminiGenerateContentPayload = facts.payload.generateContentRequest ?? {
        contents: facts.payload.contents ?? [],
      };
      const cleaned = stripGeminiTranslatedShape(generation);
      const trip = await routeGeminiGenerateContentViaAnthropicMessages(
        { ...cleaned, model: model.id },
        {
          sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
          fallbackMaxOutputTokens: model.limits.max_output_tokens,
        },
      );
      if (trip.type === 'input-error') {
        return geminiGenerateContentInputError(trip);
      }

      // Drop `trip.events` and source `payload` references before awaiting the upstream call.
      const { target, error: translateError } = trip;
      const { max_tokens: _maxTokens, stream: _stream, ...anthropicPayload } = target;
      const { payload: _sourcePayload, 'http.headers': sourceHeaders, ...other } = facts;
      const { http, outcome, ...rest } = await scope.into.anthropicMessages({
        ...other,
        'http.headers': deleteHeader(sourceHeaders, 'anthropic-beta'),
        payload: anthropicPayload,
      });

      const candidate: SelectedCandidate = {
        upstream,
        model,
        targetApi: 'anthropicMessages',
        ...(aliasRules !== undefined ? { aliasRules } : {}),
      };

      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          return {
            ...rest,
            http,
            candidate,
            outcome: {
              kind: 'error',
              source: 'local',
              error: { error: { code: 499, status: 'CANCELLED', message: 'Request cancelled.' } },
            },
          };
        }

        const rawStatus = http === null || (http.status >= 200 && http.status < 300) ? 500 : http.status;
        const webHeaders = http === null ? new Headers() : toWebHeaders(http.headers);
        const rawBodyText = typeof outcome.error === 'string' ? outcome.error : JSON.stringify(outcome.error);
        const translated = translateError(rawStatus, webHeaders, utf8.encode(rawBodyText));
        if (translated !== undefined) {
          const isInternal = isGeminiGenerateContentErrorResponse(translated.body)
            && translated.body.error.status === 'INTERNAL';
          const effectiveStatus = isInternal ? 500 : translated.status;
          const effectiveBody = isInternal && isGeminiGenerateContentErrorResponse(translated.body)
            && translated.body.error.code !== 500
            ? { ...translated.body, error: { ...translated.body.error, code: 500 } }
            : translated.body;
          const translatedHeaders = toHttpHeaders(translated.headers);
          const nextHttp: HttpResponseFact = http === null
            ? localHttpHead(effectiveStatus, translatedHeaders)
            : { ...http, status: effectiveStatus, statusText: '', headers: translatedHeaders };
          return {
            ...rest,
            http: nextHttp,
            candidate,
            outcome: { kind: 'error', source: outcome.source, error: effectiveBody },
          };
        }

        const fallbackStatus = gatewayRpcStatus(rawStatus);
        const fallbackBody = geminiGenerateContentRpcErrorPayload(
          fallbackStatus,
          rawBodyText.trim() || 'Upstream token counting request failed.',
        );
        const nextHttp: HttpResponseFact = http === null
          ? localHttpHead(fallbackStatus)
          : { ...http, status: fallbackStatus, statusText: '' };
        return {
          ...rest,
          http: nextHttp,
          candidate,
          outcome: { kind: 'error', source: outcome.source, error: fallbackBody },
        };
      }

      return {
        ...rest,
        http,
        candidate,
        outcome: {
          kind: 'result',
          result: outcome.result === null ? null : { totalTokens: outcome.result.input_tokens },
        },
      };
    },
  });
