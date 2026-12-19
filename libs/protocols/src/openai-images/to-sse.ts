import {
  sseFrame,
  type ProtocolFrame,
  type SseFrame,
} from '../common/index.ts';
import type { OpenAIImagesStreamEvent } from './index.ts';

export const openaiImagesProtocolFrameToSSEFrame = (
  frame: ProtocolFrame<OpenAIImagesStreamEvent>,
): SseFrame | null =>
  frame.type === 'event' ? sseFrame(JSON.stringify(frame.event), frame.event.type) : null;
