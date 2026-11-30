import { azureOpenAIImagesUrl } from '../../../../endpoint.ts';
import {
  decodeJsonObject,
  formatOpenAIError,
  MAX_AZURE_IMAGE_RESULT_BODY_BYTES,
  parseAzureResult,
  parseAzureStream,
  serializeJsonBody,
} from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAIImagesGenerationsStream } from '@floway-dev/protocols/openai-images';

export const dialAzureOpenAIImagesGenerations = createAzureDialStage<'openaiImagesGenerations', { readonly stream: boolean }>({
  name: 'azure.openaiImagesGenerations.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIImagesUrl(endpoint, '/images/generations'),
    ...serializeJsonBody({ ...payload, model: model.upstreamModelId }),
    state: { stream: payload.stream === true },
  }),
  parse: ({ http, failure, state, scope }) =>
    state.stream
      ? parseAzureStream(http, failure, scope, decodeOpenAIImagesGenerationsStream)
      : parseAzureResult(http, failure, scope, decodeJsonObject, formatOpenAIError, MAX_AZURE_IMAGE_RESULT_BODY_BYTES),
});
