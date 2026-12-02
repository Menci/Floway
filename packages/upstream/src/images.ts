import { base64ToBytes, bytesToBase64, parseBase64ImageDataUrl } from './image-helpers.ts';
import { encodeJsonBody } from './json-request.ts';
import { encodeMultipartFormData, type EncodedHttpBody, type MultipartFormField } from './multipart.ts';
import { isFiniteJsonNumber, isRawNumber, type JsonObject, type MultipartFile } from '@floway-dev/protocols/common';
import type { OpenAIImageEditReference, OpenAIImagesEditsInput, OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';

const uploadedFile = (source: OpenAIImagesEditsInput, index: number): MultipartFile | null => {
  if (source.type === 'upload') return source.file;
  if (source.type === 'reference') return null;
  const parsed = parseBase64ImageDataUrl(source.reference.image_url);
  if (parsed === null) return null;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(parsed.base64);
  } catch {
    return null;
  }
  return { name: `image-${index}`, mediaType: parsed.mimeType, bytes };
};

const jsonReference = (source: OpenAIImagesEditsInput): OpenAIImageEditReference => {
  if (source.type === 'inline' || source.type === 'reference') return source.reference;
  return { image_url: `data:${source.file.mediaType};base64,${bytesToBase64(source.file.bytes)}` };
};

export const serializeOpenAIImagesEditsJsonPayload = (
  payload: OpenAIImagesEditsPayload,
  model: string,
): JsonObject => ({
  ...payload.parameters,
  images: payload.images.map(jsonReference),
  ...(payload.mask === undefined ? {} : { mask: jsonReference(payload.mask) }),
  model,
});

// Multipart requires upload-like sources with no extra reference fields plus
// scalar parameters; every other request encodes uploads as data URLs in JSON.
const multipartBody = (payload: OpenAIImagesEditsPayload, model: string): EncodedHttpBody | null => {
  const sources = [...payload.images, ...(payload.mask === undefined ? [] : [payload.mask])];
  const compatibleSources = sources.every(source =>
    source.type === 'upload'
    || (source.type === 'inline' && Object.keys(source.reference).every(key => key === 'image_url')));
  const compatibleParameters = Object.values(payload.parameters).every(value =>
    typeof value === 'string' || typeof value === 'boolean' || isFiniteJsonNumber(value));
  if (!compatibleSources || !compatibleParameters) return null;

  const images: MultipartFile[] = [];
  for (const [index, source] of payload.images.entries()) {
    const file = uploadedFile(source, index);
    if (file === null) return null;
    images.push(file);
  }
  const mask = payload.mask === undefined ? undefined : uploadedFile(payload.mask, images.length);
  if (mask === null) return null;

  const fields: MultipartFormField[] = [];
  for (const [name, value] of Object.entries(payload.parameters)) {
    fields.push({ name, value: isRawNumber(value) ? value.rawJSON : String(value) });
  }
  const imageField = images.length === 1 ? 'image' : 'image[]';
  for (const image of images) fields.push({ name: imageField, value: image });
  if (mask !== undefined) fields.push({ name: 'mask', value: mask });
  fields.push({ name: 'model', value: model });
  return encodeMultipartFormData(fields);
};

export const serializeOpenAIImagesEditsBody = (
  payload: OpenAIImagesEditsPayload,
  model: string,
): EncodedHttpBody => {
  const multipart = multipartBody(payload, model);
  if (multipart !== null) return multipart;
  return {
    contentType: 'application/json',
    body: encodeJsonBody(serializeOpenAIImagesEditsJsonPayload(payload, model)),
  };
};
