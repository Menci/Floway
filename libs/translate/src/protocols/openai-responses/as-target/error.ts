import type { IRErrorPayload } from '../../../ir/output/error.ts';
import {
  extractStandardIRError,
  irErrorFromStandardWire,
  unwrapErrorEnvelope,
} from '../../../shared/api-error.ts';
import { isPlainJSONObject } from '../../../shared/json/object.ts';

const responsesTransportFields = (envelope: Readonly<Record<string, unknown>>): readonly string[] =>
  envelope.type === 'error' ? ['type', 'sequence_number'] : [];

export const readOpenAIResponsesErrorBody = (body: unknown): IRErrorPayload | undefined => {
  if (!isPlainJSONObject(body)) return undefined;
  const { source, envelopeDetails } = unwrapErrorEnvelope(body, responsesTransportFields(body));
  return extractStandardIRError(source, envelopeDetails, { requireMessage: true });
};

export const openaiResponsesErrorFromEvent = (event: unknown): IRErrorPayload => {
  const record = isPlainJSONObject(event) ? event : {};
  const { source, envelopeDetails } = unwrapErrorEnvelope(record, responsesTransportFields(record));
  return irErrorFromStandardWire(source, envelopeDetails);
};

export const openaiResponsesErrorFromFailed = (error: unknown): IRErrorPayload => {
  const { source, envelopeDetails } = unwrapErrorEnvelope(isPlainJSONObject(error) ? error : {});
  return irErrorFromStandardWire(source, envelopeDetails);
};
