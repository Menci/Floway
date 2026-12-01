import { required } from '@floway-dev/pipeline';
import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesCompactPayload,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import { upstreamOperationFacts } from '@floway-dev/upstream';

/**
 * Azure OpenAI still enforces the former namespace-description minLength even
 * though current OpenAI Responses permits an empty required string. Supply a
 * deterministic model-facing description only on Azure-bound requests.
 *
 * References:
 * - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
 * - https://github.com/openai/codex/issues/37380
 */
const fillEmptyNamespaceToolDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

export const fillEmptyNamespaceDescriptionsStage = upstreamOperationFacts<'openaiResponses'>().defineStage({
  name: 'azure-fill-empty-namespace-descriptions',
  through: {
    request: {
      needs: { payload: required<CanonicalOpenAIResponsesPayload>() },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    payload: mapOpenAIResponsesTools(facts.payload, fillEmptyNamespaceToolDescription),
  }),
});

export const fillEmptyNamespaceDescriptionsCompactStage = upstreamOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'azure-fill-empty-namespace-descriptions-compact',
  through: {
    request: {
      needs: { payload: required<CanonicalOpenAIResponsesCompactPayload>() },
      provides: { payload: required<CanonicalOpenAIResponsesCompactPayload>() },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    payload: {
      ...facts.payload,
      input: facts.payload.input.map(item => {
        switch (item.type) {
        case 'additional_tools':
        case 'tool_search_output':
          return { ...item, tools: item.tools.map(fillEmptyNamespaceToolDescription) };
        default:
          return item;
        }
      }),
    },
  }),
});
