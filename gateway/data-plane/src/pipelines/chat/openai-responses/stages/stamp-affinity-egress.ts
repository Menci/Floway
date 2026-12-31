import { createStampAffinityEgressStage } from '../../common/index.ts';
import { wrapOpenAIResponsesAffinityEgress } from '../lib/affinity.ts';

export const stampOpenAIResponsesAffinityEgressStage = createStampAffinityEgressStage(
  'openaiResponses',
  () => wrapOpenAIResponsesAffinityEgress,
);
