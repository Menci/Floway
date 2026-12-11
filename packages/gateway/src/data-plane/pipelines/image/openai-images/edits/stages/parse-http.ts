import { jsonErrorHttpResponse, type GatewayServices } from '../../../../common/index.ts';
import {
  parseJsonOpenAIImagesEdit,
  parseMultipartOpenAIImagesEdit,
  type ParsedOpenAIImagesEdit,
} from '../lib/parse-http.ts';
import {
  defineStep,
  getHeader,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  isMultipartFormDataMediaType,
  openaiErrorBody,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseOpenAIImagesEditsHttpStage = defineStep({
  name: 'gateway:openai-images-edits:parse-http',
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
      payload: required<OpenAIImagesEditsRequest>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, openaiErrorBody(message, 'api_error'));
    };

    const contentType = getHeader(req['inbound.http.headers'], 'content-type');
    if (contentType === undefined) {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    let parsed: ParsedOpenAIImagesEdit;
    if (isJsonMediaType(contentType)) {
      parsed = parseJsonOpenAIImagesEdit(rawBody);
    } else if (isMultipartFormDataMediaType(contentType)) {
      parsed = parseMultipartOpenAIImagesEdit(rawBody);
    } else {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    if (parsed.type === 'invalid') {
      return invalid(parsed.message);
    }

    return await scope.next({
      ...rest,
      modelId: parsed.model,
      payload: parsed.request,
    });
  },
});
