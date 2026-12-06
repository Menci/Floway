// Pure Vertex model identity and endpoint rules shared with the browser editor.

export const VERTEX_CHAT_ENDPOINT_KEYS = [
  'openaiChatCompletions',
  'anthropicMessages',
  'geminiGenerateContent',
] as const;

export type VertexEndpointKey = (typeof VERTEX_CHAT_ENDPOINT_KEYS)[number];

const VERTEX_ENDPOINT_SET = new Set<string>(VERTEX_CHAT_ENDPOINT_KEYS);

export const isVertexEndpointKey = (key: string): key is VertexEndpointKey => VERTEX_ENDPOINT_SET.has(key);

// An operator may write a model as `publisher/model`, the form the
// OpenAI-compatible endpoint takes, or bare.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const splitVertexModelId = (upstreamModelId: string): { publisher: string | undefined; model: string } => {
  const slash = upstreamModelId.indexOf('/');
  return slash < 0
    ? { publisher: undefined, model: upstreamModelId }
    : { publisher: upstreamModelId.slice(0, slash), model: upstreamModelId.slice(slash + 1) };
};

export const isValidVertexModelId = (upstreamModelId: string): boolean => {
  const { publisher, model } = splitVertexModelId(upstreamModelId);
  return !((publisher !== undefined && publisher.trim() === '') || model.trim() === '' || model.includes('/'));
};

export const assertVertexModelId = (upstreamModelId: string): { publisher: string | undefined; model: string } => {
  if (!isValidVertexModelId(upstreamModelId)) {
    throw new Error(`Vertex model id ${upstreamModelId} must be a bare model id or publisher/model`);
  }
  return splitVertexModelId(upstreamModelId);
};

// Claude is Anthropic's publisher model, so only a bare id or an `anthropic/`
// one reaches the Anthropic Messages surface.
export const isAnthropicVertexModelId = (upstreamModelId: string): boolean => {
  if (!isValidVertexModelId(upstreamModelId)) return false;
  const { publisher } = splitVertexModelId(upstreamModelId);
  return publisher === undefined || publisher === 'anthropic';
};

export const assertAnthropicPublisher = (upstreamModelId: string): void => {
  const { publisher } = assertVertexModelId(upstreamModelId);
  if (publisher !== undefined && publisher !== 'anthropic') {
    throw new Error(`Vertex model ${upstreamModelId} is published by ${publisher}, not anthropic, so it has no Anthropic Messages surface`);
  }
};
