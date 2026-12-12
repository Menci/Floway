import type { IRErrorPayload } from '../../../ir/output/error.ts';
import {
  extractStandardIRError,
  irErrorFromStandardWire,
  unwrapErrorEnvelope,
} from '../../../shared/api-error.ts';
import { isPlainJSONObject } from '../../../shared/json/object.ts';

const messagesTransportFields = (envelope: Readonly<Record<string, unknown>>): readonly string[] =>
  envelope.type === 'error' ? ['type'] : [];

export const readAnthropicMessagesErrorBody = (body: unknown): IRErrorPayload | undefined => {
  if (!isPlainJSONObject(body)) return undefined;
  const { source, envelopeDetails } = unwrapErrorEnvelope(body, messagesTransportFields(body));
  return extractStandardIRError(source, envelopeDetails, { requireMessage: true });
};

export const anthropicMessagesErrorFromEvent = (event: unknown): IRErrorPayload => {
  const record = isPlainJSONObject(event) ? event : {};
  const { source, envelopeDetails } = unwrapErrorEnvelope(record, messagesTransportFields(record));
  return irErrorFromStandardWire(source, envelopeDetails);
};
