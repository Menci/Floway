import { describe, expect, test } from 'vitest';

import {
  chatgptOpenAIResponsesEnsureSseContentTypeStage,
} from '../../../../../src/pipelines/chat/openai-responses/stages/ensure-sse-content-type.ts';
import {
  carryResources,
  compose,
  createStream,
  defineTerminal,
  err,
  getHeader,
  isStream,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  upstreamSpace,
  type HttpTransportFailure,
  type OpenAIResponsesAction,
  type OutboundHttpResponse,
} from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const runStage = async (args: {
  readonly action?: OpenAIResponsesAction;
  readonly status?: number;
  readonly headers?: HttpHeaders;
  readonly transportFailure?: HttpTransportFailure;
}) => {
  let observedBodyText: string | null = null;
  let observedHeaders: HttpHeaders | null = null;
  let observedStatus: number | null = null;

  const pipeline = compose({
    name: 'test:chatgpt-ensure-sse-content-type',
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: { action: required },
    response: { 'outbound.http.response': required },
    stages: [
      chatgptOpenAIResponsesEnsureSseContentTypeStage,
      defineTerminal({
        name: 'test:emit-raw',
        response: {
          'outbound.http.response': required<Result<OutboundHttpResponse, HttpTransportFailure>>(),
        },
        execute: async (_req, scope) => {
          if (args.transportFailure !== undefined) {
            return { 'outbound.http.response': err(args.transportFailure) };
          }
          const bodyStream = createStream<Result<Uint8Array, HttpTransportFailure>>(scope, () => (async function* () {
            yield ok(textEncoder.encode('data: ok\n\n'));
          })());
          return {
            'outbound.http.response': carryResources(
              ok({
                head: { status: args.status ?? 200, headers: args.headers ?? [] },
                body: bodyStream,
              }),
              bodyStream,
            ),
          };
        },
      }),
    ],
  });

  const result = await runPipeline(pipeline, { action: args.action ?? 'generate' }, stubUpstreamServices(), {
    onResponse: async (res, host) => {
      const raw = res['outbound.http.response'];
      if (raw.ok) {
        observedStatus = raw.value.head.status;
        observedHeaders = raw.value.head.headers;
        if (raw.value.body !== null) {
          expect(isStream(raw.value.body)).toBe(true);
          const parts: string[] = [];
          for await (const chunk of host.open(raw.value.body)) {
            expect(chunk.ok).toBe(true);
            if (chunk.ok) parts.push(textDecoder.decode(chunk.value));
          }
          observedBodyText = parts.join('');
        }
      }
    },
  });

  return {
    result,
    observedBodyText,
    observedHeaders,
    observedStatus,
  };
};

describe('chatgptOpenAIResponsesEnsureSseContentTypeStage', () => {
  test('synthesizes text/event-stream on 2xx responses when content-type is absent or blank and preserves body stream', async () => {
    const absent = await runStage({
      status: 200,
      headers: [['x-codex-plan-type', 'plus']],
    });
    expect(absent.observedStatus).toBe(200);
    expect(getHeader(absent.observedHeaders!, 'content-type')).toBe('text/event-stream');
    expect(getHeader(absent.observedHeaders!, 'x-codex-plan-type')).toBe('plus');
    expect(absent.observedBodyText).toBe('data: ok\n\n');

    const blank = await runStage({
      status: 201,
      headers: [['content-type', '   ']],
    });
    expect(blank.observedStatus).toBe(201);
    expect(getHeader(blank.observedHeaders!, 'content-type')).toBe('text/event-stream');
  });

  test('preserves present non-SSE content-type on 2xx responses verbatim', async () => {
    const html = await runStage({
      status: 200,
      headers: [['content-type', 'text/html; charset=utf-8']],
    });
    expect(getHeader(html.observedHeaders!, 'content-type')).toBe('text/html; charset=utf-8');

    const json = await runStage({
      status: 200,
      headers: [['content-type', 'application/json']],
    });
    expect(getHeader(json.observedHeaders!, 'content-type')).toBe('application/json');
  });

  test('leaves non-2xx responses and transport failures untouched', async () => {
    const non2xx = await runStage({
      status: 500,
      headers: [['x-upstream', 'err']],
    });
    expect(non2xx.observedStatus).toBe(500);
    expect(getHeader(non2xx.observedHeaders!, 'content-type')).toBeUndefined();

    const failure: HttpTransportFailure = { kind: 'transport', error: new Error('reset') };
    const failed = await runStage({ transportFailure: failure });
    expect(failed.result.response['outbound.http.response']).toEqual(err(failure));

    const compactAbsent = await runStage({
      action: 'compact',
      status: 200,
      headers: [['x-codex-plan-type', 'plus']],
    });
    expect(getHeader(compactAbsent.observedHeaders!, 'content-type')).toBeUndefined();
  });
});
