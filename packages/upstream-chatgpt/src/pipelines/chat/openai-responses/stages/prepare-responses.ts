import { projectMovedChatGPTResponsesEvent } from '../../../../responses-lite.ts';
import { createChatGPTResponsesOutputRestorer } from '../../../../responses-output.ts';
import type { ChatGPTAccountCredential } from '../../../../state.ts';
import { chatgptOperationFacts } from '../../../common/facts.ts';
import { readChatGPTActiveAccount } from '../../../common/lib/account.ts';
import { prepareChatGPTResponsesWireRequest } from '../../../common/lib/responses-request.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamModel,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const prepareResponsesStage = chatgptOperationFacts<'openaiResponses'>().defineStage({
  name: 'chatgpt:openai-responses:prepare',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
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
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, facts.upstream);
    const prepared = prepareChatGPTResponsesWireRequest({
      action: 'generate',
      headers: facts['http.headers'],
      payload: facts.payload,
      model: facts.model,
      openaiDeviceId: account.openaiDeviceId,
    });
    const { payload: _consumedPayload, ...forward } = facts;

    const back = await scope.next({
      ...forward,
      'http.url': prepared.url,
      'http.method': prepared.method,
      'http.headers': prepared.headers,
      'http.body': prepared.body,
      'chatgpt.account': account,
    });

    if (back.outcome.kind !== 'stream') {
      return back;
    }

    const movedFields = prepared.movedFields;
    const hasMovedFields = Object.keys(movedFields).length > 0;
    const wrapped = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const restorer = createChatGPTResponsesOutputRestorer();
      for await (const frame of cursor) {
        if (!frame.ok) {
          yield frame;
          return;
        }
        const projected = hasMovedFields
          ? projectMovedChatGPTResponsesEvent(frame.value, movedFields)
          : frame.value;
        const next = restorer.push(projected);
        if (!next.ok) {
          yield next;
          cursor.discard();
          return;
        }
        yield next;
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream: wrapped },
    };
  },
});
