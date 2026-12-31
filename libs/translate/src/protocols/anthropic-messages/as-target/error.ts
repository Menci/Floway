import type { IRErrorPayload } from '../../../ir/output/error.ts';
import { readStandardIRErrorBody, readStandardIRErrorEvent } from '../../../shared/api-error.ts';

const messagesTransportFields = (envelope: Readonly<Record<string, unknown>>): readonly string[] =>
  envelope.type === 'error' ? ['type'] : [];

export const readAnthropicMessagesErrorBody = (body: unknown): IRErrorPayload | undefined =>
  readStandardIRErrorBody(body, messagesTransportFields);

export const anthropicMessagesErrorFromEvent = (event: unknown): IRErrorPayload =>
  readStandardIRErrorEvent(event, messagesTransportFields);
