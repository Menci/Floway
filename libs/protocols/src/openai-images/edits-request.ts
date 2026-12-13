import type { OpenAIImageEditReference } from './index.ts';
import {
  canonicalBase64DecodedByteLength,
  concatTextValues,
  decodeForgivingBase64,
  encodeBase64,
  isImageMediaType,
  isLazyText,
  isLazyUploadedFile,
  matchInlineDataUrlPrefix,
  mediaTypeEssence,
  parseBase64ImageDataUrl,
  type HttpMultipartPart,
  type HttpRequestBody,
  type TextValue,
  type UploadedFile,
} from '../common/index.ts';

// Each source stores one authoritative representation. Multipart requires
// upload-like sources with no extra reference fields plus scalar parameters;
// every other request uses JSON and encodes uploaded files as data URLs.
interface UploadedOpenAIImagesEditsSource {
  readonly type: 'upload';
  readonly file: UploadedFile;
}

interface InlineOpenAIImagesEditsSource {
  readonly type: 'inline';
  readonly reference: OpenAIImageEditReference & { image_url: TextValue };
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
  const { image_url: imageUrl } = source.reference;
  if (isLazyText(imageUrl)) {
    const matched = matchInlineDataUrlPrefix(imageUrl);
    if (matched === null) return null;
    const mimeType = mediaTypeEssence(matched.mimeType);
    if (mimeType === null || !isImageMediaType(mimeType)) return null;
    if (isLazyText(matched.rest)) {
      const byteLength = canonicalBase64DecodedByteLength(matched.rest);
      if (byteLength === null) return null;
      return {
        name: `image-${index}`,
        mediaType: mimeType,
        lazyBase64: matched.rest,
        byteLength,
      };
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = decodeForgivingBase64(matched.rest);
    } catch {
      return null;
    }
    return { name: `image-${index}`, mediaType: mimeType, bytes };
  }
  const parsed = parseBase64ImageDataUrl(imageUrl);
  if (parsed === null) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeForgivingBase64(parsed.base64);
  } catch {
    return null;
  }
  return { name: `image-${index}`, mediaType: parsed.mimeType, bytes };
};

const jsonReference = (source: OpenAIImagesEditsSource): OpenAIImageEditReference => {
  if (source.type === 'inline' || source.type === 'reference') return source.reference;
  if (isLazyUploadedFile(source.file)) {
    return {
      image_url: concatTextValues(`data:${source.file.mediaType};base64,`, source.file.lazyBase64),
    };
  }
  return { image_url: `data:${source.file.mediaType};base64,${encodeBase64(source.file.bytes)}` };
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

const buildMultipartParts = (request: OpenAIImagesEditsRequest, model: string): HttpMultipartPart[] | null => {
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

  const parts: HttpMultipartPart[] = [];
  for (const [name, value] of Object.entries(request.parameters)) {
    parts.push({ name, value: String(value) });
  }
  const imageField = images.length === 1 ? 'image' : 'image[]';
  for (const image of images) parts.push({ name: imageField, value: image });
  if (mask !== undefined) parts.push({ name: 'mask', value: mask });
  parts.push({ name: 'model', value: model });
  return parts;
};

export const serializeOpenAIImagesEditsRequest = (
  request: OpenAIImagesEditsRequest,
  model: string,
): HttpRequestBody => {
  const parts = buildMultipartParts(request, model);
  if (parts !== null) return { kind: 'multipart', parts };
  return {
    kind: 'json',
    value: serializeOpenAIImagesEditsJsonPayload(request, model),
  };
};
