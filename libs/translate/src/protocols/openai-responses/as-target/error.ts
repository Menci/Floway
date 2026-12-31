import type { IRErrorPayload } from '../../../ir/output/error.ts';
import { readStandardIRErrorBody, readStandardIRErrorEvent } from '../../../shared/api-error.ts';

const responsesTransportFields = (envelope: Readonly<Record<string, unknown>>): readonly string[] =>
  envelope.type === 'error' ? ['type', 'sequence_number'] : [];

export const readOpenAIResponsesErrorBody = (body: unknown): IRErrorPayload | undefined =>
  readStandardIRErrorBody(body, responsesTransportFields);

export const openaiResponsesErrorFromEvent = (event: unknown): IRErrorPayload =>
  readStandardIRErrorEvent(event, responsesTransportFields);

export const openaiResponsesErrorFromFailed = (error: unknown): IRErrorPayload =>
  readStandardIRErrorEvent(error);
