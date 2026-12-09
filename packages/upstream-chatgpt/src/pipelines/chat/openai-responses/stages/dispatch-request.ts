import {
  projectMovedChatGPTResponsesFields,
  type ChatGPTResponsesLiteRequest,
} from '../../../../responses-lite.ts';
import { restoreChatGPTResponsesOutput } from '../../../../responses-output.ts';
import { executeWithChatGPTAuth } from '../../../common/lib/execute-with-auth.ts';
import { prepareChatGPTResponsesRequest } from '../lib/prepare.ts';
import { required, transformStream } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOk,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

// Stream-only `/codex/responses` dispatch stage. Keeps Responses Lite
// `movedFields` purely in lexical scope and restores both moved top-level
// fields and omitted terminal `response.output` items in one `transformStream`.
export const chatgptOpenAIResponsesDispatchRequestStage = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'chatgpt:openai-responses:dispatch-request',
  request: {
    needs: UPSTREAM_OPEN_REQUEST,
    provides: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => {
    let movedFields: ChatGPTResponsesLiteRequest['movedFields'] = {};

    const res = await executeWithChatGPTAuth({
      upstream: req.upstream,
      scope,
      buildRequest: ({ account }) => {
        const prepared = prepareChatGPTResponsesRequest({
          op: 'openaiResponses',
          payload: req.payload,
          inboundHeaders: req['http.headers'],
          model: req.model,
          openaiDeviceId: account.openaiDeviceId,
        });
        movedFields = prepared.movedFields;
        return {
          url: prepared.url,
          method: 'POST',
          headers: prepared.headers,
          body: prepared.body,
        };
      },
      dispatch: wire => scope.next({
        ...req,
        'http.url': wire.url,
        'http.method': wire.method,
        'http.headers': wire.headers,
        'http.body': wire.body,
      }),
      cancel: call => { scope.cancel(call); },
    });

    if (!res.response.ok) return res;

    const hasMovedFields = Object.keys(movedFields).length > 0;
    const restored = transformStream(scope, res.response.value.value, reader => (async function* () {
      try {
        const projected = hasMovedFields
          ? projectMovedChatGPTResponsesFields(reader, movedFields)
          : reader;
        for await (const item of restoreChatGPTResponsesOutput(projected)) {
          yield item;
          if (!item.ok) return;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: upstreamOk(res.response.value.head, restored),
    };
  },
});
