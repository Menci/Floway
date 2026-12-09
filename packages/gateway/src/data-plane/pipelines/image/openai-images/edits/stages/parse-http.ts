import { jsonErrorHttpResponse, type GatewayServices } from '../../../../common/index.ts';
import {
  defineStep,
  getHeader,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isBase64ImageDataUrl,
  isJsonMediaType,
  isJsonObject,
  isMultipartFormDataMediaType,
  openaiErrorBody,
  type HttpRequestBody,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import type {
  OpenAIImageEditReference,
  OpenAIImagesEditsRequest,
  OpenAIImagesEditsSource,
} from '@floway-dev/protocols/openai-images';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

const openaiImageEditSource = (value: unknown, path: string): OpenAIImagesEditsSource | string => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${path} must be an object.`;
  }
  const reference = value as { image_url?: unknown; file_id?: unknown };
  const { image_url: imageUrl, file_id: fileId } = reference;
  if (typeof imageUrl === 'string' && fileId === undefined) {
    const imageReference = reference as OpenAIImageEditReference & { image_url: string };
    return isBase64ImageDataUrl(imageUrl)
      ? { type: 'inline', reference: imageReference }
      : { type: 'reference', reference: imageReference };
  }
  if (typeof fileId === 'string' && imageUrl === undefined) {
    return { type: 'reference', reference: reference as OpenAIImageEditReference };
  }
  return `${path} must contain exactly one string field: image_url or file_id.`;
};

type PreparedJsonEdits =
  | { readonly type: 'ok'; readonly model: string; readonly request: OpenAIImagesEditsRequest }
  | { readonly type: 'invalid'; readonly message: string };

const prepareJsonOpenAIImagesEdit = (rawBody: HttpRequestBody): PreparedJsonEdits => {
  if (rawBody.kind !== 'json') {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid JSON.' };
  }
  if (!isJsonObject(rawBody.value)) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be an object.' };
  }
  const body = rawBody.value;
  if (typeof body.model !== 'string' || body.model.length === 0) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include a model string.' };
  }
  if (!Array.isArray(body.images)) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include an images array.' };
  }
  const images: OpenAIImagesEditsSource[] = [];
  for (const [index, value] of body.images.entries()) {
    const source = openaiImageEditSource(value, `OpenAI Images Edits images[${index}]`);
    if (typeof source === 'string') return { type: 'invalid', message: source };
    images.push(source);
  }
  let mask: OpenAIImagesEditsSource | undefined;
  if (body.mask !== undefined) {
    const source = openaiImageEditSource(body.mask, 'OpenAI Images Edits mask');
    if (typeof source === 'string') return { type: 'invalid', message: source };
    mask = source;
  }
  const { model, images: _images, mask: _mask, ...parameters } = body;
  return {
    type: 'ok',
    model,
    request: {
      images,
      ...(mask === undefined ? {} : { mask }),
      parameters,
    },
  };
};

const prepareMultipartOpenAIImagesEdit = (
  rawBody: HttpRequestBody,
): PreparedJsonEdits => {
  if (rawBody.kind !== 'multipart') {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid multipart/form-data.' };
  }
  const modelPart = rawBody.parts.find(part => part.name === 'model');
  if (modelPart === undefined || typeof modelPart.value !== 'string' || modelPart.value.length === 0) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include a model field.' };
  }
  const model = modelPart.value;
  const images: OpenAIImagesEditsSource[] = [];
  let mask: OpenAIImagesEditsSource | undefined;
  const parameters: Record<string, string> = {};
  for (const { name, value } of rawBody.parts) {
    if (name === 'model') continue;
    if (name === 'image' || name === 'image[]') {
      if (typeof value === 'string') {
        return { type: 'invalid', message: `OpenAI Images Edits ${name} fields must be files.` };
      }
      images.push({ type: 'upload', file: value });
    } else if (name === 'mask') {
      if (typeof value === 'string') {
        return { type: 'invalid', message: 'OpenAI Images Edits mask field must be a file.' };
      }
      mask = { type: 'upload', file: value };
    } else {
      if (typeof value !== 'string') {
        return { type: 'invalid', message: `OpenAI Images Edits ${name} field must be text.` };
      }
      parameters[name] = value;
    }
  }
  return {
    type: 'ok',
    model,
    request: {
      images,
      ...(mask === undefined ? {} : { mask }),
      parameters,
    },
  };
};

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

    let prepared: PreparedJsonEdits;
    if (isJsonMediaType(contentType)) {
      prepared = prepareJsonOpenAIImagesEdit(rawBody);
    } else if (isMultipartFormDataMediaType(contentType)) {
      prepared = prepareMultipartOpenAIImagesEdit(rawBody);
    } else {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    if (prepared.type === 'invalid') {
      return invalid(prepared.message);
    }

    if (prepared.request.parameters.stream === true || prepared.request.parameters.stream === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: prepared.model,
      payload: prepared.request,
    });
  },
});
