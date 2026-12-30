// Every override the custom provider accepts, in the order the editor lists it:
// the key the config stores it under, the protocol name shown beside it, and
// the path it resolves to when unset. This is not a projection of the endpoint
// keys: `rerank` and `decision` pick their path per model, and OpenAI Search is
// the one overridable surface with no `ModelEndpoints` key of its own.
export const PATH_OVERRIDE_OPTIONS = [
  { path: '/completions', label: 'OpenAI Completions', defaultPath: '/v1/completions' },
  { path: '/chat/completions', label: 'OpenAI Chat Completions', defaultPath: '/v1/chat/completions' },
  { path: '/responses', label: 'OpenAI Responses', defaultPath: '/v1/responses' },
  { path: '/messages', label: 'Anthropic Messages', defaultPath: '/v1/messages' },
  { path: '/v1beta/models', label: 'Gemini Models', defaultPath: '/v1beta/models' },
  { path: '/embeddings', label: 'OpenAI Embeddings', defaultPath: '/v1/embeddings' },
  { path: '/alpha/search', label: 'OpenAI Search', defaultPath: '/v1/alpha/search' },
  { path: '/images/generations', label: 'OpenAI Images Generations', defaultPath: '/v1/images/generations' },
  { path: '/images/edits', label: 'OpenAI Images Edits', defaultPath: '/v1/images/edits' },
  { path: '/audio/speech', label: 'OpenAI Audio Speech', defaultPath: '/v1/audio/speech' },
  { path: '/audio/transcriptions', label: 'OpenAI Audio Transcriptions', defaultPath: '/v1/audio/transcriptions' },
] as const;
