import { bareGeminiModelId, geminiGenerateContentUrl } from '../../../../endpoints.ts';
import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import { encodeJsonBody, parseCustomStream } from '../../../common/lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { decodeGeminiGenerateContentStream } from '@floway-dev/protocols/gemini-generate-content';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'geminiGenerateContent'>();

export const geminiGenerateContentDial = defineStage({
  name: 'custom.geminiGenerateContent.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const config = customConfig(rest.upstream);
      const url = geminiGenerateContentUrl(config, bareGeminiModelId(rest.model.upstreamModelId), 'streamGenerateContent').href;
      return {
        ...rest,
        'http.url': url,
        'http.method': 'POST',
        'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'x-goog-api-key', 'application/json'),
        'http.body': encodeJsonBody(payload),
      };
    },
    response: async back => {
      const { 'http.error': failure, ...answer } = back;
      const parsed = await parseCustomStream(answer.http, failure, scope, decodeGeminiGenerateContentStream, 'x-goog-api-key');
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
