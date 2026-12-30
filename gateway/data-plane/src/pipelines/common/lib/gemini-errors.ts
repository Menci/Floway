import {
  internalDebugErrorFields,
  toInternalDebugError,
  type InternalDebugError,
} from '../../../shared/internal-error.ts';
import type { HostErrorRenderer } from './errors.ts';
import { jsonErrorHttpResponse } from './http-response.ts';
import {
  googleRpcStatusForHttpStatus,
  googleRpcHttpStatusCode,
  type GoogleRpcErrorResponse,
} from '@floway-dev/protocols/common';

const gatewayErrorStatus = (status: number): string =>
  googleRpcStatusForHttpStatus(status) ?? (status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT');

type NumericGoogleRpcErrorResponse = {
  readonly error: GoogleRpcErrorResponse['error'] & { readonly code: number };
};

// The Google RPC status envelope every Gemini surface answers with.
// https://ai.google.dev/api/rest/v1beta/Status
export const geminiRpcErrorPayload = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): NumericGoogleRpcErrorResponse => {
  const code = googleRpcHttpStatusCode(status);
  return {
    error: {
      code,
      message,
      status: gatewayErrorStatus(code),
      ...(extension === undefined
        ? {}
        : { details: [{ '@type': 'type.googleapis.com/google.protobuf.Struct', value: extension }] }),
    },
  };
};

// ProtoJSON Any encodes the well-known Struct's arbitrary JSON under value.
// https://protobuf.dev/programming-guides/json/#any
// https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/rpc/error_details.proto#L97-L104
export const internalGeminiRpcErrorPayload = (
  status: number,
  error: InternalDebugError,
): NumericGoogleRpcErrorResponse => {
  const code = googleRpcHttpStatusCode(status);
  const { stack, ...fields } = internalDebugErrorFields(error);
  return {
    error: {
      code,
      message: error.message,
      status: gatewayErrorStatus(code),
      details: [
        ...(stack === undefined
          ? []
          : [{ '@type': 'type.googleapis.com/google.rpc.DebugInfo', stackEntries: stack.split('\n') }]),
        { '@type': 'type.googleapis.com/google.protobuf.Struct', value: { type: error.type, ...fields } },
      ],
    },
  };
};

// `panicStatus` maps a panic to the HTTP status its route answers with: a
// route that separates upstream transport and contract failures from local
// faults passes its own mapping, and a route that does not passes 500.
export const renderGeminiHostError = (panicStatus: (error: unknown) => number): HostErrorRenderer => error => {
  switch (error.kind) {
  case 'panic': {
    const payload = internalGeminiRpcErrorPayload(panicStatus(error.error), toInternalDebugError(error.error));
    return jsonErrorHttpResponse(payload.error.code, payload);
  }
  case 'authorization_failed': {
    const payload = geminiRpcErrorPayload(error.failure.status, error.failure.message);
    return jsonErrorHttpResponse(payload.error.code, payload);
  }
  case 'gateway_error': {
    const payload = geminiRpcErrorPayload(error.status, error.message);
    return jsonErrorHttpResponse(payload.error.code, payload, error.headers);
  }
  }
};
