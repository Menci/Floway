import { openaiErrorPayloadMessage, type ProtocolFrame } from '../common/index.ts';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImage,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamEvent,
  type OpenAIImagesUsageEx,
} from './index.ts';
import { isJsonNumber, isJsonObject, type MaybeRaw } from '@floway-dev/json-shared';

export interface OpenAIImagesEventAccumulator {
  readonly accept: (event: OpenAIImagesStreamEvent) => void;
  readonly result: () => OpenAIImagesResultEx | null;
}

export const createOpenAIImagesEventAccumulator = (): OpenAIImagesEventAccumulator => {
  let sawCompleted = false;
  let created: MaybeRaw<number> = 0;
  const data: OpenAIImage[] = [];
  let background: string | undefined;
  let outputFormat: string | undefined;
  let size: string | undefined;
  let quality: string | undefined;
  let usage: OpenAIImagesUsageEx | undefined;

  return {
    accept: event => {
      if (!isOpenAIImagesCompletedEvent(event)) return;
      sawCompleted = true;
      if (isJsonNumber(event.created_at)) created = event.created_at;
      if (typeof event.b64_json === 'string' && event.b64_json.length > 0) {
        data.push({ b64_json: event.b64_json });
      }
      if (typeof event.background === 'string') background = event.background;
      if (typeof event.output_format === 'string') outputFormat = event.output_format;
      if (typeof event.size === 'string') size = event.size;
      if (typeof event.quality === 'string') quality = event.quality;
      if (isJsonObject(event.usage)) usage = event.usage as OpenAIImagesUsageEx;
    },
    result: () => {
      if (!sawCompleted) return null;
      return {
        created,
        data,
        ...(background !== undefined ? { background } : {}),
        ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(quality !== undefined ? { quality } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    },
  };
};

export const collectOpenAIImagesProtocolEventsToResult = async (
  frames: AsyncIterable<ProtocolFrame<OpenAIImagesStreamEvent>>,
): Promise<OpenAIImagesResultEx> => {
  const accumulator = createOpenAIImagesEventAccumulator();
  for await (const frame of frames) {
    if (frame.type === 'done') continue;
    if (isOpenAIImagesErrorEvent(frame.event)) {
      throw new Error(openaiErrorPayloadMessage(frame.event) ?? 'Image stream reported an error.');
    }
    accumulator.accept(frame.event);
  }
  const collected = accumulator.result();
  if (collected === null) {
    throw new Error('Image stream ended without a completed event.');
  }
  return collected;
};
