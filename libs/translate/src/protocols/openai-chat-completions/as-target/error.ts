import type { IRErrorPayload } from '../../../ir/output/error.ts';
import {
  extractStandardIRError,
  irErrorFromStandardWire,
  unwrapErrorEnvelope,
} from '../../../shared/api-error.ts';
import { isPlainJSONObject } from '../../../shared/json/object.ts';

export const readOpenAIChatCompletionsErrorBody = (body: unknown): IRErrorPayload | undefined => {
  if (!isPlainJSONObject(body)) return undefined;
  const { source, envelopeDetails } = unwrapErrorEnvelope(body);
  return extractStandardIRError(source, envelopeDetails, { requireMessage: true });
};

export const openaiChatCompletionsErrorFromEvent = (error: unknown): IRErrorPayload => {
  if (typeof error === 'string') return { message: error };
  const { source, envelopeDetails } = unwrapErrorEnvelope(isPlainJSONObject(error) ? error : {});
  return irErrorFromStandardWire(source, envelopeDetails);
};
