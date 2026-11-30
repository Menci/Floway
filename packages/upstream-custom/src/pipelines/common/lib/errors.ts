import type { CustomAuthStyle } from '../../../config.ts';
import { geminiGenerateContentStatusForHttpStatus } from '@floway-dev/protocols/gemini-generate-content';
import { internalDebugErrorFields, protocolErrorDebugFields, type FormatProtocolError } from '@floway-dev/upstream';

const clientStatus = (status: number | null): boolean => status !== null && status >= 400 && status < 500;

const ERROR_FORMATS: Readonly<Record<CustomAuthStyle, FormatProtocolError>> = {
  bearer: (status, message, diagnostic) => ({
    error: {
      type: clientStatus(status) ? 'invalid_request_error' : 'server_error',
      message,
      ...protocolErrorDebugFields(diagnostic),
    },
  }),
  'x-api-key': (status, message, diagnostic) => ({
    type: 'error',
    error: {
      type: clientStatus(status) ? 'invalid_request_error' : 'api_error',
      message,
      ...protocolErrorDebugFields(diagnostic),
    },
  }),
  'x-goog-api-key': (status, message, diagnostic) => {
    const code = status ?? 500;
    const symbolic = code === 499 ? 'CANCELLED' : geminiGenerateContentStatusForHttpStatus(code);
    const error = { code, message, ...(symbolic === undefined ? {} : { status: symbolic }) };
    if (diagnostic === undefined) return { error };
    const { stack, ...fields } = internalDebugErrorFields(diagnostic);
    // https://protobuf.dev/programming-guides/json/#any
    // https://github.com/googleapis/googleapis/blob/e09e85d32ca349e1b205514a412817a7692595c6/google/rpc/error_details.proto#L97-L104
    const details = [
      ...(stack === undefined ? [] : [{ '@type': 'type.googleapis.com/google.rpc.DebugInfo', stackEntries: stack.split('\n') }]),
      { '@type': 'type.googleapis.com/google.protobuf.Struct', value: { type: diagnostic.type, ...fields } },
    ];
    return { error: { ...error, details } };
  },
};

export const formatCustomError = (auth: CustomAuthStyle): FormatProtocolError => ERROR_FORMATS[auth];
