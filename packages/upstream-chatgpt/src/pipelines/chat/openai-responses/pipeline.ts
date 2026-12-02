import { parseResponsesStage } from './stages/parse-responses.ts';
import {
  projectMovedChatGPTResponsesEvent,
  type ChatGPTResponsesLiteRequest,
} from '../../../responses-lite.ts';
import { createChatGPTResponsesOutputRestorer } from '../../../responses-output.ts';
import { CHATGPT_INBOUND_HEADER_ALLOWLIST } from '../../common/lib/headers.ts';
import { prepareChatGPTResponsesWireRequest } from '../../common/lib/responses-request.ts';
import { createAuthorizeAndRetryStage } from '../../common/stages/authorize-and-retry.ts';
import { createObserveQuotaStage } from '../../common/stages/observe-quota.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  createHeaderFilterStage,
  httpTerminal,
  upstreamEntrySlots,
  upstreamOperationFacts,
  type UpstreamOutcome,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

export const chatgptOpenAIResponsesAuthorizeStage = createAuthorizeAndRetryStage<
  'openaiResponses',
  ChatGPTResponsesLiteRequest['movedFields']
>({
  name: 'chatgpt:openai-responses:authorize-and-retry',
  prepare: (facts, openaiDeviceId) => {
    const prepared = prepareChatGPTResponsesWireRequest({
      action: 'generate',
      headers: facts['http.headers'],
      payload: facts.payload,
      model: facts.model,
      openaiDeviceId,
    });
    return {
      url: prepared.url,
      method: prepared.method,
      headers: prepared.headers,
      body: prepared.body,
      context: prepared.movedFields,
    };
  },
  wrapStream: (stream, movedFields, scope) => {
    const fields = movedFields ?? {};
    const hasMovedFields = Object.keys(fields).length > 0;
    return scope.wrapStream(stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const restorer = createChatGPTResponsesOutputRestorer();
      for await (const frame of cursor) {
        if (!frame.ok) {
          yield frame;
          return;
        }
        const projected = hasMovedFields
          ? projectMovedChatGPTResponsesEvent(frame.value, fields)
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
  },
});

export const chatgptOpenAIResponsesPipeline: UpstreamPipeline<'openaiResponses'> = upstreamOperationFacts<'openaiResponses'>().compose(
  'chatgpt:openai-responses',
  {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses:header-filter'),
      chatgptOpenAIResponsesAuthorizeStage,
      createObserveQuotaStage<'openaiResponses'>({
        name: 'chatgpt:openai-responses:observe-quota',
        quotaPolicy: 'always',
      }),
      parseResponsesStage,
    ],
    ending: httpTerminal,
  },
);
