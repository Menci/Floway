import { azureOpenAIUrl } from '../../../../endpoint.ts';
import { parseAzureStream, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';

export const dialAzureOpenAIResponses = createAzureDialStage<'openaiResponses'>({
  name: 'azure.openaiResponses.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIUrl(endpoint, '/responses'),
    ...serializeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureStream(http, failure, scope, decodeOpenAIResponsesStream),
});
