import { azureOpenAIImagesUrl } from '../../../../endpoint.ts';
import {
  decodeJsonObject,
  formatOpenAIError,
  MAX_AZURE_IMAGE_RESULT_BODY_BYTES,
  parseAzureResult,
  parseAzureStream,
} from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAIImagesEditsStream } from '@floway-dev/protocols/openai-images';
import { serializeOpenAIImagesEditsBody } from '@floway-dev/upstream';

export const dialAzureOpenAIImagesEdits = createAzureDialStage<'openaiImagesEdits', { readonly stream: boolean }>({
  name: 'azure.openaiImagesEdits.dial',
  prepare: async ({ endpoint, model, payload }) => {
    const stream = payload.parameters.stream;
    return {
      url: azureOpenAIImagesUrl(endpoint, '/images/edits'),
      ...(await serializeOpenAIImagesEditsBody(payload, model.upstreamModelId)),
      state: { stream: stream === true || stream === 'true' },
    };
  },
  parse: ({ http, failure, state, scope }) =>
    state.stream
      ? parseAzureStream(http, failure, scope, decodeOpenAIImagesEditsStream)
      : parseAzureResult(http, failure, scope, decodeJsonObject, formatOpenAIError, MAX_AZURE_IMAGE_RESULT_BODY_BYTES),
});
