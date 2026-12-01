import { projectMovedChatGPTResponsesEventFields, type ChatGPTResponsesLiteRequest } from '../../../../responses-lite.ts';
import { createChatGPTResponsesOutputRestorer } from '../../../../responses-output.ts';
import { openAIResponsesFacts } from '../lib/facts.ts';
import {
  getHeader,
  sendHttpRequest,
  setHeader,
  type HttpHeaders,
  type HttpResponseFact,
  type HttpResponseSource,
  type HttpStreamError,
} from '@floway-dev/http';
import { optional, required, type Result } from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';
import {
  decodeOpenAIResponsesStream,
  isOpenAIResponsesTerminalEvent,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolStream, ProtocolStreamError, UpstreamEvent, UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = openAIResponsesFacts;

// Codex regards the terminal response event as the end of HTTP SSE and may
// leave the underlying body stream open afterward.
// https://github.com/openai/codex/blob/0a2eb4696c/codex-rs/codex-api/src/sse/responses.rs#L300-L364
const decodeCodexResponses = async function* (
  source: NonNullable<HttpResponseSource['body']>,
  movedFields: ChatGPTResponsesLiteRequest['movedFields'],
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>, void, unknown> {
  const restore = createChatGPTResponsesOutputRestorer();
  try {
    for await (const item of decodeOpenAIResponsesStream(source)) {
      if (!item.ok) {
        await source.return();
        yield item;
        return;
      }
      const restored = restore(projectMovedChatGPTResponsesEventFields(item.value, movedFields));
      if (!restored.ok) {
        await source.return();
        yield { ok: false, error: { kind: 'protocol', cause: restored.error } };
        return;
      }
      const terminal = isOpenAIResponsesTerminalEvent(restored.value);
      if (terminal) await source.return();
      yield restored;
      if (terminal) return;
    }
  } finally {
    await source.return();
  }
};

export const openAIResponsesHttp = defineStage({
  name: 'chatgpt.openaiResponses.http',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      upstream: required<UpstreamSnapshot>(),
      'chatgpt.responsesLite.movedFields': required<ChatGPTResponsesLiteRequest['movedFields']>(),
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      'http.error': optional<HttpStreamError>(),
      'chatgpt.openaiResponses.stream': optional<ProtocolStream<UpstreamEvent<'openaiResponses'>>>(),
    },
  },
  async execute(facts, scope) {
    if (scope.signal.aborted) {
      return { http: null, 'http.error': { kind: 'abort', cause: scope.signal.reason } };
    }
    const fetcher = await scope.services.fetcher(facts.upstream);
    const sent = await sendHttpRequest(fetcher, {
      url: facts['http.url'],
      method: facts['http.method'],
      headers: facts['http.headers'],
      body: facts['http.body'],
    }, scope.signal);
    if (!sent.ok) return { http: null, 'http.error': sent.error };

    const { body: source, ...head } = sent.value;
    if (head.status < 200 || head.status >= 300) {
      return { http: { ...head, body: source === null ? null : scope.createStream(() => source) } };
    }
    if (source === null) {
      return { http: { ...head, body: null } };
    }
    // Codex decodes successful HTTP bodies as SSE independent of Content-Type.
    // https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/endpoint/responses.rs#L109-L133
    const mediaType = getHeader(head.headers, 'content-type');
    const headers = typeof mediaType === 'string' && isEventStreamMediaType(mediaType)
      ? head.headers
      : setHeader(head.headers, 'content-type', 'text/event-stream');
    const movedFields = facts['chatgpt.responsesLite.movedFields'];
    return {
      http: { ...head, headers, body: null },
      'chatgpt.openaiResponses.stream': {
        kind: 'stream',
        stream: scope.createStream(() => decodeCodexResponses(source, movedFields)),
      },
    };
  },
});
