import { required } from '@floway-dev/pipeline';
import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import { upstreamOperationFacts, type UpstreamPayload } from '@floway-dev/upstream';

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

type AzureResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createFillEmptyNamespaceDescriptionsStage = <Op extends AzureResponsesOp>(
  name = 'azure-fill-empty-namespace-descriptions',
) => upstreamOperationFacts<Op>().defineStage({
  name,
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<Op>>() },
      provides: { payload: required<UpstreamPayload<Op>>() },
    },
  },
  execute: async (facts, scope) => await scope.next({
    ...facts,
    payload: mapOpenAIResponsesTools(
      facts.payload as CanonicalOpenAIResponsesPayload,
      fillEmptyNamespaceToolDescription,
    ) as UpstreamPayload<Op>,
  }),
});
