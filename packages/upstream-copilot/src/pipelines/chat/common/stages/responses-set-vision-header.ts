import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamPayload } from '@floway-dev/upstream';

// Copilot's OpenAI Responses endpoint requires `copilot-vision-request: true`
// to accept `input_image` blocks in message content and multimodal tool outputs.
// References:
// - https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/lib/api-config.ts#L248-L258
// - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L176-L201
const itemHasImage = (item: CanonicalOpenAIResponsesInputItem): boolean => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) && content.some(part => part.type === 'input_image');
};

const visionHeaders = (
  payload: Pick<CanonicalOpenAIResponsesPayload, 'input'>,
  headers: HttpHeaders,
): HttpHeaders =>
  payload.input.some(itemHasImage) ? setHeader(headers, 'copilot-vision-request', 'true') : headers;

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createResponsesSetVisionHeader = <Op extends ResponsesOp>(name: string) =>
  copilotFactsFor<Op>().defineStage({
    name,
    through: {
      request: {
        needs: {
          payload: required<UpstreamPayload<Op>>(),
          'http.headers': required<HttpHeaders>(),
        },
        provides: {
          'http.headers': required<HttpHeaders>(),
        },
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      const headers = visionHeaders(facts.payload, facts['http.headers']);
      return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
    },
  });
