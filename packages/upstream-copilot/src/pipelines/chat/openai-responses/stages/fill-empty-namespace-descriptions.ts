import { defineCopilotOpFacts, type CopilotOpRequestFacts } from '../../../dispatch.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import {
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamResponseFacts, UpstreamServices } from '@floway-dev/upstream';

const fillEmptyNamespaceDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

/**
 * Some Copilot data planes reject empty namespace descriptions permitted by
 * the current OpenAI schema. Fill the permitted-empty text at the Copilot
 * boundary so the same request remains portable across those deployments.
 *
 * References:
 * - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
 * - https://github.com/caozhiyuan/copilot-api/issues/345
 * - https://github.com/engineersamuel/copilot-proxy-rs/commit/1c23d7237bd1bd7c24045d0d426412851bfd57f6
 */
export const createFillEmptyNamespaceDescriptionsStage = <Op extends ResponsesOp>(
  op: Op,
): Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineCopilotOpFacts<Op>();
  return space.defineStage({
    name: `copilot:${op}:fill-empty-namespace-descriptions`,
    through: {
      request: {
        needs: { payload: required },
        provides: { payload: required },
      },
    },
    execute: async (facts, scope) => {
      const payload = mapOpenAIResponsesTools(
        facts.payload as CanonicalOpenAIResponsesPayload,
        fillEmptyNamespaceDescription,
      ) as typeof facts.payload;
      return await scope.next({ ...facts, payload });
    },
  });
};
