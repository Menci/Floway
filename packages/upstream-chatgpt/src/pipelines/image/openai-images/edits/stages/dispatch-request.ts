import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
} from '../../../../../constants.ts';
import { uuidV7 } from '../../../../../ids.ts';
import { trimHeader } from '../../../../common/lib/codex-request.ts';
import { executeWithChatGPTAuth } from '../../../../common/lib/execute-with-auth.ts';
import { buildImageWireHeaders } from '../../lib/headers.ts';
import { required } from '@floway-dev/pipeline';
import { serializeOpenAIImagesEditsJsonPayload } from '@floway-dev/protocols/openai-images';
import {
  UPSTREAM_OPEN_REQUEST,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

export const chatgptOpenAIImagesEditsDispatchRequestStage = upstreamOpSpaces.openaiImagesEdits.stage.step({
  name: 'chatgpt:openai-images-edits:dispatch-request',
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
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => await executeWithChatGPTAuth({
    upstream: req.upstream,
    checkImagePlan: true,
    scope,
    buildRequest: () => {
      const turnId = trimHeader(req['http.headers'], 'x-codex-image-turn-id') ?? uuidV7();
      return {
        url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_EDITS_PATH}`,
        method: 'POST',
        headers: buildImageWireHeaders(req['http.headers'], turnId),
        body: {
          kind: 'json',
          value: serializeOpenAIImagesEditsJsonPayload(req.payload, req.model.id),
        },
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
  }),
});
