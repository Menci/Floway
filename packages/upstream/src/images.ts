import { base64ToBytes, bytesToBase64, parseBase64ImageDataUrl } from './image-helpers.ts';
import { serializeMultipartBody, uploadFile } from './multipart.ts';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIImageEditReference, OpenAIImagesEditsInput, OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';

const uploadedFile = (source: OpenAIImagesEditsInput, index: number): File | null => {
  if (source.type === 'upload') return uploadFile(source.file);
  if (source.type === 'reference') return null;
  const parsed = parseBase64ImageDataUrl(source.reference.image_url);
  if (parsed === null) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64ToBytes(parsed.base64);
  } catch {
    return null;
  }
  return new File([bytes], `image-${index}`, { type: parsed.mimeType });
};

const jsonReference = (source: OpenAIImagesEditsInput): OpenAIImageEditReference => {
  if (source.type === 'inline' || source.type === 'reference') return source.reference;
  return { image_url: `data:${source.file.mediaType};base64,${bytesToBase64(source.file.bytes)}` };
};

export const serializeOpenAIImagesEditsJsonPayload = (
  request: OpenAIImagesEditsPayload,
  model: string,
): JsonObject => ({
  ...request.parameters,
  images: request.images.map(jsonReference),
  ...(request.mask === undefined ? {} : { mask: jsonReference(request.mask) }),
  model,
});

// Multipart requires upload-like sources with no extra reference fields plus
// scalar parameters; every other request uses JSON and encodes uploads as data URLs.
const multipartBody = (request: OpenAIImagesEditsPayload, model: string): FormData | null => {
  const sources = [...request.images, ...(request.mask === undefined ? [] : [request.mask])];
  const compatibleSources = sources.every(source =>
    source.type === 'upload'
    || (source.type === 'inline' && Object.keys(source.reference).every(key => key === 'image_url')));
  const compatibleParameters = Object.values(request.parameters).every(value =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean');
  if (!compatibleSources || !compatibleParameters) return null;

  const images: File[] = [];
  for (const [index, source] of request.images.entries()) {
    const file = uploadedFile(source, index);
    if (file === null) return null;
    images.push(file);
  }
  const mask = request.mask === undefined ? undefined : uploadedFile(request.mask, images.length);
  if (mask === null) return null;

  const form = new FormData();
  for (const [name, value] of Object.entries(request.parameters)) form.append(name, String(value));
  const imageField = images.length === 1 ? 'image' : 'image[]';
  for (const image of images) form.append(imageField, image);
  if (mask !== undefined) form.append('mask', mask);
  form.append('model', model);
  return form;
};

export const serializeOpenAIImagesEditsBody = async (
  request: OpenAIImagesEditsPayload,
  model: string,
): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> => {
  const multipart = multipartBody(request, model);
  if (multipart !== null) return await serializeMultipartBody(multipart);
  return {
    body: new TextEncoder().encode(JSON.stringify(serializeOpenAIImagesEditsJsonPayload(request, model))),
    contentType: 'application/json',
  };
};
