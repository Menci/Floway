import { type ProtocolFrame, type SseFrame, sseFrame } from '../common/index.ts';
import type { OpenAICompletionsStreamEventEx } from './index.ts';

export const openaiCompletionsProtocolFrameToSSEFrame = (frame: ProtocolFrame<OpenAICompletionsStreamEventEx>): SseFrame =>
  (frame.type === 'done' ? sseFrame('[DONE]') : sseFrame(JSON.stringify(frame.event)));
