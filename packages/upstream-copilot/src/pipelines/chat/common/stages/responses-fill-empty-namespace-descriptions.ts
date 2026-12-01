import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamPayload } from '@floway-dev/upstream';

// Some Copilot data planes reject empty namespace descriptions permitted by
// the current OpenAI schema.
// References:
// - https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
// - https://github.com/caozhiyuan/copilot-api/issues/345
// - https://github.com/engineersamuel/copilot-proxy-rs/commit/1c23d7237bd1bd7c24045d0d426412851bfd57f6
const fillToolDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

const fillInputDescriptions = (input: CanonicalOpenAIResponsesInputItem[]): CanonicalOpenAIResponsesInputItem[] =>
  mapChanged(input, item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const tools = mapChanged(item.tools, fillToolDescription);
    return tools === item.tools ? item : { ...item, tools };
  });

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createResponsesFillEmptyNamespaceDescriptions = <Op extends ResponsesOp>(name: string) =>
  copilotFactsFor<Op>().defineStage({
    name,
    through: {
      request: {
        needs: { payload: required<UpstreamPayload<Op>>() },
        provides: { payload: required<UpstreamPayload<Op>>() },
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      const { payload } = facts;
      const input = fillInputDescriptions(payload.input);
      const withInput = input === payload.input ? payload : { ...payload, input };
      if (!('tools' in withInput) || !Array.isArray(withInput.tools)) {
        return await scope.next(withInput === payload ? facts : { ...facts, payload: withInput });
      }
      const tools = mapChanged(withInput.tools, fillToolDescription);
      const updated = tools === withInput.tools ? withInput : { ...withInput, tools };
      return await scope.next(updated === payload ? facts : { ...facts, payload: updated });
    },
  });
