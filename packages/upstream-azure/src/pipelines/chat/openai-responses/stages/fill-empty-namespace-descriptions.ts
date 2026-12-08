import { required, type Step } from '@floway-dev/pipeline';
import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type FillEmptyNamespaceDescriptionsOp = 'openaiResponses' | 'openaiResponsesCompact';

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

export const createFillEmptyNamespaceDescriptionsStage = <Op extends FillEmptyNamespaceDescriptionsOp>(
  op: Op,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.stage.step({
    name: `azure:${UPSTREAM_OP_SLUG[op]}:fill-empty-namespace-descriptions`,
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
    execute: async (req, scope) => {
      const payload = (op === 'openaiResponses'
        ? mapOpenAIResponsesTools(req.payload as CanonicalOpenAIResponsesPayload, fillNamespaceDescription)
        : {
            ...req.payload,
            input: mapInputTools(req.payload.input),
          }) as UpstreamRequest<Op>['payload'];
      return await scope.next({
        ...req,
        payload,
      });
    },
  });
};
