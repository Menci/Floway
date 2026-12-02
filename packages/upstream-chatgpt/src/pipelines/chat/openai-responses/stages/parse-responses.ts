import { getHeader, setHeader, type HttpResponseFact, type HttpTransportResult } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import {
  parseStreamResponse,
  upstreamOperationFacts,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

// Codex backend serves SSE without setting `content-type: text/event-stream`
// (only x-codex-* and standard CDN headers are sent). Normalize missing SSE
// content-type on 2xx responses before delegating to the shared stream parser.
const normalizeCodexSseResult = (httpResult: HttpTransportResult): HttpTransportResult => {
  if (!httpResult.ok) return httpResult;
  const response = httpResult.value;
  if (response.status < 200 || response.status >= 300) return httpResult;
  if (isEventStreamMediaType(getHeader(response.headers, 'content-type'))) return httpResult;
  return {
    ok: true,
    value: {
      ...response,
      headers: setHeader(response.headers, 'content-type', 'text/event-stream'),
    },
  };
};

export const parseResponsesStage = upstreamOperationFacts<'openaiResponses'>().defineStage({
  name: 'chatgpt:openai-responses:parse-response',
  through: {
    response: {
      needs: { 'http.result': required<HttpTransportResult>() },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      consumes: ['http.result'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { 'http.result': httpResult, ...rest } = back;
    const parsed = await parseStreamResponse<'openaiResponses'>(
      normalizeCodexSseResult(httpResult),
      decodeOpenAIResponsesStream,
      scope,
    );
    return { ...rest, http: parsed.http, outcome: parsed.outcome };
  },
});
