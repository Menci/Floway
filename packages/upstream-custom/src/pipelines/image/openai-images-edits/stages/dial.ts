import { pathOverrideFor } from '../../../../endpoints.ts';
import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import {
  IMAGE_RESULT_BODY_BYTES,
  decodeJsonObject,
  parseCustomResult,
  parseCustomStream,
} from '../../../common/lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { decodeOpenAIImagesEditsStream } from '@floway-dev/protocols/openai-images';
import {
  joinBaseAndPath,
  serializeOpenAIImagesEditsBody,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'openaiImagesEdits'>();

export const openaiImagesEditsDial = defineStage({
  name: 'custom.openaiImagesEdits.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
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
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => {
    let wantsStream = false;
    return {
      request: async facts => {
        const { payload, ...rest } = facts;
        const config = customConfig(rest.upstream);
        wantsStream = payload.parameters.stream === true || payload.parameters.stream === 'true';
        const content = await serializeOpenAIImagesEditsBody(payload, rest.model.upstreamModelId);
        return {
          ...rest,
          'http.url': joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
          'http.method': 'POST',
          'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'bearer', content.contentType),
          'http.body': content.body,
        };
      },
      response: async back => {
        const { 'http.error': failure, ...answer } = back;
        const parsed = wantsStream
          ? await parseCustomStream(answer.http, failure, scope, decodeOpenAIImagesEditsStream, 'bearer')
          : await parseCustomResult(answer.http, failure, scope, decodeJsonObject, IMAGE_RESULT_BODY_BYTES, 'bearer');
        return { ...answer, http: parsed.http, outcome: parsed.outcome };
      },
    };
  }),
});
