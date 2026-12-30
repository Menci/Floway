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
  optional,
  required,
  setHeader,
} from '@floway-dev/pipeline';

export const encodeHttpStage = defineStep({
  name: 'gateway:encode-http',
  response: {
    needs: {
      'inbound.http.framed': required<InboundHttpFramedValue>(),
      'inbound.http.earlyStreamCommitted': optional<boolean>(),
    },
    consumes: ['inbound.http.framed', 'inbound.http.earlyStreamCommitted'],
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const {
      'inbound.http.framed': framed,
      'inbound.http.earlyStreamCommitted': earlyStreamCommitted,
      ...rest
    } = res;
    const { head, body } = framed;

    if (body.kind === 'sse') {
      const sseHeaders = sseResponseHeaders(head);
      const headers = earlyStreamCommitted === true
        ? setHeader(sseHeaders, 'x-accel-buffering', 'no')
        : sseHeaders;
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          { status: head.status, headers },
          {
            kind: 'sse',
            stream: withSseKeepAlive(scope, body.stream, body.keepAliveFrame, {
              flushOnStart: earlyStreamCommitted === true,
            }),
          },
        ),
      };
    }

    if (body.kind === 'bytes-stream') {
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue(
          { status: head.status, headers: filterResponseHeaders(head.headers) },
          body,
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
