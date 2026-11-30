import { formatCustomError } from './errors.ts';
import type { CustomAuthStyle } from '../../../config.ts';
import { getHeader, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import type { HostScope, ProducerScope, Result } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  httpDialError,
  parseJsonBody,
  parseJsonBodyWithRawNumbers,
  parseUpstreamResult,
  parseUpstreamStream,
  type ParsedResponse,
  type ProtocolResult,
  type ProtocolStream,
  type ProtocolStreamDecoder,
} from '@floway-dev/upstream';

const MiB = 1024 * 1024;
export const HTTP_ERROR_BODY_BYTES = MiB;
export const COUNT_RESULT_BODY_BYTES = MiB;
export const TEXT_RESULT_BODY_BYTES = 16 * MiB;
export const EMBEDDINGS_RESULT_BODY_BYTES = 64 * MiB;
export const AUDIO_RESULT_BODY_BYTES = 64 * MiB;
export const IMAGE_RESULT_BODY_BYTES = 128 * MiB;

const textEncoder = new TextEncoder();

export const encodeJsonBody = (payload: object): Uint8Array => textEncoder.encode(JSON.stringify(payload));

type BodyHead = Omit<HttpResponseFact, 'body'> & { body: null };
export type ResultDecoder<Output> = (bytes: Uint8Array, http: BodyHead) => Result<Output, unknown>;

const resolveResponse = (
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  auth: CustomAuthStyle,
) => {
  if (failure !== undefined) return { ok: false, error: httpDialError(failure, formatCustomError(auth)) } as const;
  if (http === null) throw new Error('Expected HTTP response headers or a dial error');
  return { ok: true, http } as const;
};

export const parseCustomResult = async <Output>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: HostScope,
  decode: ResultDecoder<Output>,
  maxResultBodyBytes: number,
  auth: CustomAuthStyle = 'bearer',
): Promise<ParsedResponse<ProtocolResult<Output>>> => {
  const resolved = resolveResponse(http, failure, auth);
  if (!resolved.ok) return { http: null, outcome: resolved.error };
  return await parseUpstreamResult(resolved.http, scope, decode, formatCustomError(auth), {
    maxResultBodyBytes,
    maxErrorBodyBytes: HTTP_ERROR_BODY_BYTES,
  });
};

export const parseCustomStream = async <Event>(
  http: HttpResponseFact | null,
  failure: HttpStreamError | undefined,
  scope: ProducerScope,
  decode: ProtocolStreamDecoder<Event>,
  auth: CustomAuthStyle = 'bearer',
): Promise<ParsedResponse<ProtocolStream<Event>>> => {
  const resolved = resolveResponse(http, failure, auth);
  if (!resolved.ok) return { http: null, outcome: resolved.error };
  return await parseUpstreamStream(resolved.http, scope, decode, formatCustomError(auth), HTTP_ERROR_BODY_BYTES);
};

const decodeJson = <Output>(decode: (value: unknown) => Result<Output, unknown>): ResultDecoder<Output> => bytes => {
  const parsed = parseJsonBody(bytes);
  return parsed.ok ? decode(parsed.value) : parsed;
};

export const decodeJsonWithRawNumbers = <Output>(decode: (value: unknown) => Result<Output, unknown>): ResultDecoder<Output> => bytes => {
  const parsed = parseJsonBodyWithRawNumbers(bytes);
  return parsed.ok ? decode(parsed.value) : parsed;
};

export const decodeJsonObject: ResultDecoder<JsonObject> = decodeJson(value =>
  isJsonObject(value)
    ? { ok: true, value }
    : { ok: false, error: new Error('Expected a JSON object in upstream response') });

export const keepBytes: ResultDecoder<Uint8Array> = bytes => ({ ok: true, value: bytes });

export const nullableCountResult = <Output>(decode: ResultDecoder<Output>): ResultDecoder<Output | null> => (bytes, http) =>
  http.status === 204 || http.status === 205 ? { ok: true, value: null } : decode(bytes, http);

export const contentTypeOf = ({ headers }: Pick<HttpResponseFact, 'headers'>): string | undefined => {
  const contentType = getHeader(headers, 'content-type');
  return typeof contentType === 'string' ? contentType : undefined;
};
