import {
  createEncodeCollectedJsonHttpStage,
  jsonRenderedHttpError,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import {
  createOpenAIResponsesCollector,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';

// `/responses/compact` is archived by the HTTP host as a unary JSON body,
// so suppress synthetic SSE frame dumps while retaining failure logging.
export const encodeOpenAIResponsesCompactHttpStage = createEncodeCollectedJsonHttpStage('openaiResponses', {
  name: 'gateway:openai-responses-compact:encode-http',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
  createCollector: (_head, dump) => createOpenAIResponsesCollector(dump, { recordFrames: false }),
  mapValue: (result, services) => completeOpenAIResponsesCompaction(result, Math.floor(services.startedAt / 1000)),
  renderStreamError: cause => jsonRenderedHttpError(502, openaiInternalErrorPayload(cause)),
});
