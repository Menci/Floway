import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

// Copilot's `x-initiator` header distinguishes human-triggered turns (`user`)
// from agent-triggered tool-result consumption (`agent`).
// https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/services/copilot/create-chat-completions.ts
const initiatorHeaders = (
  payload: Pick<AnthropicMessagesPayload, 'messages'>,
  headers: HttpHeaders,
): HttpHeaders => {
  const last = payload.messages.at(-1);
  const user = last?.role === 'user' && (!Array.isArray(last.content) || last.content.some(block => block.type !== 'tool_result'));
  return setHeader(headers, 'x-initiator', user ? 'user' : 'agent');
};

type AnthropicOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

export const createAnthropicSetInitiatorHeader = <Op extends AnthropicOp>(name: string) =>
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
      const headers = initiatorHeaders(facts.payload, facts['http.headers']);
      return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
    },
  });
