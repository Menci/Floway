import { defineSpace } from '@floway-dev/pipeline';

export type OpenAIResponsesAction = 'generate' | 'compact';

// Protocol-private action tag carried across the shared OpenAI Responses
// pipeline so `/responses/compact` traverses the same stream-currency shims,
// metering, affinity, and session stages as `/responses`.
export const openaiResponsesActionSpace = defineSpace<
  { openaiResponsesAction: OpenAIResponsesAction },
  Record<never, never>
>();
