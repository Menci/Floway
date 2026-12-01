import { translateChatStream } from './translate-stream.ts';
import { jsonContentType } from '../../../common/lib/errors.ts';
import { filterHeaders, setHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import type { ProducerScope } from '@floway-dev/pipeline';
import type { TranslateTrip } from '@floway-dev/translate';
import type { ChatTargetApi, ProtocolError, ProtocolStream } from '@floway-dev/upstream';

const utf8 = new TextEncoder();

export interface TranslateChatAnswerContext {
  readonly source: ChatTargetApi;
  readonly target: ChatTargetApi;
}

const headersFromFact = (http: HttpResponseFact | null): Headers => {
  const headers = new Headers();
  for (const [name, value] of http?.headers ?? []) {
    if (typeof value !== 'string') {
      throw new TypeError(`Secret response header ${name} crossed the upstream boundary`);
    }
    headers.append(name, value);
  }
  return headers;
};

const factHeadersFromHeaders = (headers: Headers): HttpHeaders => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => {
    pairs.push([name, value]);
  });
  const replaced = filterHeaders(pairs, name => name !== 'content-length' && name !== 'content-encoding');
  return setHeader(replaced, 'content-type', jsonContentType(replaced));
};

export const translateChatAnswer = <Input, Output>(
  http: HttpResponseFact | null,
  outcome: ProtocolError | ProtocolStream<Input>,
  trip: TranslateTrip<unknown, Output, Input>,
  scope: Pick<ProducerScope<object>, 'wrapStream' | 'signal'>,
  context: TranslateChatAnswerContext,
): { readonly http: HttpResponseFact | null; readonly outcome: ProtocolError | ProtocolStream<Output> } => {
  if (outcome.kind === 'stream') {
    return {
      http,
      outcome: {
        kind: 'stream',
        stream: translateChatStream(outcome.stream, scope, context, trip.events),
      },
    };
  }

  if (scope.signal.aborted) {
    return { http, outcome };
  }

  const headers = headersFromFact(http);
  const bytes = utf8.encode(JSON.stringify(outcome.error));
  const status = http?.status ?? (outcome.source === 'upstream' ? 502 : 500);
  const rendered = trip.error(status, headers, bytes);
  if (rendered === undefined) return { http, outcome };

  const mapped: ProtocolError = { ...outcome, error: rendered.body };
  if (http === null) return { http, outcome: mapped };

  return {
    http: {
      ...http,
      status: rendered.status,
      statusText: rendered.status === http.status ? http.statusText : '',
      headers: factHeadersFromHeaders(rendered.headers),
    },
    outcome: mapped,
  };
};
