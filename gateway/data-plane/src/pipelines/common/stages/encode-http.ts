import { filterResponseHeaders } from '../lib/errors.ts';
import {
  inboundHttpResponseValue,
  jsonResponseHeaders,
  sseResponseHeaders,
} from '../lib/http-response.ts';
import { withSseKeepAlive } from '../lib/sse-stream.ts';
import type {
  InboundHttpFramedValue,
  InboundHttpResponseValue,
} from '../space.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';

// Pure inbound HTTP framing step: normalizes response headers for each body
// kind and wraps SSE streams with downstream idle keep-alive. Protocol codecs
// emit `'inbound.http.framed'` upstream of this stage.
export const encodeHttpStage = defineStep({
  name: 'gateway:encode-http',
  response: {
    needs: {
      'inbound.http.framed': required<InboundHttpFramedValue>(),
    },
    consumes: ['inbound.http.framed'],
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'inbound.http.framed': framed, ...rest } = res;
    const { head, body } = framed;

    if (body.kind === 'sse') {
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          { status: head.status, headers: sseResponseHeaders(head) },
          {
            kind: 'sse',
            stream: withSseKeepAlive(scope, body.stream, body.keepAliveFrame),
          },
        ),
      };
    }

    if (body.kind === 'json') {
      return {
        ...rest,
        'inbound.http.response': {
          head: { status: head.status, headers: jsonResponseHeaders(head) },
          body,
        },
      };
    }

    return {
      ...rest,
      'inbound.http.response': {
        head: { status: head.status, headers: filterResponseHeaders(head.headers) },
        body,
      },
    };
  },
});
