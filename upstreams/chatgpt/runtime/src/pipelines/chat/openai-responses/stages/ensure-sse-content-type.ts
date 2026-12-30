import {
  carryResources,
  defineStep,
  getHeader,
  ok,
  required,
  setHeader,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpTransportFailure,
  OpenAIResponsesAction,
  OutboundHttpResponse,
} from '@floway-dev/upstream';

// Codex backend can omit `content-type` on 2xx SSE responses (sending only
// `x-codex-*` and CDN headers). Synthesize `text/event-stream` solely on
// `generate` turns when `content-type` is absent or blank on a 2xx response so
// explicit alternative media types (such as `text/html` or `application/json`),
// unary `compact` replies, and error-status heads pass through verbatim.
export const chatgptOpenAIResponsesEnsureSseContentTypeStage = defineStep({
  name: 'chatgpt:openai-responses:ensure-sse-content-type',
  request: {
    needs: {
      action: required<OpenAIResponsesAction>(),
    },
  },
  response: {
    needs: {
      'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
    },
    provides: {
      'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (req.action !== 'generate') return res;
    const rawResult = res['outbound.http.response'];
    if (!rawResult.ok) return res;

    const raw = rawResult.value;
    if (raw.head.status < 200 || raw.head.status >= 300) return res;

    const existing = getHeader(raw.head.headers, 'content-type');
    if (existing !== undefined && existing.trim() !== '') return res;

    const head = {
      status: raw.head.status,
      headers: setHeader(raw.head.headers, 'content-type', 'text/event-stream'),
    };
    return {
      ...res,
      'outbound.http.response': raw.body === null
        ? ok({ head, body: null })
        : carryResources(ok({ head, body: raw.body }), raw.body),
    };
  },
});
