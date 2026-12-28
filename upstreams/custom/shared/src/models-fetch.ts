export const CUSTOM_AUTH_STYLES = ['bearer', 'x-api-key', 'x-goog-api-key'] as const;

export type CustomAuthStyle = typeof CUSTOM_AUTH_STYLES[number];

// Google's Gemini catalog lives at `/v1beta/models` under `x-goog-api-key`,
// while OpenAI- and Anthropic-style upstreams serve `/v1/models`.
// https://ai.google.dev/api/models#method:-models.list
export const defaultCustomModelsFetchEndpoint = (authStyle: CustomAuthStyle): string =>
  authStyle === 'x-goog-api-key' ? '/v1beta/models' : '/v1/models';
