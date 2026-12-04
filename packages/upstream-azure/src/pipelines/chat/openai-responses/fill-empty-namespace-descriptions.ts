import { required } from '@floway-dev/pipeline';
import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import { defineUpstreamOpFacts } from '@floway-dev/upstream';

/**
 * Azure OpenAI still enforces the former namespace-description minLength even
 * though current OpenAI Responses permits an empty required string. Supply a
 * deterministic model-facing description only on Azure-bound requests.
 *
 * References:
 * - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
 * - https://github.com/openai/codex/issues/37380
 */
const fillNamespaceDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

const mapInputTools = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): CanonicalOpenAIResponsesInputItem[] =>
  input.map(item => {
    switch (item.type) {
    case 'additional_tools':
    case 'tool_search_output':
      return { ...item, tools: item.tools.map(fillNamespaceDescription) };
    default:
      return item;
    }
  });

export const fillEmptyNamespaceDescriptionsStage = defineUpstreamOpFacts<'openaiResponses'>().defineStage({
  name: 'azure:openaiResponses:fill-empty-namespace-descriptions',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    payload: mapOpenAIResponsesTools(facts.payload, fillNamespaceDescription),
  }),
});

export const fillEmptyNamespaceDescriptionsCompactStage = defineUpstreamOpFacts<'openaiResponsesCompact'>().defineStage({
  name: 'azure:openaiResponsesCompact:fill-empty-namespace-descriptions',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    payload: {
      ...facts.payload,
      input: mapInputTools(facts.payload.input),
    },
  }),
});
