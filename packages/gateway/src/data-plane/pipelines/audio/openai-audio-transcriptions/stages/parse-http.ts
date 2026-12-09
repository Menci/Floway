import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import {
  defineStep,
  getHeader,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isMultipartFormDataMediaType,
  openaiErrorBody,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

// Validates multipart parts parsed by the HTTP host so downstream stages
// receive ordered byte-valued UploadedFile entries with a non-empty model and file upload.
export const parseOpenAIAudioTranscriptionsHttpStage = defineStep({
  name: 'gateway:openai-audio-transcriptions:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.headers': required<HttpHeaders>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      modelId: required<string>(),
      payload: required<OpenAIAudioTranscriptionRequest>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': body, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, openaiErrorBody(message, 'api_error'));
    };

    const contentType = getHeader(req['inbound.http.headers'], 'content-type');
    if (!isMultipartFormDataMediaType(contentType)) {
      return invalid('OpenAI Audio Transcriptions request body must use multipart/form-data.');
    }

    if (body.kind !== 'multipart') {
      return invalid('OpenAI Audio Transcriptions request body must be valid multipart/form-data.');
    }

    const modelPart = body.parts.find(part => part.name === 'model');
    if (modelPart === undefined || typeof modelPart.value !== 'string' || modelPart.value.length === 0) {
      return invalid('OpenAI Audio Transcriptions request body must include a model field.');
    }

    const fileParts = body.parts.filter(part => part.name === 'file');
    if (fileParts.length === 0 || fileParts.some(part => typeof part.value === 'string')) {
      return invalid('OpenAI Audio Transcriptions request body must include a file upload.');
    }

    const streamPart = body.parts.find(part => part.name === 'stream');
    if (streamPart?.value === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: modelPart.value,
      payload: { entries: body.parts },
    });
  },
});
