import { base64ToBytes, bytesToBase64, parseBase64ImageDataUrl } from './image-helpers.ts';
import { encodeJsonBody } from './json-request.ts';
import { encodeMultipartFormData, type MultipartFormEntry, type SerializedHttpBody, type UploadedFile } from './multipart.ts';
import type { OpenAIImageEditReference } from '@floway-dev/protocols/openai-images';

// Each source stores one authoritative representation. Multipart requires
// upload-like sources with no extra reference fields plus scalar parameters;
// every other request uses JSON and encodes uploaded files as data URLs.
interface UploadedOpenAIImagesEditsSource {
  readonly type: 'upload';
  readonly file: UploadedFile;
}

interface InlineOpenAIImagesEditsSource {
  readonly type: 'inline';
  readonly reference: OpenAIImageEditReference & { image_url: string };
}

interface ReferencedOpenAIImagesEditsSource {
  readonly type: 'reference';
  readonly reference: OpenAIImageEditReference;
}

export type OpenAIImagesEditsSource =
  | UploadedOpenAIImagesEditsSource
  | InlineOpenAIImagesEditsSource
  | ReferencedOpenAIImagesEditsSource;

export interface OpenAIImagesEditsRequest {
  readonly images: readonly OpenAIImagesEditsSource[];
  readonly mask?: OpenAIImagesEditsSource;
  readonly parameters: Readonly<Record<string, unknown>>;
}

const toUploadedFile = (source: OpenAIImagesEditsSource, index: number): UploadedFile | null => {
  if (source.type === 'upload') return source.file;
  if (source.type === 'reference') return null;
  const parsed = parseBase64ImageDataUrl(source.reference.image_url);
  if (parsed === null) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64ToBytes(parsed.base64);
  } catch {
    return null;
  }
  return { name: `image-${index}`, mediaType: parsed.mimeType, bytes };
};

const jsonReference = (source: OpenAIImagesEditsSource): OpenAIImageEditReference => {
  if (source.type === 'inline' || source.type === 'reference') return source.reference;
  return { image_url: `data:${source.file.mediaType};base64,${bytesToBase64(source.file.bytes)}` };
};

export const serializeOpenAIImagesEditsJsonPayload = (
  request: OpenAIImagesEditsRequest,
  model: string,
): Record<string, unknown> => {
  const images = request.images.map(jsonReference);
  const mask = request.mask === undefined ? undefined : jsonReference(request.mask);
  return {
    ...request.parameters,
    images,
    ...(mask === undefined ? {} : { mask }),
    model,
  };
};

const serializeMultipartBody = (request: OpenAIImagesEditsRequest, model: string): SerializedHttpBody | null => {
  const sources = [...request.images, ...(request.mask === undefined ? [] : [request.mask])];
  const compatibleSources = sources.every(source =>
    source.type === 'upload'
    || (source.type === 'inline' && Object.keys(source.reference).every(key => key === 'image_url')));
  const compatibleParameters = Object.values(request.parameters).every(value =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean');
  if (!compatibleSources || !compatibleParameters) return null;

  const images: UploadedFile[] = [];
  for (const [index, source] of request.images.entries()) {
    const file = toUploadedFile(source, index);
    if (file === null) return null;
    images.push(file);
  }
  const mask = request.mask === undefined ? undefined : toUploadedFile(request.mask, images.length);
  if (mask === null) return null;

  const entries: MultipartFormEntry[] = [];
  for (const [name, value] of Object.entries(request.parameters)) {
    entries.push({ name, value: String(value) });
  }
  const imageField = images.length === 1 ? 'image' : 'image[]';
  for (const image of images) entries.push({ name: imageField, value: image });
  if (mask !== undefined) entries.push({ name: 'mask', value: mask });
  entries.push({ name: 'model', value: model });
  return encodeMultipartFormData(entries);
};

export const serializeOpenAIImagesEditsRequest = (
  request: OpenAIImagesEditsRequest,
  model: string,
): SerializedHttpBody => {
  const multipart = serializeMultipartBody(request, model);
  if (multipart !== null) return multipart;
  return {
    body: encodeJsonBody(serializeOpenAIImagesEditsJsonPayload(request, model)),
    contentType: 'application/json',
  };
};
