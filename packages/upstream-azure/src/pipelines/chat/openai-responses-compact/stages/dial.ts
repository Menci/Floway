import { azureOpenAIUrl } from '../../../../endpoint.ts';
import { decodeJsonBody, parseAzureResult, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAIResponsesCompactionResult, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';

export const dialAzureOpenAIResponsesCompact = createAzureDialStage<'openaiResponsesCompact'>({
  name: 'azure.openaiResponsesCompact.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIUrl(endpoint, '/responses/compact'),
    ...serializeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureResult(http, failure, scope, bytes => decodeJsonBody(bytes, decodeOpenAIResponsesCompactionResult)),
});
