import type { CanonicalOpenAIResponsesPayload } from './index.ts';
import type { TextValue } from '@floway-dev/json-shared';

// Projects a canonical OpenAI Responses payload into a WebSocket `response.create`
// client event, omitting HTTP-only delivery fields (`stream`, `stream_options`,
// `background`) per the OpenResponses 2026-04-24 WebSocket specification.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L99-L115
export const buildOpenAIResponsesWebSocketBody = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  model: string,
): Record<string, unknown> => {
  const {
    stream: _stream,
    stream_options: _streamOptions,
    background: _background,
    ...rest
  } = payload;
  return {
    type: 'response.create',
    ...rest,
    model,
  };
};
