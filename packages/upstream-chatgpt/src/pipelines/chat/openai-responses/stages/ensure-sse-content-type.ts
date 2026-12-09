import {
  carryResources,
  getHeader,
  ok,
  required,
  setHeader,
  type Step,
} from '@floway-dev/pipeline';
import {
  outboundHttpRawResponse,
  upstreamBaseSpace,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Codex backend can omit `content-type` on 2xx SSE responses (sending only
// `x-codex-*` and CDN headers). Synthesize `text/event-stream` solely when
// `content-type` is absent or blank on a 2xx response so explicit alternative
// media types (such as `text/html` or `application/json`) still trigger
// `UpstreamContractError` and error-status heads pass through verbatim.
export const chatgptEnsureSseContentTypeStage: Step<
  UpstreamBaseRequest,
  UpstreamBaseResponse,
  UpstreamServices
> = upstreamBaseSpace.stage.step({
  name: 'chatgpt:openai-responses:ensure-sse-content-type',
  response: {
    needs: {
      'outbound.http.raw': required,
    },
    provides: {
      'outbound.http.raw': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const rawResult = res['outbound.http.raw'];
    if (!rawResult.ok) return res;

    const raw = rawResult.value;
    if (raw.head.status < 200 || raw.head.status >= 300) return res;

    const existing = getHeader(raw.head.headers, 'content-type');
    if (existing !== undefined && existing.trim() !== '') return res;

    return {
      ...res,
      'outbound.http.raw': carryResources(
        ok(outboundHttpRawResponse(
          {
            status: raw.head.status,
            headers: setHeader(raw.head.headers, 'content-type', 'text/event-stream'),
          },
          raw.body,
        )),
        raw.body,
      ),
    };
  },
});
