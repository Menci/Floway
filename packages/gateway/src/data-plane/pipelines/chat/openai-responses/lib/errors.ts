import {
  openAIResponsesFailureEvents,
  openAIResponsesStreamErrorPayload,
  type OpenAIResponsesErrorEvent,
  type OpenAIResponsesFailedEvent,
} from './stream-error.ts';
import {
  openaiInternalErrorPayload,
  type ChatServeFailure,
  type InputErrorDetails,
} from '../../../common/lib/errors.ts';
import type { ChatCollectionError } from '../../common/lib/collect.ts';
import { openAIChatError, type LocalChatAnswer } from '../../common/lib/local-answer.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { toInternalDebugError, type ProtocolStreamError } from '@floway-dev/upstream';

export const openAIResponsesLocalError = (
  status: number,
  message: string,
  extra?: { readonly param?: string; readonly code?: string | null },
): LocalChatAnswer => openAIChatError(status, message, {
  param: extra?.param ?? 'input',
  code: extra?.code ?? null,
});

export const invalidOpenAIResponsesRequest = (error: InputErrorDetails): LocalChatAnswer =>
  openAIChatError(400, error.message, {
    param: error.param ?? 'input',
    code: error.code ?? null,
  });

export const renderOpenAIResponsesFailure = (failure: ChatServeFailure): LocalChatAnswer => {
  switch (failure.kind) {
  case 'routing-unavailable':
    return openAIChatError(400, failure.message, {
      param: 'input',
      code: 'responses_item_routing_unavailable',
    });
  case 'model-missing':
    return openAIChatError(404, `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return openAIChatError(400, `Model ${failure.model} does not support the /responses endpoint.`);
  }
};

// OpenAI SDKs classify API failures by these HTTP categories.
// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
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

export const openAIResponsesErrorHttpStatus = (event: OpenAIResponsesErrorEvent): number => {
  const payload = openAIResponsesStreamErrorPayload(event);
  const details = isJsonObject(payload.provider_specific_fields) ? payload.provider_specific_fields : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

export const standaloneOpenAIResponsesFailedEvent = (
  error: ProtocolStreamError,
  priorNotification: OpenAIResponsesErrorEvent | undefined,
): OpenAIResponsesFailedEvent | undefined => {
  if (priorNotification !== undefined) return undefined;
  const { notification, failed } = openAIResponsesFailureEvents(error);
  if (notification !== undefined || failed === undefined) return undefined;
  return isJsonObject(failed.response) && Array.isArray(failed.response.output) ? failed : undefined;
};

export const openAIResponsesCollectionError = (
  error: ProtocolStreamError,
  aborted: boolean,
  reason: unknown,
): ChatCollectionError => {
  if (aborted) {
    return {
      status: 499,
      outcome: {
        kind: 'error',
        source: 'local',
        error: openaiInternalErrorPayload(toInternalDebugError(reason)),
      },
    };
  }
  const { notification, failed } = openAIResponsesFailureEvents(error);
  if (notification !== undefined) {
    const { sequence_number: _sequenceNumber, ...body } = notification;
    return {
      status: openAIResponsesErrorHttpStatus(notification),
      outcome: { kind: 'error', source: 'upstream', error: body },
    };
  }
  if (failed !== undefined) {
    return {
      status: 502,
      outcome: { kind: 'error', source: 'upstream', error: { error: failed.response.error } },
    };
  }
  return {
    status: 502,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: openaiInternalErrorPayload(toInternalDebugError(error.cause)),
    },
  };
};

export const openAIResponsesProtocolError = (
  cause: unknown,
  events: {
    readonly notification?: OpenAIResponsesErrorEvent;
    readonly failed?: OpenAIResponsesFailedEvent;
  },
): ProtocolStreamError => {
  const event = {
    ...(events.notification === undefined ? {} : { notification: events.notification }),
    ...(events.failed === undefined ? {} : { failed: events.failed }),
  };
  return {
    kind: 'protocol',
    cause,
    ...(Object.keys(event).length > 0 ? { event } : {}),
  };
};

export const mapOpenAIResponsesFailedResource = async (
  error: ProtocolStreamError,
  map: (event: OpenAIResponsesStreamEventEx) => OpenAIResponsesStreamEventEx | Promise<OpenAIResponsesStreamEventEx>,
): Promise<ProtocolStreamError> => {
  if (error.kind !== 'protocol') return error;
  const { failed } = openAIResponsesFailureEvents(error);
  if (failed === undefined || !isJsonObject(failed.response) || !Array.isArray(failed.response.output)) return error;
  return { ...error, event: { ...error.event, failed: await map(failed) } };
};
