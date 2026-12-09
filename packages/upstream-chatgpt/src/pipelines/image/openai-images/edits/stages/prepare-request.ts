import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
} from '../../../../../constants.ts';
import { uuidV7 } from '../../../../../ids.ts';
import { trimHeader } from '../../../../common/lib/codex-request.ts';
import { buildImageWireHeaders } from '../../lib/headers.ts';
import { serializeOpenAIImagesEditsJsonPayload } from '@floway-dev/protocols/openai-images';
import { createPrepareRequestStage } from '@floway-dev/upstream';

// Pure synchronous `/codex/images/edits` wire projection.
export const chatgptOpenAIImagesEditsPrepareRequestStage = createPrepareRequestStage('openaiImagesEdits', {
  name: 'chatgpt:openai-images-edits:prepare-request',
  prepare: ({ model, payload, headers }) => {
    const turnId = trimHeader(headers, 'x-codex-image-turn-id') ?? uuidV7();
    return {
      url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_EDITS_PATH}`,
      method: 'POST',
      headers: buildImageWireHeaders(headers, turnId),
      body: {
        kind: 'json',
        value: serializeOpenAIImagesEditsJsonPayload(payload, model.id),
      },
    };
  },
});
