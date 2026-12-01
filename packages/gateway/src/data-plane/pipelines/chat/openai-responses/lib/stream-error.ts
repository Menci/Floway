import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { ProtocolStreamError } from '@floway-dev/upstream';

export type OpenAIResponsesErrorEvent = Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
export type OpenAIResponsesFailedEvent = Extract<OpenAIResponsesStreamEventEx, { type: 'response.failed' }>;

const isOpenAIResponsesErrorObject = (value: unknown): value is OpenAIResponsesErrorEvent =>
  isJsonObject(value)
  && value.type === 'error'
  && (typeof value.message === 'string'
    || (isJsonObject(value.error) && typeof value.error.message === 'string'));

const isOpenAIResponsesFailedObject = (value: unknown): value is OpenAIResponsesFailedEvent =>
  isJsonObject(value) && value.type === 'response.failed' && isJsonObject(value.response);

export const openAIResponsesFailureEvents = (error: ProtocolStreamError): {
  readonly notification?: OpenAIResponsesErrorEvent;
  readonly failed?: OpenAIResponsesFailedEvent;
} => {
  if (
    error.kind !== 'protocol'
    || error.event === undefined
    || !Object.keys(error.event).every(key => key === 'notification' || key === 'failed')
  ) {
    return {};
  }
  const { notification, failed } = error.event;
  return {
    ...(isOpenAIResponsesErrorObject(notification) ? { notification } : {}),
    ...(isOpenAIResponsesFailedObject(failed) ? { failed } : {}),
  };
};

export const openAIResponsesStreamErrorPayload = (event: OpenAIResponsesErrorEvent): JsonObject => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  return 'error' in fields && isJsonObject(fields.error) ? fields.error : fields;
};
