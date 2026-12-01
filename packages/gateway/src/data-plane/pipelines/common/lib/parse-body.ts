import { getHeader, type HttpHeaders } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import {
  isJsonObject,
  isMultipartFormDataMediaType,
  parseJSONWithRawNumbers,
  type JsonObject,
  type MultipartFile,
} from '@floway-dev/protocols/common';

const utf8Decoder = new TextDecoder();

export const decodeRequestBytes = (body: Uint8Array | null): string =>
  body === null ? '' : utf8Decoder.decode(body);

export const parseJsonRequestBody = (
  body: Uint8Array | null,
  options?: { readonly rawNumbers?: boolean },
): Result<unknown, SyntaxError> => {
  const text = decodeRequestBytes(body);
  try {
    return {
      ok: true,
      value: options?.rawNumbers ? parseJSONWithRawNumbers(text) : JSON.parse(text),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, error };
  }
};

export const parseJsonObjectRequestBody = (
  body: Uint8Array | null,
  options?: { readonly rawNumbers?: boolean },
): Result<JsonObject, SyntaxError | TypeError> => {
  const parsed = parseJsonRequestBody(body, options);
  if (!parsed.ok) return parsed;
  if (!isJsonObject(parsed.value)) {
    return { ok: false, error: new TypeError('Expected a JSON request object') };
  }
  return { ok: true, value: parsed.value };
};

export const readJsonModelFromBody = (
  body: Uint8Array | null,
  name: string,
): Result<{ readonly model: string; readonly body: JsonObject }, string> => {
  const parsed = parseJsonRequestBody(body, { rawNumbers: true });
  if (!parsed.ok) return { ok: false, error: `${name} request body must be valid JSON.` };
  if (!isJsonObject(parsed.value)) return { ok: false, error: `${name} request body must be an object.` };
  if (typeof parsed.value.model !== 'string' || parsed.value.model.length === 0) {
    return { ok: false, error: `${name} request body must include a model string.` };
  }
  return { ok: true, value: { model: parsed.value.model, body: parsed.value } };
};

export const readMultipartRequestBody = async (
  headers: HttpHeaders,
  body: Uint8Array | null,
  name: string,
): Promise<Result<FormData, string>> => {
  const contentType = getHeader(headers, 'content-type');
  if (typeof contentType !== 'string' || !isMultipartFormDataMediaType(contentType)) {
    return { ok: false, error: `${name} request body must use multipart/form-data.` };
  }
  const owned = body === null
    ? null
    : body.buffer instanceof ArrayBuffer
      ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
      : new Uint8Array(body);
  try {
    return { ok: true, value: await new Response(owned, { headers: { 'content-type': contentType } }).formData() };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { ok: false, error: `${name} request body must be valid multipart/form-data.` };
  }
};

export const multipartFile = async (file: File): Promise<MultipartFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});
