import type { ChatGPTAccountCredential } from '../../../state.ts';
import { chatgptOperationFacts } from '../facts.ts';
import { readChatGPTActiveAccount } from '../lib/account.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  UpstreamModel,
  UpstreamOperation,
  UpstreamPayload,
  UpstreamRequestEntry,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface PreparedChatGPTHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
}

export interface ChatGPTPrepareRequestStageOptions<Op extends UpstreamOperation> {
  readonly name: string;
  readonly prepare: (
    facts: UpstreamRequestEntry<Op>,
    account: ChatGPTAccountCredential,
  ) => PreparedChatGPTHttpRequest;
}

export const createPrepareRequestStage = <Op extends UpstreamOperation>(
  options: ChatGPTPrepareRequestStageOptions<Op>,
) => chatgptOperationFacts<Op>().defineStage({
  name: options.name,
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'chatgpt.account': required<ChatGPTAccountCredential>(),
      },
      consumes: ['payload'],
    },
  },
  execute: async (facts, scope) => {
    const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, facts.upstream);
    const prepared = options.prepare(facts, account);
    const { payload: _consumedPayload, ...forward } = facts;
    return await scope.next({
      ...forward,
      'http.url': prepared.url,
      'http.method': prepared.method,
      'http.headers': prepared.headers,
      'http.body': prepared.body,
      'chatgpt.account': account,
    });
  },
});
