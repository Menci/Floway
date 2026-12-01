import type { SelectedCandidate, UsageObservation } from '../../../common/facts.ts';
import { localHttpHead } from '../../../common/lib/errors.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import { anthropicMessagesInputError } from '../../anthropic-messages/lib/errors.ts';
import { geminiGenerateContentCountTokensSpace } from '../../gemini-generate-content-count-tokens/lib/facts.ts';
import { anthropicMessagesCountTokensSpace } from '../lib/facts.ts';
import {
  disableAnthropicMessagesReasoningOnForcedToolChoice,
  normalizeAnthropicMessagesEmptyToolsToolChoice,
  prepareAnthropicMessagesWebSearchShimRequest,
  stripAnthropicMessagesBillingAttribution,
} from '../lib/shaping.ts';
import { deleteHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { generateAnthropicId, type AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentRequest,
} from '@floway-dev/protocols/gemini-generate-content';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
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

const stripPlaceholderMaxOutputTokens = (
  target: GeminiGenerateContentRequest,
): GeminiGenerateContentRequest => {
  if (target.generationConfig === undefined || !Object.hasOwn(target.generationConfig, 'maxOutputTokens')) {
    return target;
  }
  const { maxOutputTokens: _maxOutputTokens, ...remainingConfig } = target.generationConfig;
  const { generationConfig: _generationConfig, ...rest } = target;
  return Object.keys(remainingConfig).length === 0
    ? rest
    : { ...rest, generationConfig: remainingConfig };
};

const { defineStage } = anthropicMessagesCountTokensSpace;

export const createRouteAnthropicMessagesCountTokensStage = (
  anthropicTargets: Readonly<Record<string, UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices>>>,
) =>
  defineStage({
    name: 'anthropicMessagesCountTokens.route',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
    },
    into: {
      anthropicMessages: {
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<AnthropicMessagesCountTokensPayload>(),
          },
          provides: {},
          consumes: [],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
          provides: {},
          consumes: [],
        },
      },
      geminiGenerateContent: {
        target: geminiGenerateContentCountTokensSpace,
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<AnthropicMessagesCountTokensPayload>(),
          },
          provides: {
            'http.headers': required<HttpHeaders>(),
            payload: required<GeminiGenerateContentCountTokensPayload>(),
          },
          consumes: [],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
            usage: required<Deferred<UsageObservation>>(),
          },
          provides: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
            candidate: optional<SelectedCandidate>(),
          },
          consumes: [],
        },
      },
    },
    async execute(facts, scope) {
      const { upstream, model, aliasRules } = facts;
      const supportsNative = model.endpoints.anthropicMessages !== undefined
        && Object.hasOwn(anthropicTargets, upstream.kind);
      if (supportsNative) {
        return await scope.into.anthropicMessages(facts);
      }

      const flags = model.enabledFlags;
      let headers = facts['http.headers'];
      let payload: AnthropicMessagesCountTokensPayload = { ...facts.payload, model: model.id };

      // Translated targets cannot carry Anthropic server tools, so web-search
      // request preparation always runs on the translated count_tokens path.
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload);
      if (prepared.type !== 'ok') {
        return anthropicMessagesInputError({ message: prepared.message });
      }
      payload = prepared.payload;

      if (flags.includes('strip-billing-attribution')) {
        const stripped = stripAnthropicMessagesBillingAttribution(payload, headers);
        payload = stripped.payload;
        headers = stripped.headers;
      }
      if (flags.includes('disable-reasoning-on-forced-tool-choice')) {
        payload = disableAnthropicMessagesReasoningOnForcedToolChoice(payload);
      }
      if (flags.includes('empty-tools-tool-choice-none')) {
        payload = normalizeAnthropicMessagesEmptyToolsToolChoice(payload);
      }

      const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
        { ...payload, max_tokens: 1, stream: true },
        { sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn) },
      );
      if (trip.type === 'input-error') {
        return anthropicMessagesInputError(trip);
      }

      // Drop `trip.events` and source `payload` references before awaiting the upstream call.
      const { target, error: translateError } = trip;
      const targetRequest = stripPlaceholderMaxOutputTokens(target);
      const { payload: _sourcePayload, 'http.headers': _sourceHeaders, ...other } = facts;
      const geminiPayload: GeminiGenerateContentCountTokensPayload = {
        generateContentRequest: { ...targetRequest, model: model.id },
      };

      const { http, outcome, ...rest } = await scope.into.geminiGenerateContent({
        ...other,
        'http.headers': deleteHeader(headers, 'anthropic-beta'),
        payload: geminiPayload,
      });

      const candidate: SelectedCandidate = {
        upstream,
        model,
        targetApi: 'geminiGenerateContent',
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
              error: {
                type: 'error',
                error: { type: 'api_error', message: 'Request cancelled.' },
                request_id: generateAnthropicId('req'),
              },
            },
          };
        }
        const status = http === null || (http.status >= 200 && http.status < 300) ? 500 : http.status;
        const webHeaders = http === null ? new Headers() : toWebHeaders(http.headers);
        const rawBody = typeof outcome.error === 'string' ? outcome.error : JSON.stringify(outcome.error);
        const translated = translateError(status, webHeaders, utf8.encode(rawBody));
        if (translated === undefined) {
          return { ...rest, http, candidate, outcome };
        }
        const translatedHeaders = toHttpHeaders(translated.headers);
        const nextHttp: HttpResponseFact = http === null
          ? localHttpHead(translated.status, translatedHeaders)
          : {
              ...http,
              status: translated.status,
              statusText: '',
              headers: translatedHeaders,
            };
        return {
          ...rest,
          http: nextHttp,
          candidate,
          outcome: { kind: 'error', source: outcome.source, error: translated.body },
        };
      }

      return {
        ...rest,
        http,
        candidate,
        outcome: {
          kind: 'result',
          result: outcome.result === null ? null : { input_tokens: outcome.result.totalTokens },
        },
      };
    },
  });
