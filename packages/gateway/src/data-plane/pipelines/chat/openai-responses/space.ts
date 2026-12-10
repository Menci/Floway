import { defineSpace } from '@floway-dev/pipeline';

// OpenAI Responses session-routing keys handed from the WebSocket host into
// `manage-session` (pre-allocated `resp_...` turn id and connection-scoped
// `previous_response_id` cache key).
export const openaiResponsesSessionSpace = defineSpace<{
  'openai-responses.responseId': string;
  'openai-responses.sessionId': string;
}>();
