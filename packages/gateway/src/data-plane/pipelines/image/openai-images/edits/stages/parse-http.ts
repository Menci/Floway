import {
  gatewayHttpSpaces,
  openaiApiErrorPayload,
} from '../../../../common/index.ts';
import { getHeader, required } from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  isJsonObject,
  isMultipartFormDataMediaType,
} from '@floway-dev/protocols/common';
import type { OpenAIImageEditReference } from '@floway-dev/protocols/openai-images';
import {
  isBase64ImageDataUrl,
  type HttpRequestBody,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesEditsSource,
} from '@floway-dev/upstream';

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

export const parseOpenAIImagesEditsHttpStage = gatewayHttpSpaces.openaiImagesEdits.stage.step({
  name: 'gateway:openai-images-edits:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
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
