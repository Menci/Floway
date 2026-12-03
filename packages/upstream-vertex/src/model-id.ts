// An operator may write a model as `publisher/model`, the form the
// OpenAI-compatible endpoint takes, or bare.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const splitVertexModelId = (upstreamModelId: string): { publisher: string | undefined; model: string } => {
  const slash = upstreamModelId.indexOf('/');
  return slash < 0
    ? { publisher: undefined, model: upstreamModelId }
    : { publisher: upstreamModelId.slice(0, slash), model: upstreamModelId.slice(slash + 1) };
};

// Claude is Anthropic's publisher model, so only a bare id or an `anthropic/`
// one reaches the Anthropic Messages surface.
export const assertAnthropicPublisher = (upstreamModelId: string): void => {
  const { publisher } = splitVertexModelId(upstreamModelId);
  if (publisher !== undefined && publisher !== 'anthropic') {
    throw new Error(`Vertex model ${upstreamModelId} is published by ${publisher}, not anthropic, so it has no Anthropic Messages surface`);
  }
};
