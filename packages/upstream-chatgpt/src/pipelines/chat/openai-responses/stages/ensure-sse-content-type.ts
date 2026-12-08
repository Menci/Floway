import {
  carryResources,
  getHeader,
  ok,
  required,
  setHeader,
} from '@floway-dev/pipeline';
import {
  upstreamBaseSpace,
  type RawHttpResponse,
} from '@floway-dev/upstream';

// Codex backend serves SSE without setting `content-type: text/event-stream`
// on some 2xx responses (only `x-codex-*` and CDN headers arrive). Stamp the
// missing content-type onto `http.raw` before `read-http-response` inspects it.
export const ensureChatGPTSseContentTypeStage = upstreamBaseSpace.stage.step({
  name: 'chatgpt:openai-responses:ensure-sse-content-type',
  response: {
    needs: { 'http.raw': required },
    provides: { 'http.raw': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const raw = res['http.raw'];
    if (!raw.ok) return res;
    const { head, body } = raw.value;
    if (head.status < 200 || head.status >= 300 || body === null) return res;
    if ((getHeader(head.headers, 'content-type') ?? '') !== '') return res;
    return {
      ...res,
      'http.raw': ok(carryResources<RawHttpResponse>({
        head: {
          ...head,
          headers: setHeader(head.headers, 'content-type', 'text/event-stream'),
        },
        body,
      }, body)),
    };
  },
});
