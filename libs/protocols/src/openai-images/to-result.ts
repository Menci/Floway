import {
  isJsonObject,
  openaiErrorPayloadMessage,
  type ProtocolFrame,
} from '../common/index.ts';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamEvent,
  type OpenAIImagesUsageEx,
} from './index.ts';

export const collectOpenAIImagesProtocolEventsToResult = async (
  frames: AsyncIterable<ProtocolFrame<OpenAIImagesStreamEvent>>,
): Promise<OpenAIImagesResultEx> => {
  let completed: OpenAIImagesStreamEvent | null = null;
  for await (const frame of frames) {
    if (frame.type === 'done') continue;
    if (isOpenAIImagesErrorEvent(frame.event)) {
      throw new Error(openaiErrorPayloadMessage(frame.event) ?? 'Image stream reported an error.');
    }
    if (isOpenAIImagesCompletedEvent(frame.event)) {
      completed = frame.event;
    }
  }
  if (completed === null) {
    throw new Error('Image stream ended without a completed event.');
  }
  return {
    created: typeof completed.created_at === 'number' ? completed.created_at : 0,
    data: typeof completed.b64_json === 'string' ? [{ b64_json: completed.b64_json }] : [],
    ...(typeof completed.background === 'string' ? { background: completed.background } : {}),
    ...(typeof completed.output_format === 'string' ? { output_format: completed.output_format } : {}),
    ...(typeof completed.size === 'string' ? { size: completed.size } : {}),
    ...(typeof completed.quality === 'string' ? { quality: completed.quality } : {}),
    ...(isJsonObject(completed.usage) ? { usage: completed.usage as OpenAIImagesUsageEx } : {}),
  };
};
