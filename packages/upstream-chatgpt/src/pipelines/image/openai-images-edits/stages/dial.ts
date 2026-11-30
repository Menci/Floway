import { CHATGPT_OPENAI_IMAGES_EDITS_PATH } from '../../../../constants.ts';
import { chatgptFactsFor } from '../../../common/facts.ts';
import { formatError, HTTP_ERROR_BODY_BYTES, IMAGE_RESULT_BODY_BYTES, parseJsonObject } from '../../../common/lib/error.ts';
import { imageRequest, incomingHeaders } from '../../../common/lib/request.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { decodeOpenAIImagesEditsStream } from '@floway-dev/protocols/openai-images';
import {
  httpDialError,
  parseUpstreamResult,
  parseUpstreamStream,
  serializeOpenAIImagesEditsJsonPayload,
  type ProtocolError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
} from '@floway-dev/upstream';

const { defineStage } = chatgptFactsFor<'openaiImagesEdits'>();

export const openAIImagesEditsDial = defineStage({
  name: 'chatgpt.openaiImagesEdits.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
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
        'chatgpt.error': optional<ProtocolError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      },
      consumes: ['http.error', 'chatgpt.error'],
    },
  },
  execute: transform(scope => {
    let wantsStream = false;
    return {
      request: facts => {
        const { payload, ...rest } = facts;
        const stream = payload.parameters.stream;
        wantsStream = stream === true || stream === 'true';
        const body = serializeOpenAIImagesEditsJsonPayload(payload, rest.model.id);
        return {
          ...rest,
          ...imageRequest(CHATGPT_OPENAI_IMAGES_EDITS_PATH, body, incomingHeaders(rest['http.headers'])),
        };
      },
      response: async back => {
        const { 'http.error': failure, 'chatgpt.error': authError, ...answer } = back;
        if (authError !== undefined) return { ...answer, http: answer.http, outcome: authError };
        if (failure !== undefined) return { ...answer, http: null, outcome: httpDialError(failure, formatError) };
        if (answer.http === null) throw new Error('Expected ChatGPT HTTP response headers or a dial error');
        const parsed = wantsStream
          ? await parseUpstreamStream(answer.http, scope, decodeOpenAIImagesEditsStream, formatError, HTTP_ERROR_BODY_BYTES)
          : await parseUpstreamResult(answer.http, scope, parseJsonObject, formatError, {
              maxResultBodyBytes: IMAGE_RESULT_BODY_BYTES,
              maxErrorBodyBytes: HTTP_ERROR_BODY_BYTES,
            });
        return { ...answer, http: parsed.http, outcome: parsed.outcome };
      },
    };
  }),
});
