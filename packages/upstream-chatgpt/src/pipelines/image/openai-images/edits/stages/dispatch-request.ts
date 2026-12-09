import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
} from '../../../../../constants.ts';
import { uuidV7 } from '../../../../../ids.ts';
import { trimHeader } from '../../../../common/lib/codex-request.ts';
import { executeWithChatGPTAuth } from '../../../../common/lib/execute-with-auth.ts';
import { buildImageWireHeaders } from '../../lib/headers.ts';
import { optional, required } from '@floway-dev/pipeline';
import { serializeOpenAIImagesEditsJsonPayload } from '@floway-dev/protocols/openai-images';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const chatgptOpenAIImagesEditsDispatchRequestStage = upstreamOpSpaces.openaiImagesEdits.stage.step({
  name: 'chatgpt:openai-images-edits:dispatch-request',
  request: {
    needs: UPSTREAM_OPEN_REQUEST,
    consumes: ['inbound.http.headers'],
    provides: {
      'outbound.http.url': required,
      'outbound.http.method': required,
      'outbound.http.headers': required,
      'outbound.http.body': required,
    },
  },
  response: {
    needs: {
      response: required,
      'outbound.http.head': required,
    },
  },
  shortCircuit: {
    response: required,
    'outbound.http.head': required,
    'outbound.http.dialStartedAt': optional,
  },
  execute: async (req, scope) => {
    const { 'inbound.http.headers': inboundHeaders, ...nextReq } = req;
    return await executeWithChatGPTAuth({
      upstream: req.upstream,
      checkImagePlan: true,
      scope,
      buildRequest: () => {
        const turnId = trimHeader(inboundHeaders, 'x-codex-image-turn-id') ?? uuidV7();
        return {
          url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_EDITS_PATH}`,
          method: 'POST',
          headers: buildImageWireHeaders(inboundHeaders, turnId),
          body: {
            kind: 'json',
            value: serializeOpenAIImagesEditsJsonPayload(req.payload, req.model.id),
          },
        };
      },
      dispatch: wire => scope.next({
        ...nextReq,
        'outbound.http.url': wire.url,
        'outbound.http.method': wire.method,
        'outbound.http.headers': wire.headers,
        'outbound.http.body': wire.body,
      }),
      cancel: call => { scope.cancel(call); },
    });
  },
});
