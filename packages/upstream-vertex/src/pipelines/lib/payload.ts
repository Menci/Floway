import { splitVertexModelId } from '../../model-id.ts';

// The Messages wire version Vertex requires in the body, where the Claude API
// takes a header.
// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#making-requests
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

// The OpenAI-compatible endpoint names a model `publisher/model`; a bare id
// is a Gemini model, Google's own publisher.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const openAIModelField = (upstreamModelId: string): string =>
  splitVertexModelId(upstreamModelId).publisher === undefined ? `google/${upstreamModelId}` : upstreamModelId;

export const stripModelField = (payload: object): Record<string, unknown> => {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'model') copy[key] = value;
  }
  return copy;
};
