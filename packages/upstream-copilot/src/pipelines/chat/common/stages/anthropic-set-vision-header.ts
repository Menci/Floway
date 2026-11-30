import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

// Copilot rejects Anthropic `image` blocks unless `copilot-vision-request: true` is set.
// Detection scans both top-level `message.content` and nested `tool_result.content[]`.
// https://github.com/caozhiyuan/copilot-api/commit/1f6b98924ae092db9b2010846c32e5cbf10817df
const contentHasImage = (content: AnthropicMessagesMessage['content']): boolean => {
  if (!Array.isArray(content)) return false;
  return content.some(block => {
    if (block.type === 'image') return true;
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return block.content.some(inner => inner.type === 'image');
    }
    return false;
  });
};

const visionHeaders = (
  payload: Pick<AnthropicMessagesPayload, 'messages'>,
  headers: HttpHeaders,
): HttpHeaders =>
  payload.messages.some(message => contentHasImage(message.content))
    ? setHeader(headers, 'copilot-vision-request', 'true')
    : headers;

type AnthropicOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

export const createAnthropicSetVisionHeader = <Op extends AnthropicOp>(name: string) =>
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
