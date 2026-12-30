import type { InboundHttpRequestBody } from '../../../../common/index.ts';
import { isJsonObject, isTextValue, type TextValue } from '@floway-dev/json-shared';
import { isBase64ImageDataUrl } from '@floway-dev/protocols/common';
import type {
  OpenAIImageEditReference,
  OpenAIImagesEditsRequest,
  OpenAIImagesEditsSource,
} from '@floway-dev/protocols/openai-images';

const openaiImageEditSource = (value: unknown, path: string): OpenAIImagesEditsSource | string => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${path} must be an object.`;
  }
  const reference = value as { image_url?: unknown; file_id?: unknown };
  const { image_url: imageUrl, file_id: fileId } = reference;
  if (isTextValue(imageUrl) && fileId === undefined) {
    const imageReference = reference as OpenAIImageEditReference<TextValue> & { image_url: TextValue };
    return isBase64ImageDataUrl(imageUrl)
      ? { type: 'inline', reference: imageReference }
      : { type: 'reference', reference: imageReference };
  }
  if (typeof fileId === 'string' && imageUrl === undefined) {
    return { type: 'reference', reference: reference as OpenAIImageEditReference<TextValue> };
  }
  return `${path} must contain exactly one string field: image_url or file_id.`;
};

export type ParsedOpenAIImagesEdit =
  | { readonly type: 'ok'; readonly model: string; readonly request: OpenAIImagesEditsRequest }
  | { readonly type: 'invalid'; readonly message: string };

export const parseJsonOpenAIImagesEdit = (rawBody: InboundHttpRequestBody): ParsedOpenAIImagesEdit => {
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

export const parseMultipartOpenAIImagesEdit = (
  rawBody: InboundHttpRequestBody,
): ParsedOpenAIImagesEdit => {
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
