import { azureOpenAIUrl } from '../../../../endpoint.ts';
import { decodeJsonObject, parseAzureResult, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';

export const dialAzureOpenAIEmbeddings = createAzureDialStage<'openaiEmbeddings'>({
  name: 'azure.openaiEmbeddings.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIUrl(endpoint, '/embeddings'),
    ...serializeJsonBody({ ...payload, model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureResult(http, failure, scope, decodeJsonObject),
});
