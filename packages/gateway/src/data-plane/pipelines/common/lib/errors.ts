import { forwardResponseHeaders } from './upstream-response.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { isJsonMediaType, isJsonObject } from '@floway-dev/protocols/common';
import { internalDebugErrorFields, type InternalDebugError, type ProtocolError } from '@floway-dev/upstream';

const utf8 = new TextEncoder();

export const allowsBody = (status: number): boolean => status !== 204 && status !== 205 && status !== 304;

export const localHttpHead = (status: number, headers: HttpHeaders = []): HttpResponseFact => ({
  status,
  statusText: '',
  headers,
  body: null,
});

export const jsonContentType = (headers: HttpHeaders): string => {
  const upstreamType = getHeader(headers, 'content-type');
  return typeof upstreamType === 'string' && isJsonMediaType(upstreamType)
    ? upstreamType
    : 'application/json';
};

export const encodedHttpResponse = (
  http: HttpResponseFact,
  body: HttpResponseFact['body'],
  contentType?: string,
  extraHeaders?: HttpHeaders,
): HttpResponseFact => ({
  ...http,
  headers: forwardResponseHeaders(http.headers, {
    preserveContentType: contentType === undefined,
    ...(contentType !== undefined ? { contentType } : {}),
    ...(extraHeaders !== undefined ? { extra: extraHeaders } : {}),
  }),
  body: allowsBody(http.status) ? body : null,
});

export const jsonHttpResponse = (http: HttpResponseFact, value: unknown): HttpResponseFact =>
  encodedHttpResponse(
    http,
    allowsBody(http.status) ? utf8.encode(JSON.stringify(value)) : null,
    jsonContentType(http.headers),
  );

export const errorHttpResponse = (
  http: HttpResponseFact | null,
  outcome: ProtocolError,
  aborted: boolean = false,
): HttpResponseFact => {
  if (aborted) {
    const head = http === null ? localHttpHead(499) : { ...http, status: 499, statusText: '' };
    return jsonHttpResponse(head, outcome.error);
  }
  if (http === null) {
    return jsonHttpResponse(localHttpHead(outcome.source === 'upstream' ? 502 : 500), outcome.error);
  }
  if (http.status >= 200 && http.status < 300) {
    const status = outcome.source === 'upstream' ? 502 : 500;
    return jsonHttpResponse({ ...http, status, statusText: '' }, outcome.error);
  }
  return jsonHttpResponse(http, outcome.error);
};

export const openaiErrorPayload = (message: string, type: string = 'api_error') => ({
  error: { message, type },
});

export const openaiInternalErrorPayload = (error: InternalDebugError) => ({
  error: {
    type: error.type,
    message: error.message,
    provider_specific_fields: internalDebugErrorFields(error),
  },
});

export const isOpenAIErrorPayload = (value: unknown): boolean =>
  isJsonObject(value) && isJsonObject(value.error) && typeof value.error.message === 'string';

export interface InputErrorDetails {
  readonly message: string;
  readonly param?: string;
  readonly code?: string;
}

export const inputErrorFields = (error: InputErrorDetails): Record<string, unknown> | undefined => {
  const fields = {
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
  return Object.keys(fields).length === 0 ? undefined : fields;
};

export type ChatServeFailure =
  | { readonly kind: 'model-missing'; readonly model: string }
  | { readonly kind: 'model-unsupported'; readonly model: string }
  | { readonly kind: 'routing-unavailable'; readonly message: string };

export const noViableCandidateFailure = (
  sawModel: boolean,
  model: string,
): ChatServeFailure =>
  sawModel
    ? { kind: 'model-unsupported', model }
    : { kind: 'model-missing', model };
