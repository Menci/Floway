import {
  chatOperationFacts,
  type OpenAIResponsesWebSocketDelivery,
  type OpenAIResponsesWsSession,
} from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';

// Requires WebSocket session and response-id facts at WebSocket pipeline entry
// while shared downstream stages keep those slots optional for HTTP reuse.
export const requireOpenAIResponsesWsSessionStage = chatOperationFacts<
  'openaiResponses',
  OpenAIResponsesWebSocketDelivery
>().defineStage({
  name: 'openai-responses:require-ws-session',
  through: {
    request: {
      needs: {
        'ws.responseId': required<string>(),
        'ws.session': required<OpenAIResponsesWsSession>(),
      },
    },
  },
  execute: async (facts, scope) => await scope.next(facts),
});
