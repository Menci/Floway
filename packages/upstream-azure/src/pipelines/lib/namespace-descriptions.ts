import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

// Azure OpenAI still enforces the former namespace-description minLength even
// though current OpenAI Responses permits an empty required string. Supply a
// deterministic model-facing description only on Azure-bound requests.
// https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
// https://github.com/openai/codex/issues/37380
const fillNamespaceDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

export const fillEmptyNamespaceDescriptions = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload =>
  mapOpenAIResponsesTools(payload, fillNamespaceDescription);
