import { tokenUsageFromOpenAIImagesBody } from '../../../../shared/telemetry/usage.ts';
import {
  usageEntryFromTokenUsage,
  type MeteringUsageContext,
  type StreamUsageAccumulator,
} from '../../../common/index.ts';
import {
  isOpenAIImagesCompletedEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';

export type OpenAIImagesOp = 'openaiImagesGenerations' | 'openaiImagesEdits';

export const createOpenAIImagesStreamUsageAccumulator = <Op extends OpenAIImagesOp>(
  ctx: MeteringUsageContext<Op>,
): StreamUsageAccumulator<OpenAIImagesStreamItem> => {
  let sawCompleted = false;
  let completedUsage: ReturnType<typeof tokenUsageFromOpenAIImagesBody> = null;
  return {
    observe: item => {
      if (isOpenAIImagesCompletedEvent(item.event)) {
        sawCompleted = true;
        completedUsage = tokenUsageFromOpenAIImagesBody(item.event);
      }
    },
    finish: () => (
      sawCompleted
        ? [usageEntryFromTokenUsage(ctx.identity, completedUsage)]
        : []
    ),
  };
};
