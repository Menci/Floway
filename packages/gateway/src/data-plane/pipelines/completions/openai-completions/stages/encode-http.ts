import {
  COMMENT_KEEP_ALIVE,
  createEncodeStreamOrScalarHttpStage,
  jsonScalarEncoder,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  formatOpenAIJsonDataEarlyError,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import { required } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isOpenAIUsageOnlyEventShape,
  sseFrame,
} from '@floway-dev/protocols/common';
import { isOpenAICompletionsErrorEvent } from '@floway-dev/protocols/openai-completions';

const DONE_FRAME = sseFrame('[DONE]');

export const encodeOpenAICompletionsHttpStage = createEncodeStreamOrScalarHttpStage('openaiCompletions', {
  name: 'gateway:openai-completions:encode-http',
  needs: {
    includeUsage: required<boolean>(),
    stream: required<boolean>(),
  },
  consumes: ['stream'],
  wrapNonJson: wrapNonJsonApiError,
  encodeScalar: jsonScalarEncoder,
  createSseHandlers: ({ includeUsage }) => {
    let sawErrorEvent = false;
    return {
      keepAliveFrame: COMMENT_KEEP_ALIVE,
      panicLogMessage: 'Mid-stream panic while encoding OpenAI Completions SSE response',
      onEvent: (event, producer) => {
        producer.services.dump?.frame(eventFrame(event));
        if (isOpenAICompletionsErrorEvent(event)) {
          sawErrorEvent = true;
          producer.services.dump?.failed('Upstream SSE reported an error');
          return [sseFrame(JSON.stringify(event))];
        }
        if (!includeUsage && isOpenAIUsageOnlyEventShape(event)) {
          return [];
        }
        return [sseFrame(JSON.stringify(event))];
      },
      onEof: producer => {
        if (sawErrorEvent) return [];
        producer.services.dump?.frame(doneFrame());
        return [DONE_FRAME];
      },
      onStreamError: (streamError, producer) => [encodeOpenAISseFailure(streamError, producer.services.dump)],
      onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
    };
  },
  earlyStream: {
    protocol: 'openaiCompletions',
    wantsStream: ({ stream }) => stream,
    formatErrorFrames: formatOpenAIJsonDataEarlyError,
  },
});
