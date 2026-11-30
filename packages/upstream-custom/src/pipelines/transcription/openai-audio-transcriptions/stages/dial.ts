import { pathOverrideFor } from '../../../../endpoints.ts';
import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import {
  AUDIO_RESULT_BODY_BYTES,
  contentTypeOf,
  parseCustomResult,
  parseCustomStream,
} from '../../../common/lib/http.ts';
import { openaiAudioTranscriptionsSpace } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  decodeOpenAIAudioTranscriptionsResult,
  decodeOpenAIAudioTranscriptionsStream,
  type OpenAIAudioTranscriptionsPayload,
} from '@floway-dev/protocols/openai-audio';
import {
  joinBaseAndPath,
  serializeOpenAIAudioTranscriptionsBody,
  type ProtocolStream,
  type UpstreamEvent,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = openaiAudioTranscriptionsSpace;

export const openaiAudioTranscriptionsDial = defineStage({
  name: 'custom.openaiAudioTranscriptions.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        stream: required<boolean>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        stream: optional<ProtocolStream<UpstreamEvent<'openaiAudioTranscriptions'>>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
      },
      consumes: ['http.error', 'stream'],
    },
  },
  execute: transform(scope => {
    let wantsStream = false;
    return {
      request: async facts => {
        const { payload, ...rest } = facts;
        const config = customConfig(rest.upstream);
        wantsStream = transcriptionWantsStream(payload);
        const content = await serializeOpenAIAudioTranscriptionsBody(payload, {
          type: 'replace',
          value: rest.model.upstreamModelId,
        });
        return {
          ...rest,
          'http.url': joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
          'http.method': 'POST',
          'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'bearer', content.contentType),
          'http.body': content.body,
          stream: wantsStream,
        };
      },
      response: async back => {
        const { 'http.error': failure, stream: transcript, ...answer } = back;
        if (transcript !== undefined) return { ...answer, outcome: transcript };
        const parsed = wantsStream
          ? await parseCustomStream(answer.http, failure, scope, decodeOpenAIAudioTranscriptionsStream, 'bearer')
          : await parseCustomResult(
              answer.http,
              failure,
              scope,
              (bytes, head) => decodeOpenAIAudioTranscriptionsResult(bytes, contentTypeOf(head)),
              AUDIO_RESULT_BODY_BYTES,
              'bearer',
            );
        return { ...answer, http: parsed.http, outcome: parsed.outcome };
      },
    };
  }),
});

const transcriptionWantsStream = (payload: OpenAIAudioTranscriptionsPayload): boolean =>
  payload.entries.find(candidate => candidate.name === 'stream')?.value === 'true';
