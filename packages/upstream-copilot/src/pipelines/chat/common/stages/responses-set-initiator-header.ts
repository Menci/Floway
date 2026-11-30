import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamPayload } from '@floway-dev/upstream';

// On OpenAI Responses, tool-output-style items without a `role` field and
// replayed assistant messages are agent-initiated; role-bearing user/system/
// developer items and an empty input are user-initiated.
// https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L75-L87
const initiatorHeaders = (
  payload: Pick<CanonicalOpenAIResponsesPayload, 'input'>,
  headers: HttpHeaders,
): HttpHeaders => {
  const last = payload.input.at(-1);
  const role: unknown = last !== undefined && 'role' in last ? last.role : undefined;
  const agent = last !== undefined && (role === undefined || role === null || role === '' || role === 'assistant');
  return setHeader(headers, 'x-initiator', agent ? 'agent' : 'user');
};

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createResponsesSetInitiatorHeader = <Op extends ResponsesOp>(name: string) =>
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
