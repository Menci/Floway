import type { UpstreamModel, UpstreamSnapshot } from './model.ts';
import { abortReasonMessage } from './oauth-flight.ts';
import {
  defaultParseResponseConfig,
  parseResponse,
  type ParseResponseConfig,
} from './parse-response.ts';
import {
  upstreamBaseFacts,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type InboundHeaderMatcher,
  type ProtocolError,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamRequestEntry,
  type UpstreamResponseExit,
  type UpstreamServices,
} from './upstream.ts';
import { filterHeaders, sendHttpRequest } from '@floway-dev/http';
import type { HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { ComposedPipeline, ProducerScope, Result } from '@floway-dev/pipeline';

export const httpTerminal = upstreamBaseFacts.defineStage({
  name: 'http-terminal',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
    },
  },
  return: {
    provides: {
      'http.result': required<HttpTransportResult>(),
    },
  },
  execute: async (facts, scope) => {
    if (scope.signal.aborted) {
      return {
        'http.result': {
          ok: false,
          error: {
            kind: 'transport',
            cause: scope.signal.reason,
            message: abortReasonMessage(scope.signal.reason),
          },
        },
      };
    }

    const fetcher = await scope.services.fetcher(facts.upstream);
    return {
      'http.result': await sendHttpRequest(
        {
          url: facts['http.url'],
          method: facts['http.method'],
          headers: facts['http.headers'],
          body: facts['http.body'],
        },
        scope,
        fetcher,
      ),
    };
  },
});

export const createHeaderFilterStage = (
  allowlist: readonly InboundHeaderMatcher[],
  name = 'upstream-header-filter',
) => {
  const exactNames = new Set(
    allowlist.flatMap(entry => (typeof entry === 'string' ? [entry.toLowerCase()] : [])),
  );
  // Strip stateful global/sticky flags and enforce case-insensitivity against
  // normalized header names so mixed-case patterns match consistently.
  const regexps = allowlist
    .filter((entry): entry is RegExp => entry instanceof RegExp)
    .map(regexp => {
      const flags = regexp.flags.replace(/[gy]/g, '');
      return new RegExp(regexp.source, flags.includes('i') ? flags : `${flags}i`);
    });

  const keep = (headerName: string): boolean => {
    const normalized = headerName.toLowerCase();
    return exactNames.has(normalized) || regexps.some(regexp => regexp.test(normalized));
  };

  return upstreamBaseFacts.defineStage({
    name,
    through: {
      request: {
        needs: { 'http.headers': required<HttpHeaders>() },
        provides: { 'http.headers': required<HttpHeaders>() },
      },
    },
    execute: async (facts, scope) => await scope.next({
      ...facts,
      'http.headers': filterHeaders(facts['http.headers'], headerName => keep(headerName)),
    }),
  });
};

export const createParseResponseStage = <Op extends UpstreamOperation>(
  config: ParseResponseConfig<Op>,
  options?: { readonly name?: string },
) => upstreamOperationFacts<Op>().defineStage({
  name: options?.name ?? 'parse-response',
  through: {
    response: {
      needs: { 'http.result': required<HttpTransportResult>() },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
      consumes: ['http.result'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { 'http.result': httpResult, ...rest } = back;
    const parsed = await parseResponse<Op>(httpResult, scope, config);
    return { ...rest, http: parsed.http, outcome: parsed.outcome };
  },
});

export interface PreparedUpstreamRequest<Op extends UpstreamOperation = UpstreamOperation> {
  readonly url: string;
  readonly method?: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
  readonly usageModelKey?: string;
  readonly parse?: ParseResponseConfig<Op>;
}

export type PrepareUpstreamRequest<Op extends UpstreamOperation> = (
  facts: UpstreamRequestEntry<Op>,
  scope: ProducerScope<UpstreamServices>,
) => Result<PreparedUpstreamRequest<Op>, ProtocolError> | Promise<Result<PreparedUpstreamRequest<Op>, ProtocolError>>;

export type UpstreamDialStageOptions<Op extends UpstreamOperation> =
  | {
    readonly name?: string;
    readonly op: Op;
    readonly prepare: PrepareUpstreamRequest<Op>;
    readonly parse?: ParseResponseConfig<Op>;
  }
  | {
    readonly name?: string;
    readonly op?: undefined;
    readonly prepare: PrepareUpstreamRequest<Op>;
    readonly parse: ParseResponseConfig<Op>;
  };

export const createUpstreamDialStage = <Op extends UpstreamOperation>(
  options: UpstreamDialStageOptions<Op>,
) => upstreamOperationFacts<Op>().defineStage({
  name: options.name ?? 'upstream-dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: { 'http.result': required<HttpTransportResult>() },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
      consumes: ['http.result'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
  },
  execute: async (facts, scope) => {
    const prepared = await options.prepare(facts, scope);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const { payload: _consumedPayload, ...forward } = facts;
    const back = await scope.next({
      ...forward,
      'http.url': prepared.value.url,
      'http.method': prepared.value.method ?? 'POST',
      'http.headers': prepared.value.headers,
      'http.body': prepared.value.body,
    });
    const { 'http.result': httpResult, ...rest } = back;
    const parseConfig = prepared.value.parse
      ?? options.parse
      ?? defaultParseResponseConfig(options.op!, facts.payload);
    const parsed = await parseResponse<Op>(httpResult, scope, parseConfig);
    const usageModelKey = parsed.outcome.kind !== 'error'
      && prepared.value.usageModelKey !== undefined
      && prepared.value.usageModelKey !== facts.model.upstreamModelId
      ? prepared.value.usageModelKey
      : undefined;

    return {
      ...rest,
      http: parsed.http,
      outcome: parsed.outcome,
      ...(usageModelKey === undefined ? {} : { usageModelKey }),
    };
  },
});

export interface ComposeUpstreamPipelineOptions<Op extends UpstreamOperation> {
  readonly name: string;
  readonly op: Op;
  readonly allowlist?: readonly InboundHeaderMatcher[];
  readonly prepare: PrepareUpstreamRequest<Op>;
  readonly parse?: ParseResponseConfig<Op>;
}

export const composeUpstreamPipeline = <Op extends UpstreamOperation>(
  options: ComposeUpstreamPipelineOptions<Op>,
): ComposedPipeline<UpstreamRequestEntry<Op>, UpstreamResponseExit<Op>, UpstreamServices> => {
  const space = upstreamOperationFacts<Op>();
  const dial = createUpstreamDialStage<Op>({
    name: `${options.name}:dial`,
    op: options.op,
    prepare: options.prepare,
    ...(options.parse === undefined ? {} : { parse: options.parse }),
  });
  const stages = options.allowlist === undefined
    ? [dial]
    : [createHeaderFilterStage(options.allowlist, `${options.name}:headers`), dial];
  return space.compose(options.name, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages,
    ending: httpTerminal,
  });
};
