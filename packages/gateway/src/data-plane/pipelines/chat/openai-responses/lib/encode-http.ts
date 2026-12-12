import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './items.ts';
import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../../shared/internal-error.ts';
import {
  COMMENT_KEEP_ALIVE,
  protocolError,
  renderedErrorText,
  sseResponseHeaders,
  type EarlyStreamFailure,
  type GatewayServices,
  type RenderedHttpError,
} from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import { setHeader, type Err, type HttpHeaders } from '@floway-dev/pipeline';
import {
  eventFrame,
  isJsonObject,
  sseFrame,
  type OpenAIErrorBodyEx,
  type ResolvedClientSettings,
  type SseWritableFrame,
} from '@floway-dev/protocols/common';
import {
  openaiResponsesProtocolFrameToSSEFrame,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  OperationError,
  OperationStreamError,
} from '@floway-dev/upstream';

const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['authentication_error', 401],
  ['invalid_api_key', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['unprocessable_entity_error', 422],
  ['rate_limit_error', 429],
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['internal_error', 500],
  ['api_error', 500],
  ['overloaded_error', 503],
]);

// OpenAI SDKs classify API failures by these HTTP categories.
// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
export const openaiResponsesErrorHttpStatus = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): number => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  const payload = ('error' in fields && isJsonObject(fields.error)
    ? fields.error
    : fields) as Readonly<Record<string, unknown>>;
  const details = isJsonObject(payload.provider_specific_fields)
    ? payload.provider_specific_fields
    : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

interface OpenAIResponsesInputErrorDetails {
  readonly message: string;
  readonly param?: string | null;
  readonly code?: string | null;
  readonly errorType?: string;
}

export const openaiResponsesInputErrorBody = (
  details: OpenAIResponsesInputErrorDetails,
): OpenAIErrorBodyEx => ({
  error: {
    message: details.message,
    type: details.errorType ?? 'invalid_request_error',
    param: details.param === undefined ? 'input' : details.param,
    code: details.code === undefined ? null : details.code,
  },
});

export const openaiResponsesInputError = (
  details: OpenAIResponsesInputErrorDetails,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  protocolError(400, openaiResponsesInputErrorBody(details));

export const openaiResponsesMissingModelError = (
  modelId: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiResponsesUnsupportedModelError = (
  modelId: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(400, `Model ${modelId} does not support the /responses endpoint.`);

export const openaiResponsesRoutingUnavailableError = (
  message: string,
): Err<OperationError<OpenAIResponsesErrorBodyEx>> =>
  localApiError(400, message, {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  });

export const wrapNonJsonOpenAIResponsesError = (text: string, status: number): OpenAIErrorBodyEx => {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return {
    error: {
      type,
      code: type,
      message: text.length > 0 ? text : `OpenAI Responses request failed with status ${status}.`,
      param: null,
    },
  };
};

export const openaiResponsesStreamErrorMessage = (error: OperationStreamError): string => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error ? error.reason.message : 'OpenAI Responses stream aborted';
  case 'transport':
    return error.error.kind === 'aborted'
      ? (error.error.reason instanceof Error ? error.error.reason.message : 'OpenAI Responses stream aborted')
      : error.error.error.message;
  case 'parse':
  case 'incomplete':
    return error.message;
  }
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L82-L86
export const OPENAI_RESPONSES_DONE_FRAME = sseFrame('[DONE]');
const PING_KEEP_ALIVE: SseWritableFrame = sseFrame(JSON.stringify({ type: 'ping' }), 'ping');

// Rust `eventsource-stream` discards SSE comments without yielding, so clients
// such as OpenAI Codex never reset their stream idle timer on `: keepalive`,
// whereas `event: ping` + `{"type":"ping"}` resets the timer and hits their
// wildcard branch. Official Node/Python SDK stream helpers reject unknown event
// types, so this remains opt-in via client settings.
// https://github.com/jpopesculian/eventsource-stream/blob/3d46f1c758f9ee4681e9da0427556d24c53f9c01/src/event_stream.rs#L70
// https://github.com/openai/codex/blob/cc02805fc5bdf6690c3aae14678d5785c55909f8/codex-rs/codex-api/src/sse/responses.rs#L622-L720
export const openaiResponsesKeepAliveFrame = (clientSettings: ResolvedClientSettings): SseWritableFrame =>
  clientSettings.openaiResponsesPingKeepAlive.value ? PING_KEEP_ALIVE : COMMENT_KEEP_ALIVE;

export const buildOpenAIResponsesSseHeaders = (head: Pick<HttpResponseHead, 'headers'>): HttpHeaders => setHeader(
  sseResponseHeaders(head),
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
);

export const openaiResponsesInternalError = (error: unknown): OpenAIResponsesErrorEx => {
  const debug = toInternalDebugError(error);
  return {
    code: debug.type,
    message: debug.message,
    provider_specific_fields: internalDebugErrorFields(debug),
  };
};

// SDKs raise on the nested payload; the Responses event also has native top-level fields.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/core/streaming.ts#L69-L71
export const encodeOpenAIResponsesErrorEvent = (
  failure: OpenAIResponsesErrorEx,
  sequenceNumber: number,
  dump: GatewayServices['dump'],
): SseWritableFrame => {
  const frame = eventFrame<OpenAIResponsesStreamEventEx>({
    type: 'error',
    sequence_number: sequenceNumber,
    code: failure.code,
    message: failure.message,
    param: null,
    error: failure,
  });
  dump?.frame(frame);
  return openaiResponsesProtocolFrameToSSEFrame(frame);
};

const encodeOpenAIResponsesInitialSseFailure = (
  error: unknown,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => [
  encodeOpenAIResponsesErrorEvent(openaiResponsesInternalError(error), 0, dump),
  OPENAI_RESPONSES_DONE_FRAME,
];

const formatOpenAIResponsesEarlyError = (
  response: RenderedHttpError,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] => {
  const parsed = response.body.kind === 'json' ? response.body.value : null;
  let code = `http_${response.head.status}`;
  let message = '';
  let nestedError: Record<string, unknown> | null = null;

  if (isJsonObject(parsed)) {
    if (isJsonObject(parsed.error)) {
      const errObj = parsed.error;
      if (typeof errObj.code === 'string') code = errObj.code;
      else if (typeof errObj.type === 'string') code = errObj.type;
      if (typeof errObj.message === 'string') message = errObj.message;
      nestedError = { ...errObj, code };
    } else if (typeof parsed.message === 'string') {
      if (typeof parsed.code === 'string') code = parsed.code;
      message = parsed.message;
    }
  }

  if (message.length === 0) {
    message = renderedErrorText(response) || `HTTP ${response.head.status}`;
  }
  const errorObject = nestedError !== null
    ? { ...nestedError, message }
    : { code, message };

  const event = {
    type: 'error',
    sequence_number: 0,
    code,
    message,
    param: null,
    error: errorObject,
  };
  dump?.frame(eventFrame(event));
  return [sseFrame(JSON.stringify(event), 'error'), OPENAI_RESPONSES_DONE_FRAME];
};

export const formatOpenAIResponsesEarlyFailure = (
  failure: EarlyStreamFailure,
  dump: GatewayServices['dump'],
): readonly SseWritableFrame[] =>
  failure.kind === 'panic'
    ? encodeOpenAIResponsesInitialSseFailure(failure.error, dump)
    : formatOpenAIResponsesEarlyError(failure.response, dump);
