import { contentTypeOf } from '../../../common/lib/http.ts';
import { openaiAudioTranscriptionsSpace } from '../lib/facts.ts';
import {
  sendHttpRequest,
  type HttpHeaders,
  type HttpResponseFact,
  type HttpResponseSource,
  type HttpStreamError,
} from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';
import {
  decodeOpenAIAudioTranscriptionsStream,
  isOpenAIAudioTranscriptionDoneEvent,
} from '@floway-dev/protocols/openai-audio';
import type { ProtocolStream, UpstreamEvent, UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = openaiAudioTranscriptionsSpace;

export const openaiAudioTranscriptionsHttp = defineStage({
  name: 'custom.openaiAudioTranscriptions.http',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      upstream: required<UpstreamSnapshot>(),
      stream: required<boolean>(),
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      'http.error': optional<HttpStreamError>(),
      stream: optional<ProtocolStream<UpstreamEvent<'openaiAudioTranscriptions'>>>(),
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
    if (facts.stream && source !== null && head.status >= 200 && head.status < 300 && isEventStreamMediaType(contentTypeOf(head))) {
      return {
        http: { ...head, body: null },
        stream: { kind: 'stream', stream: scope.createStream(() => decodeTranscription(source)) },
      };
    }
    return { http: { ...head, body: source === null ? null : scope.createStream(() => source) } };
  },
});

// Some compatible servers keep the connection open after transcript.text.done.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L61780-L61924
const decodeTranscription = async function* (source: NonNullable<HttpResponseSource['body']>) {
  try {
    for await (const item of decodeOpenAIAudioTranscriptionsStream(source)) {
      yield item;
      if (!item.ok || isOpenAIAudioTranscriptionDoneEvent(item.value.data)) return;
    }
  } finally {
    await source.return();
  }
};
